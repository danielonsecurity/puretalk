// src/handlers/message.js
import { getUser, saveUser, getRoom } from '../lib/db.js'; // Relational D1 imports
import { sendMessageHTML, sendMenu } from '../lib/telegram.js';
import { freshUser, migrateUser, ensureTempName, checkRateLimit } from '../core/user.js';
import { LOBBY_SFW_ID, LOBBY_NSFW_ID, LOBBY_LADIES_ID, MAX_LOBBY_SIZE, MAX_GROUP_SIZE, MAX_PARTY_SIZE } from '../config/constants.js';
import { t } from '../config/locales.js';
import { getRoster, leaveGroup, joinGroup } from '../core/groups.js';
import { dequeue } from '../core/matching.js';
import { esc } from '../lib/utils.js';

// Sub-Handlers
import { handleCommands } from './commands.js';
import { handleInputCaptures } from './input.js';
import { handleRelay } from './relay.js';

// ============================================================
// 1. EXPORTED HELPERS
// ============================================================

export async function handleGroupPayload(payload, chatId, user, env, token, ctx) {
	const lang = user.profile.botLang || 'en';

	// 🎯 INTERCEPT STABLE GROUP MATCHMAKING DEEP-LINKS
	if (payload === 'random_sfw' || payload === 'random_nsfw') {
		const type = payload === 'random_nsfw' ? 'nsfw' : 'sfw';
		const { joinRandomGroupMatchmaker } = await import('./callbacks/chat/rooms.js');
		return joinRandomGroupMatchmaker(env, chatId, user, type, token, ctx);
	}

	// Links from Telegram groups (platform/telegram-groups): open a menu instead of a room.
	const START_ACTIONS = { match: 'search_global', profile: 'view_profile', post_shoutout: 'post_shoutout', host_party: 'hub_view_parties', events: 'ev_list' };
	// An event's link (an invite-only party's link puts you on its list).
	if (/^ev_ev_[\w]+$/.test(payload)) {
		const { acceptInvite } = await import('../core/events.js');
		await acceptInvite(env, user, payload.slice(3));
		const { dispatchCallback } = await import('./api/dispatch.js');
		return dispatchCallback(env, user.id, `ev_view_${payload.slice(3)}`, ctx, { transport: 'telegram' });
	}
	if (START_ACTIONS[payload]) {
		const { dispatchCallback } = await import('./api/dispatch.js');
		return dispatchCallback(env, user.id, START_ACTIONS[payload], ctx, { transport: 'telegram' });
	}

	if (payload) {
		const { getRoom } = await import('../lib/db.js');
		const meta = await getRoom(env, payload);

		if (!meta) {
			// Only a link to a room or party that's gone deserves an error; anything else
			// (t.me/bot?start=hello, an old or mistyped link) just opens the menu.
			if (/^(party_|club_|tg_|lobby_|global_|group_)/.test(payload)) return sendMessageHTML(chatId, t(lang, 'err_party_not_found'), token);
			const { showMainMenu } = await import('../ui/chat.js');
			return showMainMenu(chatId, token, user);
		}

		// A Telegram group's room: its visibility, audience and bans decide (a link counts as an invite).
		const tgGroups = await import('../platform/telegram-groups/index.js');
		if (tgGroups.isGroupRoom(payload)) {
			const ok = await tgGroups.checkJoin(env, user, payload, { viaLink: true });
			if (!ok.ok) return sendMessageHTML(chatId, ok.message, token);
		}

		const myAge = parseInt(user.profile.age, 10);

		if (meta.type === 'nsfw' && !user.profile.nsfwEnabled) {
			const txt = t(lang, 'err_nsfw_profile_prompt', { error: t(lang, 'err_party_nsfw_gate') });
			const buttons = [[{ text: t(lang, 'btn_profile'), callback_data: 'view_profile' }]];
			return sendMessageHTML(chatId, txt, token, { reply_markup: { inline_keyboard: buttons } });
		}

		// Safety: Underage Redirect
		if (meta.type === 'nsfw' && myAge < 18) {
			await sendMessageHTML(chatId, t(lang, 'msg_underage_redirect'), token);
			const { LOBBY_SFW_ID } = await import('../config/constants.js');
			return handleGroupPayload(LOBBY_SFW_ID, chatId, user, env, token, ctx);
		}

		// Interrupt: In-Chat Confirmation
		if (user.state === 'in_1v1' || user.partnerId) {
			const topic = meta.topic?.startsWith('ib_') || meta.topic?.startsWith('lobby_name_') ? t(lang, meta.topic) : meta.topic;
			const txt = t(lang, 'confirm_leave_1v1_for_group', { topic: esc(topic) });
			const buttons = [[{ text: t(lang, 'btn_confirm_join_group'), callback_data: `confirm_join_room_${payload}` }]];

			return sendMessageHTML(chatId, txt, token, { reply_markup: { inline_keyboard: buttons } });
		}

		// Capacity Check
		const roster = await getRoster(env, payload);
		const { getLobbyIds } = await import('../config/lobbies.js');
		const isLobby = getLobbyIds().includes(payload);
		const limit = meta.limitOverride || (isLobby ? 100 : meta.isParty ? 10 : 5);
		if (roster.length >= limit) return sendMessageHTML(chatId, t(lang, 'err_party_full'), token);

		// Cleanup
		if (user.groupId && user.groupId !== payload) {
			await leaveGroup(env, chatId, user, token);
		}
		await dequeue(env, chatId);

		// Execute Join
		user.state = 'in_group';
		user.groupId = payload;
		user.partnerId = null;
		user.lastActiveInGroupTs = Date.now();
		user.ghostSalt = Math.floor(Math.random() * 1000000);

		const newRoster = await joinGroup(env, payload, chatId, user.profile.botLang || 'en');
		await saveUser(env, chatId, user);

		// Announcements
		const { announceJoinToGroup } = await import('../core/groups.js');
		if (ctx && ctx.waitUntil) {
			ctx.waitUntil(announceJoinToGroup(env, payload, user, newRoster, meta, token));
		} else {
			await announceJoinToGroup(env, payload, user, newRoster, meta, token);
		}

		const { announceJoin } = await import('../ui/chat.js');
		const shown = await announceJoin(chatId, user, newRoster, meta, token);
		if (tgGroups.isGroupRoom(payload)) await tgGroups.afterJoin(env, user, payload);
		return shown;
	}
}

export async function handleChatControl(cmd, chatId, user, env, token, msg) {
	const { handleChatCallbacks } = await import('./callbacks/chat.js');
	const lang = user.profile.botLang || 'en';

	if (user.state === 'searching') {
		await dequeue(env, chatId);
		user.state = 'idle';
		await saveUser(env, chatId, user);
		return sendMessageHTML(chatId, t(lang, 'search_cancelled'), token);
	}
	if (cmd === '/report') {
		if (user.partnerId) return (await import('../ui/shop.js')).sendReportMenu(chatId, user, user.partnerId, token);
		if (user.groupId) return (await import('../ui/chat.js')).sendGroupReportPicker(chatId, user, env, token);
		return sendMessageHTML(chatId, t(lang, 'err_not_in_chat'), token);
	}
	if (cmd === '/stop') {
		const data = user.partnerId ? 'do_stop' : 'force_stop';
		return handleChatCallbacks({ env, user, data, chatId, token, msgId: msg.message_id, cb: { id: '0' }, ctx: globalThis.ctx });
	}
	if (cmd === '/next') {
		if (!user.partnerId) return sendMessageHTML(chatId, t(lang, 'err_not_in_chat'), token);
		return handleChatCallbacks({ env, user, data: 'do_next', chatId, token, msgId: msg.message_id, cb: { id: '0' }, ctx: globalThis.ctx });
	}
}

// ============================================================
// 2. KEYBOARD ACTION MAP
// ============================================================

const KEYBOARD_ACTIONS = {
	btn_start_1v1: { type: 'callback', handler: 'chat', data: 'start_1v1' },
	btn_hub: { type: 'callback', handler: 'chat', data: 'start_group' },
	btn_keyboard_main: { type: 'command', val: '/menu' },
	btn_keyboard_next: { type: 'command', val: '/next' },
	btn_keyboard_stop: { type: 'command', val: '/stop' },
	btn_keyboard_leave: { type: 'command', val: '/stop' },
	btn_keyboard_next_group: { type: 'command', val: '/next' },
	btn_keyboard_who: { type: 'command', val: '/who' },
	btn_keyboard_where: { type: 'command', val: '/where' },
	btn_keyboard_report: { type: 'command', val: '/report' },
};

async function handleKeyboardClick(text, user, env, ctx, msg) {
	const cleanText = text.trim();
	const token = env.BOT_TOKEN;
	const chatId = msg.chat.id.toString();

	const { STRINGS } = await import('../config/locales.js');
	const systemLanguages = Object.keys(STRINGS); // Scans 'en', 'fa', 'ar', etc. [1]

	const getExpectedLabelInLang = (key, lCode) => {
		const fallbacks = {
			btn_keyboard_next: 'btn_next',
			btn_keyboard_stop: 'btn_stop',
			btn_keyboard_main: 'btn_main_menu',
			btn_keyboard_leave: 'btn_leave_group',
			btn_keyboard_report: 'btn_report',
		};
		const val = t(lCode, key);
		if (val === key && fallbacks[key]) {
			return t(lCode, fallbacks[key]);
		}
		return val;
	};

	for (const [key, action] of Object.entries(KEYBOARD_ACTIONS)) {
		// Verify expected button texts across all system languages [1]
		for (const lCode of systemLanguages) {
			const expectedLabel = getExpectedLabelInLang(key, lCode).trim();

			if (expectedLabel === key) continue;

			// Check equality or substring matches to catch invisible RTL control markers
			if (cleanText === expectedLabel || cleanText.includes(expectedLabel)) {
				if (action.type === 'command') {
					await handleCommands({ ...msg, text: action.val }, user, env, ctx);
					return true;
				}
				if (action.type === 'callback') {
					const context = { env, user, data: action.data, chatId, token, msgId: 0, cb: { id: '0' }, ctx };
					const { handleChatCallbacks } = await import('./callbacks/chat.js');
					await handleChatCallbacks(context);
					return true;
				}
			}
		}
	}
	return false;
}

// ============================================================
// 3. MAIN MESSAGE HANDLER
// ============================================================

/**
 * Runs the handler, then re-checks the jail for users who are serving a
 * sentence: whatever the action was, they end up back in their jail room.
 */
export async function handleMessage(msg, env, ctx) {
	const result = await handleMessageInner(msg, env, ctx);
	try {
		const { resolveIdentity, getJailSentence, getUser } = await import('../lib/db.js');
		const uuid = await resolveIdentity(env, String(msg.chat.id));
		if (uuid && (await getJailSentence(env, uuid))) {
			const u = await getUser(env, uuid);
			if (u) await (await import('../core/jail.js')).enforceJail(env, u);
		}
	} catch (e) {
		console.error('[JAIL-POSTCHECK]', e?.message || e);
	}
	return result;
}

async function handleMessageInner(msg, env, ctx) {
	const chatId = msg.chat.id.toString();
	let text = msg.text || '';
	const token = env.BOT_TOKEN;
	const adminId = env.ADMIN_ID ? env.ADMIN_ID.toString() : '0';

	const { isUserBanned } = await import('../lib/db.js');
	if (await isUserBanned(env, chatId)) return;

	// Visiting another instance: everything goes to the host (except /home).
	const { interceptMessage } = await import('../platform/federation/home.js');
	if (await interceptMessage(env, msg)) return;
	if (/^\/instances(@\w+)?$/i.test(text)) {
		const { showInstances } = await import('../platform/federation/home.js');
		const { resolveIdentity } = await import('../lib/db.js');
		return showInstances(env, (await resolveIdentity(env, chatId)) || chatId);
	}

	// Load the user relationally
	let user = await getUser(env, chatId);
	const isNewUser = !user;
	if ((isNewUser || user.groupOnly) && (msg._transport || 'telegram') === 'telegram') {
		// An invite-only server: t.me/<bot>?start=invite_<code> (config/signups.js).
		const code = /^\/start\s+invite_([a-f0-9]+)$/i.exec(text)?.[1];
		const { checkSignup } = await import('../config/signups.js');
		// Someone with a web account linking their Telegram to it is in already.
		const link = /^\/start\s+tglogin_(\w+)$/.exec(text)?.[1];
		const linking = link && (await env.DB.prepare("SELECT 1 FROM tg_logins WHERE code = ? AND kind = 'link' AND status = 'pending' AND expires_at > ?").bind(link, Date.now()).first());
		const no = linking ? null : await checkSignup(env, code);
		if (no) return (await import('../lib/telegram.js')).tg('sendMessage', { chat_id: chatId, text: `🔒 ${no.message}` });
		if (code) msg.text = text = '/start';
	}
	if (!user) {
		user = freshUser();
	}
	user = migrateUser(user, chatId, adminId);
	// A brand-new instance: the first person to start the Telegram bot becomes its admin
	// (when nobody signed up on the web first).
	if (isNewUser && (msg._transport || 'telegram') === 'telegram') {
		const { hasAdmin } = await import('../config/instance.js');
		if (!(await hasAdmin(env))) {
			user.isAdmin = true;
			if (!user.titles.includes('title_admin')) user.titles.push('title_admin');
			await saveUser(env, chatId, user);
			console.log(`[SETUP] Telegram user ${chatId} is the first account: made admin`);
		}
	}
	ensureTempName(user);
	// A light account (made in a Telegram group) opened the bot privately: it's a normal account now.
	if (user.groupOnly && (msg._transport || 'telegram') === 'telegram' && msg.chat?.type === 'private') {
		user.groupOnly = false;
		await saveUser(env, chatId, user);
	}
	// A bot in several rooms: this message goes to the room it named (checked in web/inbound.js).
	if (msg._room) {
		user.groupId = msg._room;
		user.state = 'in_group';
		user.partnerId = null;
	}

	// Replies and notifications follow the user to whichever app they just used.
	const { noteActiveTransport } = await import('../platform/recipients.js');
	await noteActiveTransport(env, user, msg._transport || 'telegram').catch(() => {});

	// Signed in on the web too: what they type on Telegram shows in their web chat as well.
	if ((msg._transport || 'telegram') === 'telegram' && (user.partnerId || user.groupId) && (msg.text || msg.caption) && !String(msg.text || '').startsWith('/')) {
		const { echoToWeb } = await import('../platform/web/inbound.js');
		await echoToWeb(env, user.id, msg.text || msg.caption).catch(() => {});
	}

	// Jailed users are always in their jail room (puts back anyone who got out).
	const { enforceJail } = await import('../core/jail.js');
	if ((await enforceJail(env, user)).movedBack) return;

	// 🛡️ SELF-HEALING RE-ACTIVATION (Fallback)
	// If their state is deactivated (meaning they previously blocked the bot) but they are messaging us,
	// instantly restore their active state to 'idle'
	if (user.state === 'deactivated') {
		user.state = 'idle';
		await saveUser(env, chatId, user);
		console.log(`[RE-ACTIVATION-FALLBACK] Restored user ${chatId} to active IDLE status.`);
	}

	// --- JAIL EXPIRE/RELEASE AUTODETECT ---
	if (user.groupId === 'sfw_jail' || user.groupId === 'nsfw_jail') {
		const { getJailSentence } = await import('../lib/db.js');
		const activeSentence = await getJailSentence(env, user.id); // 🎯 Fix: use user.id (UUID) instead of chatId

		// 🎯 FIXED: Bypass this eviction check if the user is an Admin or Moderator
		if (!activeSentence && !user.isAdmin && !user.isMod) {
			// Sentence expired or was deleted by admin
			const { leaveGroup } = await import('../core/groups.js');
			await leaveGroup(env, chatId, user, token);
			user.state = 'idle';
			user.groupId = null;
			await saveUser(env, chatId, user);

			const releaseMsg =
				t(user.profile.botLang || 'en', 'msg_jail_expired_release') === 'msg_jail_expired_release'
					? '🔓 <b>Your sentence has expired!</b> You have been released from jail and returned to the main menu.'
					: t(user.profile.botLang || 'en', 'msg_jail_expired_release');
			await sendMessageHTML(chatId, releaseMsg, token);

			const { showMainMenu } = await import('../ui/chat.js');
			return showMainMenu(chatId, token, user, null);
		}
	}

	if (!user.isAdmin && !user.isMod && !(await checkRateLimit(env, user))) {
		return sendMessageHTML(chatId, t(user.profile.botLang || 'en', 'err_slow_down'), token);
	}

	user.stats.msgSent = (user.stats.msgSent || 0) + 1;

	// Count it for the network stats, off the critical path.
	const countMsg = import('../platform/federation/network.js').then((m) => m.recordMessage(env)).catch(() => {});
	if (ctx?.waitUntil) ctx.waitUntil(countMsg);

	// Relational Fix: Capture and update active message timestamps [2]
	user.lastActionTs = Date.now();

	const { applyDailyStreak } = await import('../core/user.js');
	await applyDailyStreak(env, chatId, user, token);

	if (text.startsWith('/')) return handleCommands(msg, user, env, ctx);
	if (await handleKeyboardClick(text, user, env, ctx, msg)) return;

	if (!user.groupId && !user.partnerId && user.state !== 'searching' && user.profile.setupCompleted) {
		const { getLobbyIds } = await import('../config/lobbies.js');
		const lobbies = getLobbyIds();
		for (const lId of lobbies) {
			const roster = await getRoster(env, lId);
			if (roster.some((entry) => entry.startsWith(chatId))) {
				user.groupId = lId;
				user.state = 'in_group';
				await saveUser(env, chatId, user);
				break;
			}
		}
	}

	if (user.awaitingInput) return handleInputCaptures(msg, user, env, ctx);

	if (user.partnerId || user.groupId) {
		const handled = await handleRelay(msg, user, env, ctx);
		if (handled) return;
	}

	const { showMainMenu } = await import('../ui/chat.js');
	return showMainMenu(chatId, token, user, null);
}
