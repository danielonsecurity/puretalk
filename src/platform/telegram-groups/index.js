// src/platform/telegram-groups/index.js
//
// Telegram groups as PureTalk rooms. A group admin sends /puretalk to connect;
// the group becomes a room of its own (tg_n<id>). Its "seat" is a member account
// (bots table, kind 'tg_group') whose identity is the group's chat id, so what's
// said in the room is posted into the group by the normal delivery code. What
// group members write goes into the room under their own PureTalk accounts
// (handleRelay with msg._groupRelay), never echoed back into the group.
//
// - Members without a profile get a light account (group_only): they chat and
//   play with bots in the group, but only bots see what they write. Talking with
//   PureTalk people needs a profile whose age fits the room's audience.
// - Settings (group admins only): visibility private / invite / open, audience
//   adults (NSFW allowed, when the server allows it) or teens, bots allowed (each
//   one on or off, and the group's own added by its admins), conversation prompts on/off. People show as "Ana · 👥 Group".
// - Posts into a group are limited to ~15 a minute; above that they're bundled.
// - Group admins can /ptban someone by replying to their post; PureTalk rules
//   (reports, jail, bans) apply to everyone talking across.

import { t } from '../../config/locales.js';
import { esc } from '../../lib/utils.js';
import { getUser, saveUser, getRoom, saveRoom } from '../../lib/db.js';
import { sendMessageHTML, callTelegram, answerCallback } from '../../lib/telegram.js';
import { startLink, telegramStartLink } from '../../lib/links.js';

export const POSTS_PER_MINUTE = 15;
const LIGHT_ACCOUNT_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const isGroupChat = (chat) => chat && chat.type !== 'private' && chat.type !== 'channel';
export const roomIdFor = (chatId) => `tg_${String(chatId).replace(/^-/, 'n')}`;
export const isGroupRoom = (roomId) => String(roomId || '').startsWith('tg_');

const langOf = (u) => u?.profile?.botLang || 'en';
function nameOf(u, lang = 'en') {
	const nick = u?.profile?.nickname;
	return nick && nick !== 'identity_anon' && nick !== 'Anon' ? nick : u?.tempName || t(lang, 'identity_anon');
}
const adultOf = (u) => {
	const n = parseInt(u?.profile?.age, 10);
	return isNaN(n) ? null : n >= 18;
};

// ============================================================
// Lookups
// ============================================================

const cache = { at: 0, seats: new Set() };
async function seatIds(env) {
	if (Date.now() - cache.at < 30000) return cache.seats;
	const { results } = await env.DB.prepare("SELECT seat_id FROM tg_groups WHERE status = 'active'").all().catch(() => ({ results: [] }));
	cache.seats = new Set((results || []).map((r) => r.seat_id));
	cache.at = Date.now();
	return cache.seats;
}
const forget = () => (cache.at = 0);

export async function isSeat(env, userId) {
	return (await seatIds(env)).has(String(userId));
}

export async function groupByChat(env, chatId) {
	return env.DB.prepare('SELECT * FROM tg_groups WHERE chat_id = ?').bind(String(chatId)).first();
}
export async function groupByRoom(env, roomId) {
	return env.DB.prepare('SELECT * FROM tg_groups WHERE room_id = ?').bind(String(roomId)).first();
}

/** Is an adults room NSFW-capable here (the server allows 18+ content)? */
async function adultsNsfw() {
	const { nsfwAllowed } = await import('../../config/instance.js');
	return nsfwAllowed();
}

/**
 * Who may talk across in this group's room. Group members need a profile whose age
 * fits; PureTalk visitors to an adults room also need NSFW on (NSFW is allowed there),
 * so nobody who turned it off lands in it.
 */
export function fitsAudience(user, group, { visitor = false, nsfwRoom = true } = {}) {
	if (!user?.profile?.setupCompleted) return false;
	const adult = adultOf(user);
	if (adult === null) return false;
	if (group.audience === 'teens') return !adult;
	if (visitor && nsfwRoom) return adult && !!user.profile?.nsfwEnabled;
	return adult;
}

export async function isGroupAdmin(env, chatId, tgUserId) {
	const res = await callTelegram('getChatMember', { chat_id: chatId, user_id: Number(tgUserId) }, env.BOT_TOKEN, env).catch(() => null);
	const status = res?.result?.status;
	return status === 'creator' || status === 'administrator';
}

async function isBanned(env, roomId, userId) {
	return !!(await env.DB.prepare('SELECT 1 FROM tg_group_bans WHERE room_id = ? AND user_id = ?').bind(roomId, String(userId)).first());
}

// ============================================================
// Updates from Telegram (routed here for every non-private chat)
// ============================================================

/** Everything Telegram sends about a group. Returns true when it was a group update. */
export async function handleGroupUpdate(env, payload, ctx) {
	const msg = payload.message || payload.edited_message;
	if (payload.my_chat_member && isGroupChat(payload.my_chat_member.chat)) {
		await botMembershipChanged(env, payload.my_chat_member);
		return true;
	}
	if (payload.callback_query && isGroupChat(payload.callback_query.message?.chat)) {
		await groupCallback(env, payload.callback_query, ctx);
		return true;
	}
	if (msg && isGroupChat(msg.chat)) {
		if (payload.message) await groupMessage(env, msg, ctx);
		return true;
	}
	if (payload.channel_post || payload.edited_channel_post) return true; // channels aren't supported
	return false;
}

async function botMembershipChanged(env, upd) {
	const status = upd.new_chat_member?.status;
	const chatId = String(upd.chat.id);
	if (status === 'left' || status === 'kicked') {
		// The bot was removed from the group: disconnect it. Never touches anyone's account.
		const g = await groupByChat(env, chatId);
		if (g && g.status === 'active') await disconnect(env, g, null, { silent: true });
		return;
	}
	if (status === 'member' || status === 'administrator') {
		const lang = upd.from?.language_code || 'en';
		await sendMessageHTML(chatId, t(lang, 'tgg_hello'), env.BOT_TOKEN).catch(() => {});
	}
}

const COMMAND = (name) => new RegExp(`^\\/${name}(?:@\\w+)?(?:\\s|$)`, 'i');

async function groupMessage(env, msg, ctx) {
	const chatId = String(msg.chat.id);
	const from = msg.from;
	if (!from || from.is_bot) return;

	// The group became a supergroup: it has a new id.
	if (msg.migrate_to_chat_id) return migrated(env, chatId, String(msg.migrate_to_chat_id));
	if (msg.left_chat_member || msg.new_chat_members || msg.new_chat_title) {
		if (msg.new_chat_title) await renamed(env, chatId, msg.new_chat_title);
		return;
	}

	const text = msg.text || '';
	const lang = from.language_code || 'en';
	if (COMMAND('puretalk').test(text)) return settingsMenu(env, msg);
	if (COMMAND('ptban').test(text)) return banByReply(env, msg);
	const g = await groupByChat(env, chatId);
	if (COMMAND('meet').test(text)) return sendMessageHTML(chatId, t(lang, 'tgg_meet', { link: telegramStartLink('match') }), env.BOT_TOKEN, { reply_to_message_id: msg.message_id, disable_web_page_preview: true });
	if (COMMAND('roomid').test(text)) {
		return sendMessageHTML(chatId, g?.status === 'active' ? t(lang, 'tgg_roomid', { room: g.room_id }) : t(lang, 'tgg_not_connected_hint'), env.BOT_TOKEN, { reply_to_message_id: msg.message_id });
	}
	if (g?.status === 'active' && COMMAND('top').test(text)) return topBoard(env, g, lang);
	if (g?.status === 'active' && COMMAND('events').test(text)) return eventsBoard(env, g, lang);
	if (!g || g.status !== 'active') return; // not connected: the bot stays quiet

	const member = await ensureMember(env, from);
	if (!member) return;
	const { isUserBanned, isUserJailed } = await import('../../lib/db.js');
	if (await isUserBanned(env, member.id)) return;

	await env.DB.prepare(
		`INSERT INTO tg_group_activity (chat_id, user_id, messages, last_at) VALUES (?, ?, 1, ?)
		 ON CONFLICT(chat_id, user_id) DO UPDATE SET messages = messages + 1, last_at = excluded.last_at`,
	)
		.bind(chatId, member.id, Date.now())
		.run()
		.catch(() => {});

	const fits = fitsAudience(member, g) && !(await isUserJailed(env, member.id)) && !(await isBanned(env, g.room_id, member.id));
	const title = g.title || t(lang, 'tgg_group');
	// Into the room: the member's own account, the group's room, never echoed back here.
	const relayMsg = { ...msg, chat: { id: Number(from.id), type: 'private' }, _groupRelay: { roomId: g.room_id, seatId: g.seat_id, chatId, title, onlyBots: !fits } };
	const { handleRelay } = await import('../../handlers/relay.js');
	const runCtx = ctx || { waitUntil: (p) => p };
	await handleRelay(relayMsg, member, env, runCtx).catch((e) => console.error('[TG-GROUP-RELAY]', e?.message || e));

	if (!fits && (await hasOutsiders(env, g))) await nudgeProfile(env, g, member, msg);
}

/** A group member's PureTalk account: theirs if they have one, else a light one. */
export async function ensureMember(env, from) {
	const tgId = String(from.id);
	let u = await getUser(env, tgId);
	if (u) return u;
	const { freshUser, ensureTempName } = await import('../../core/user.js');
	u = freshUser();
	u.groupOnly = true;
	u.profile.botLang = ['en', 'de', 'es', 'fr', 'it', 'pt', 'ru', 'ro', 'pl', 'nl', 'tr', 'id', 'uk'].includes(from.language_code) ? from.language_code : 'en';
	ensureTempName(u);
	await saveUser(env, tgId, u);
	return getUser(env, tgId);
}

async function hasOutsiders(env, g) {
	const row = await env.DB.prepare(
		'SELECT COUNT(*) n FROM room_members WHERE room_id = ? AND user_id != ? AND user_id NOT IN (SELECT user_id FROM bots)',
	)
		.bind(g.room_id, g.seat_id)
		.first();
	return (row?.n || 0) > 0;
}

/** Once a week per member: "set up your profile to talk with PureTalk people". */
async function nudgeProfile(env, g, member, msg) {
	const key = `tgg_nudge:${g.chat_id}:${member.id}`;
	const now = Date.now();
	if (await env.DB.prepare('SELECT 1 FROM cooldowns WHERE key = ? AND expires_at > ?').bind(key, now).first()) return;
	await env.DB.prepare('INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES (?, ?)').bind(key, now + 7 * DAY_MS).run();
	const lang = msg.from.language_code || 'en';
	const why = member.profile?.setupCompleted ? 'tgg_nudge_audience' : 'tgg_nudge_profile';
	await sendMessageHTML(g.chat_id, t(lang, why, { name: esc(msg.from.first_name || ''), link: telegramStartLink('profile') }), env.BOT_TOKEN, {
		reply_to_message_id: msg.message_id,
		disable_web_page_preview: true,
		disable_notification: true,
	}).catch(() => {});
}

async function migrated(env, oldId, newId) {
	const g = await groupByChat(env, oldId);
	if (!g) return;
	await env.DB.batch([
		env.DB.prepare('UPDATE tg_groups SET chat_id = ?, updated_at = ? WHERE chat_id = ?').bind(newId, Date.now(), oldId),
		env.DB.prepare('UPDATE identities SET telegram_id = ? WHERE id = ?').bind(newId, g.seat_id),
		env.DB.prepare('UPDATE tg_group_activity SET chat_id = ? WHERE chat_id = ?').bind(newId, oldId),
	]);
	const { forgetRecipient } = await import('../recipients.js');
	forgetRecipient(g.seat_id);
	forgetRecipient(oldId);
	forget();
}

async function renamed(env, chatId, title) {
	const g = await groupByChat(env, chatId);
	if (!g) return;
	await env.DB.prepare('UPDATE tg_groups SET title = ?, updated_at = ? WHERE chat_id = ?').bind(String(title).slice(0, 64), Date.now(), chatId).run();
	const meta = await getRoom(env, g.room_id);
	if (meta) await saveRoom(env, g.room_id, { ...meta, topic: String(title).slice(0, 64) });
	await env.DB.prepare('UPDATE users SET nickname = ? WHERE id = ?').bind(String(title).slice(0, 32), g.seat_id).run();
}

// ============================================================
// Connecting and settings (group admins)
// ============================================================

function settingsText(g, lang, title) {
	if (!g || g.status !== 'active') return t(lang, 'tgg_settings_off', { title: esc(title) });
	return t(lang, 'tgg_settings_on', {
		room: g.room_id,
		title: esc(g.title || title),
		visibility: t(lang, `tgg_vis_${g.visibility}`),
		audience: t(lang, `tgg_aud_${g.audience}`),
		bots: t(lang, g.bots_allowed ? 'tgg_bots_on' : 'tgg_bots_off'),
		prompts: t(lang, g.prompts ? 'tgg_prompts_on' : 'tgg_prompts_off'),
	});
}

async function settingsButtons(env, g, lang) {
	if (!g || g.status !== 'active') return [[{ text: t(lang, 'btn_tgg_connect'), callback_data: 'tgg_connect' }]];
	const rows = [
		[{ text: `${t(lang, 'tgg_label_visibility')}: ${t(lang, `tgg_vis_${g.visibility}`)}`, callback_data: 'tgg_vis' }],
		[{ text: `${t(lang, 'tgg_label_audience')}: ${t(lang, `tgg_aud_${g.audience}`)}`, callback_data: 'tgg_aud' }],
		[
			{ text: t(lang, 'btn_tgg_bots_menu'), callback_data: 'tgg_botsmenu' },
			{ text: t(lang, g.bots_allowed ? 'btn_tgg_bots_on' : 'btn_tgg_bots_off'), callback_data: 'tgg_bots' },
		],
		[{ text: t(lang, g.prompts ? 'btn_tgg_prompts_on' : 'btn_tgg_prompts_off'), callback_data: 'tgg_prompts' }],
	];
	if (g.visibility !== 'private') rows.push([{ text: t(lang, 'btn_tgg_link'), callback_data: 'tgg_link' }]);
	const bans = await env.DB.prepare('SELECT COUNT(*) n FROM tg_group_bans WHERE room_id = ? AND user_id NOT IN (SELECT user_id FROM bots)').bind(g.room_id).first();
	if (bans?.n) rows.push([{ text: t(lang, 'btn_tgg_clear_bans', { count: bans.n }), callback_data: 'tgg_unbanall' }]);
	rows.push([{ text: t(lang, 'btn_tgg_disconnect'), callback_data: 'tgg_off' }]);
	return rows;
}

async function settingsMenu(env, msg) {
	const chatId = String(msg.chat.id);
	const lang = msg.from.language_code || 'en';
	if (!(await isGroupAdmin(env, chatId, msg.from.id))) {
		return sendMessageHTML(chatId, t(lang, 'tgg_admins_only'), env.BOT_TOKEN, { reply_to_message_id: msg.message_id });
	}
	const g = await groupByChat(env, chatId);
	return sendMessageHTML(chatId, settingsText(g, lang, msg.chat.title || ''), env.BOT_TOKEN, {
		reply_markup: { inline_keyboard: await settingsButtons(env, g, lang) },
	});
}

const VIS_NEXT = { private: 'invite', invite: 'open', open: 'private' };

async function groupCallback(env, cb, ctx) {
	const data = cb.data || '';
	const chatId = String(cb.message.chat.id);
	const lang = cb.from.language_code || 'en';
	const token = env.BOT_TOKEN;

	if (data.startsWith('tgg_')) {
		if (!(await isGroupAdmin(env, chatId, cb.from.id))) return answerCallback(cb.id, token, t(lang, 'tgg_admins_only_short'), true);
		let g = await groupByChat(env, chatId);
		if (data === 'tgg_connect') {
			// Invite-only: a stranger's own group would be a way in (config/signups.js).
			const { signupMode } = await import('../../config/signups.js');
			const known = await getUser(env, String(cb.from.id));
			if ((!known || known.groupOnly) && (await signupMode(env)) !== 'open') return answerCallback(cb.id, token, t(lang, 'tgg_invite_only'), true);
		}
		const member = await ensureMember(env, cb.from);
		if (data === 'tgg_connect') {
			g = await connect(env, cb.message.chat, member);
		} else if (!g || g.status !== 'active') {
			return answerCallback(cb.id, token, t(lang, 'tgg_not_connected'), true);
		} else if (data === 'tgg_vis') {
			g = await update(env, g, { visibility: VIS_NEXT[g.visibility] || 'private' });
		} else if (data === 'tgg_aud') {
			g = await update(env, g, { audience: g.audience === 'teens' ? 'adults' : 'teens' });
		} else if (data === 'tgg_bots') {
			g = await update(env, g, { bots_allowed: g.bots_allowed ? 0 : 1 });
		} else if (data === 'tgg_prompts') {
			g = await update(env, g, { prompts: g.prompts ? 0 : 1 });
		} else if (data === 'tgg_link') {
			await answerCallback(cb.id, token);
			return sendMessageHTML(chatId, t(lang, 'tgg_invite_link', { link: startLink(g.room_id) }), token, { disable_web_page_preview: true });
		} else if (data === 'tgg_botsmenu' || data.startsWith('tgg_badd_') || data.startsWith('tgg_brm_')) {
			const botId = data.replace(/^tgg_(badd|brm|botsmenu)_?/, '');
			if (data.startsWith('tgg_badd_')) {
				if (!(await canSwitchOn(env, g, member, botId))) return answerCallback(cb.id, token, t(lang, 'err_access_denied'), true);
				if (!g.bots_allowed) return answerCallback(cb.id, token, t(lang, 'tgg_bots_switched_off'), true);
				await env.DB.prepare('INSERT OR IGNORE INTO tg_group_bots (room_id, bot_id, added_by, created_at) VALUES (?, ?, ?, ?)').bind(g.room_id, botId, member.id, Date.now()).run();
				await env.DB.prepare('DELETE FROM tg_group_bans WHERE room_id = ? AND user_id = ?').bind(g.room_id, botId).run();
				const { botJoin } = await import('../bots/rooms.js');
				const r = await botJoin(env, botId, g.room_id);
				if (!r.ok) return answerCallback(cb.id, token, (r.message || r.error).replace(/<[^>]+>/g, ''), true);
			} else if (data.startsWith('tgg_brm_')) {
				if (!(await (await import('../bots/index.js')).getBot(env, botId)) || botId === g.seat_id) return answerCallback(cb.id, token, t(lang, 'err_access_denied'), true);
				await env.DB.prepare('DELETE FROM tg_group_bots WHERE room_id = ? AND bot_id = ?').bind(g.room_id, botId).run();
				// Off stays off: its program can't rejoin, and a bot that goes in every group isn't
				// put back, until an admin switches it on here again.
				await env.DB.prepare('INSERT OR IGNORE INTO tg_group_bans (room_id, user_id, created_at) VALUES (?, ?, ?)').bind(g.room_id, botId, Date.now()).run();
				const { botLeave } = await import('../bots/rooms.js');
				await botLeave(env, botId, g.room_id);
			}
			const screen = await botsScreen(env, g, member, lang);
			await answerCallback(cb.id, token);
			return callTelegram('editMessageText', { chat_id: chatId, message_id: cb.message.message_id, text: screen.txt, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: { inline_keyboard: screen.buttons } }, token, env).catch(() => {});
		} else if (data === 'tgg_menu') {
			// back to the settings (re-drawn below)
		} else if (data === 'tgg_unbanall') {
			// People only: bots switched off here have their own switch (This group's bots).
			await env.DB.prepare('DELETE FROM tg_group_bans WHERE room_id = ? AND user_id NOT IN (SELECT user_id FROM bots)').bind(g.room_id).run();
		} else if (data === 'tgg_off') {
			await disconnect(env, g, member);
			g = await groupByChat(env, chatId);
		}
		await answerCallback(cb.id, token, t(lang, 'msg_setting_saved'), false);
		return callTelegram(
			'editMessageText',
			{ chat_id: chatId, message_id: cb.message.message_id, text: settingsText(g, lang, cb.message.chat.title || ''), parse_mode: 'HTML', reply_markup: { inline_keyboard: await settingsButtons(env, g, lang) } },
			token,
			env,
		).catch(() => {});
	}

	// Other buttons the bot posted in the group (a shoutout, a party, a game): they act for
	// the person who pressed, in their private chat with the bot.
	const member = await ensureMember(env, cb.from);
	if (!member?.profile?.setupCompleted) {
		return answerCallback(cb.id, token, t(lang, 'tgg_start_bot_first'), true);
	}
	const { handleCallback } = await import('../../handlers/callback.js');
	return handleCallback({ ...cb, message: { ...cb.message, message_id: undefined, chat: { id: Number(cb.from.id), type: 'private' } } }, env, ctx || { waitUntil: (p) => p });
}

/** Connects a group: its room, its seat, the settings row, and a note to the group. */
export async function connect(env, chat, byUser) {
	const chatId = String(chat.id);
	const title = String(chat.title || 'Telegram group').slice(0, 64);
	let g = await groupByChat(env, chatId);
	const now = Date.now();
	const roomId = g?.room_id || roomIdFor(chatId);
	let seatId = g?.seat_id;
	if (!seatId) {
		const { createBot } = await import('../bots/index.js');
		({ userId: seatId } = await createBot(env, { name: title.slice(0, 32), kind: 'tg_group', profile: { gender: 'a', bio: 'A Telegram group' } }));
		await env.DB.prepare('INSERT OR REPLACE INTO identities (id, telegram_id, created_at) VALUES (?, ?, ?)').bind(seatId, chatId, now).run();
	}
	// Deliveries to the seat now go to the group chat (the recipient cache may hold the old answer).
	const { forgetRecipient } = await import('../recipients.js');
	forgetRecipient(seatId);
	forgetRecipient(chatId);
	if (g) {
		await env.DB.prepare("UPDATE tg_groups SET status = 'active', title = ?, updated_at = ?, connected_by = ? WHERE chat_id = ?").bind(title, now, byUser?.id || null, chatId).run();
	} else {
		await env.DB.prepare('INSERT INTO tg_groups (chat_id, room_id, seat_id, title, connected_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
			.bind(chatId, roomId, seatId, title, byUser?.id || null, now, now)
			.run();
	}
	g = await groupByChat(env, chatId);
	await saveRoom(env, roomId, roomMeta({ ...g, _nsfw: await adultsNsfw() }, now));
	// The seat sits in the room quietly (no welcome card posted into the group).
	const { joinRoom } = await import('../../lib/db.js');
	await joinRoom(env, roomId, seatId, 'en', { keepOthers: true });
	await env.DB.prepare("UPDATE users SET state = 'in_group', group_id = ? WHERE id = ?").bind(roomId, seatId).run();
	forget();
	const lang = langOf(byUser);
	await sendMessageHTML(chatId, t(lang, 'tgg_connected', { title: esc(title), room: roomId }), env.BOT_TOKEN, { disable_web_page_preview: true }).catch(() => {});
	return g;
}

function roomMeta(g, now = Date.now(), prev = {}) {
	return {
		...prev,
		topic: g.title,
		type: g.audience === 'adults' && g._nsfw !== false ? 'nsfw' : 'sfw',
		isTgGroup: true,
		tgChatId: g.chat_id,
		audience: g.audience,
		visibility: g.visibility,
		isPrivate: g.visibility !== 'open',
		limitOverride: 100,
		createdAt: prev.createdAt || now,
		lastActivityTs: now,
	};
}

async function update(env, g, changes) {
	const cols = Object.keys(changes);
	await env.DB.prepare(`UPDATE tg_groups SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE chat_id = ?`)
		.bind(...cols.map((c) => changes[c]), Date.now(), g.chat_id)
		.run();
	const fresh = await groupByChat(env, g.chat_id);
	const meta = await getRoom(env, g.room_id);
	const nsfw = await adultsNsfw();
	await saveRoom(env, g.room_id, roomMeta({ ...fresh, _nsfw: nsfw }, Date.now(), meta || {}));
	if (changes.audience) {
		await env.DB.prepare('UPDATE users SET nsfw_enabled = ? WHERE id = ?').bind(fresh.audience === 'adults' && nsfw ? 1 : 0, g.seat_id).run();
		await removeOutsiders(env, fresh, (u) => !fitsAudience(u, fresh, { visitor: true, nsfwRoom: nsfw }), 'tgg_removed_audience');
	}
	if (changes.visibility === 'private') await removeOutsiders(env, fresh, () => true, 'tgg_removed_private');
	if (changes.bots_allowed === 0) await removeOutsiders(env, fresh, null, 'tgg_removed_bots', { botsOnly: true });
	return fresh;
}

/** Takes PureTalk people (or bots) out of a group's room, with a short note. */
async function removeOutsiders(env, g, shouldGo, messageKey, { botsOnly = false } = {}) {
	const { results } = await env.DB.prepare(
		`SELECT rm.user_id, (SELECT 1 FROM bots b WHERE b.user_id = rm.user_id) AS is_bot FROM room_members rm WHERE rm.room_id = ? AND rm.user_id != ?`,
	)
		.bind(g.room_id, g.seat_id)
		.all();
	for (const r of results || []) {
		if (botsOnly ? !r.is_bot : r.is_bot) continue;
		const u = await getUser(env, r.user_id);
		if (!u || (shouldGo && !shouldGo(u))) continue;
		await kickFromRoom(env, g, u, messageKey);
	}
}

async function kickFromRoom(env, g, u, messageKey) {
	const isBot = !!(await (await import('../bots/index.js')).getBot(env, u.id));
	if (isBot) {
		const { botLeave } = await import('../bots/rooms.js');
		await botLeave(env, u.id, g.room_id);
	} else if (u.groupId === g.room_id) {
		const { dispatchCallback } = await import('../../handlers/api/dispatch.js');
		await dispatchCallback(env, u.id, 'force_stop', null, { transport: 'internal' });
	}
	if (messageKey && !isBot) await sendMessageHTML(u.id, t(langOf(u), messageKey, { title: esc(g.title || '') }), env.BOT_TOKEN).catch(() => {});
}

/** Disconnects a group: everyone from PureTalk leaves its room; the group is told (unless silent). */
export async function disconnect(env, g, byUser, { silent = false } = {}) {
	await removeOutsiders(env, g, () => true, 'tgg_removed_disconnected');
	await removeOutsiders(env, g, null, null, { botsOnly: true });
	await env.DB.prepare('DELETE FROM room_members WHERE room_id = ?').bind(g.room_id).run();
	await env.DB.prepare("UPDATE users SET state = 'idle', group_id = NULL WHERE id = ?").bind(g.seat_id).run();
	await env.DB.prepare("UPDATE tg_groups SET status = 'disconnected', updated_at = ? WHERE chat_id = ?").bind(Date.now(), g.chat_id).run();
	await env.DB.prepare('DELETE FROM tg_group_outbox WHERE chat_id = ?').bind(g.chat_id).run();
	forget();
	if (!silent) await callTelegram('sendMessage', { chat_id: g.chat_id, text: t(langOf(byUser), 'tgg_disconnected'), parse_mode: 'HTML' }, env.BOT_TOKEN, env).catch(() => {});
}

/** A group admin replies /ptban to a post the bot made: that sender can't come back. */
async function banByReply(env, msg) {
	const chatId = String(msg.chat.id);
	const lang = msg.from.language_code || 'en';
	if (!(await isGroupAdmin(env, chatId, msg.from.id))) return sendMessageHTML(chatId, t(lang, 'tgg_admins_only'), env.BOT_TOKEN, { reply_to_message_id: msg.message_id });
	const g = await groupByChat(env, chatId);
	const replied = msg.reply_to_message?.message_id;
	const post = replied ? await env.DB.prepare('SELECT sender_id FROM tg_group_posts WHERE chat_id = ? AND message_id = ?').bind(chatId, replied).first() : null;
	if (!g || !post) return sendMessageHTML(chatId, t(lang, 'tgg_ban_how'), env.BOT_TOKEN, { reply_to_message_id: msg.message_id });
	await env.DB.prepare('INSERT OR IGNORE INTO tg_group_bans (room_id, user_id, created_at) VALUES (?, ?, ?)').bind(g.room_id, post.sender_id, Date.now()).run();
	const u = await getUser(env, post.sender_id);
	if (u) await kickFromRoom(env, g, u, 'tgg_removed_banned');
	return sendMessageHTML(chatId, t(lang, 'tgg_banned', { name: esc(nameOf(u, lang)) }), env.BOT_TOKEN, { reply_to_message_id: msg.message_id });
}

// ============================================================
// Joining a group's room from PureTalk
// ============================================================

/**
 * May `user` join this group's room? Called by every join path for tg_ rooms.
 * @returns {{ok: true, group} | {ok: false, message}}
 */
export async function checkJoin(env, user, roomId, { viaLink = false } = {}) {
	const lang = langOf(user);
	const g = await groupByRoom(env, roomId);
	if (!g || g.status !== 'active') return { ok: false, message: t(lang, 'err_party_not_found') };
	const isBot = !!(await (await import('../bots/index.js')).getBot(env, user.id));
	if (await isBanned(env, roomId, user.id)) return { ok: false, message: t(lang, 'tgg_err_banned') };
	if (isBot) return checkBotJoin(env, g, user, lang);
	if (g.visibility === 'private' && !(user.isAdmin || user.isMod)) return { ok: false, message: t(lang, 'tgg_err_private') };
	if (g.visibility === 'invite' && !viaLink && !(user.isAdmin || user.isMod)) return { ok: false, message: t(lang, 'tgg_err_invite') };
	const nsfw = await adultsNsfw();
	if (!fitsAudience(user, g, { visitor: true, nsfwRoom: nsfw })) return { ok: false, message: t(lang, g.audience === 'teens' ? 'tgg_err_audience_teens' : nsfw ? 'tgg_err_audience_adults_nsfw' : 'tgg_err_audience_adults') };
	return { ok: true, group: g };
}

/**
 * May this bot be in the group's room? Only if an admin there switched it on, or PureTalk's
 * admin put it in every group (/boteverywhere). A bot belonging to a member of the group
 * that asks to come in is noted as switched off, so the admins see it in their list.
 */
async function checkBotJoin(env, g, bot, lang) {
	if (!g.bots_allowed) return { ok: false, message: t(lang, 'tgg_err_no_bots') };
	const bots = await import('../bots/index.js');
	const row = await bots.getBot(env, bot.id);
	// Any audience: teens rooms are SFW rooms, where the server refuses 18+ media (platform/web/inbound.js).
	if (row?.everywhere) return { ok: true, group: g };
	// Its owner reads what it hears: a teen's bot stays out of adult groups, an adult's out of
	// teens groups, unless PureTalk's admin offers the bot to every group.
	const adult = await bots.hasAdultOwner(env, bot.id);
	if ((g.audience === 'teens') === adult && !row?.offered) return { ok: false, message: t(lang, g.audience === 'teens' ? 'tgg_err_audience_teens' : 'tgg_err_audience_adults') };
	if (await env.DB.prepare('SELECT 1 FROM tg_group_bots WHERE room_id = ? AND bot_id = ?').bind(g.room_id, bot.id).first()) return { ok: true, group: g };
	const owner = await env.DB.prepare('SELECT i.telegram_id FROM bots b JOIN identities i ON i.id = b.owner_id WHERE b.user_id = ?').bind(bot.id).first();
	if (owner?.telegram_id) {
		const res = await callTelegram('getChatMember', { chat_id: g.chat_id, user_id: Number(owner.telegram_id) }, env.BOT_TOKEN, env).catch(() => null);
		if (['creator', 'administrator', 'member', 'restricted'].includes(res?.result?.status)) {
			await env.DB.prepare('INSERT OR IGNORE INTO tg_group_bans (room_id, user_id, created_at) VALUES (?, ?, ?)').bind(g.room_id, bot.id, Date.now()).run();
		}
	}
	return { ok: false, message: t(lang, 'tgg_err_bot_not_added') };
}

/** A group admin may switch on: their own bots, bots offered to every group, and ones this group's list already has. */
async function canSwitchOn(env, g, admin, botId) {
	return !!(await env.DB.prepare(
		`SELECT 1 FROM bots b WHERE b.user_id = ? AND b.kind = 'external' AND (b.owner_id = ? OR b.everywhere = 1 OR b.offered = 1
		   OR EXISTS (SELECT 1 FROM tg_group_bans x WHERE x.room_id = ? AND x.user_id = b.user_id))`,
	)
		.bind(botId, admin.id, g.room_id)
		.first());
}

/**
 * A group's bots with a switch each: the ones in its room, then the ones it can have: offered
 * by PureTalk's admin, the group admin's own, and ones switched off here. Those only while they
 * are in use: a program nobody runs any more isn't worth a line.
 */
async function botsScreen(env, g, admin, lang) {
	const { inUse } = await import('../bots/index.js');
	const { results } = await env.DB.prepare(
		`SELECT b.user_id, b.name, b.kind, b.last_seen, b.created_at,
		   EXISTS (SELECT 1 FROM room_members rm WHERE rm.room_id = ? AND rm.user_id = b.user_id) AS is_on,
		   (b.everywhere = 1 OR b.offered = 1 OR EXISTS (SELECT 1 FROM tg_group_bans x WHERE x.room_id = ? AND x.user_id = b.user_id)) AS known,
		   (b.owner_id = ?) AS mine
		 FROM bots b WHERE b.kind != 'tg_group' ORDER BY b.name`,
	)
		.bind(g.room_id, g.room_id, admin.id)
		.all();
	const on = (results || []).filter((b) => b.is_on);
	const rest = [];
	for (const b of results || []) if (!b.is_on && b.kind === 'external' && (b.known || b.mine) && (await inUse(b))) rest.push(b);
	const off = rest.filter((b) => b.known);
	const addable = rest.filter((b) => !b.known);
	let txt = t(lang, 'tgg_bots_title', { title: esc(g.title || '') });
	const lines = [...on.map((b) => `✅ <b>${esc(b.name)}</b>`), ...off.map((b) => `🚫 <b>${esc(b.name)}</b>`)];
	txt += `\n\n${lines.length ? `${lines.join('\n')}\n\n${t(lang, 'tgg_bots_switch_hint')}` : t(lang, 'tgg_bots_none')}`;
	txt += `\n\n${t(lang, 'tgg_bots_howto', { room: g.room_id, link: 'https://puretalk.chat/bots/' })}`;
	if (!g.bots_allowed) txt += `\n\n${t(lang, 'tgg_bots_switched_off')}`;
	const buttons = [];
	for (const b of on.slice(0, 30)) buttons.push([{ text: `✅ ${b.name}`, callback_data: `tgg_brm_${b.user_id}` }]);
	for (const b of off.slice(0, 30)) buttons.push([{ text: `🚫 ${b.name}`, callback_data: `tgg_badd_${b.user_id}` }]);
	for (const b of addable.slice(0, 8)) buttons.push([{ text: `➕ ${t(lang, 'btn_tgg_bot_add', { name: b.name })}`, callback_data: `tgg_badd_${b.user_id}` }]);
	buttons.push([{ text: t(lang, 'btn_back'), callback_data: 'tgg_menu' }]);
	return { txt, buttons };
}

/** Said to a PureTalk user right after they joined a group's room. */
export async function afterJoin(env, user, roomId) {
	const g = await groupByRoom(env, roomId);
	if (!g) return;
	await sendMessageHTML(user.id, t(langOf(user), 'tgg_join_notice', { title: esc(g.title || '') }), env.BOT_TOKEN).catch(() => {});
}

/** Open groups someone could join, for the Hub and the web. */
export async function openGroupsFor(env, user) {
	const { results } = await env.DB.prepare("SELECT * FROM tg_groups WHERE status = 'active' AND visibility = 'open' ORDER BY updated_at DESC LIMIT 50").all();
	const out = [];
	const nsfw = await adultsNsfw();
	for (const g of results || []) {
		if (!fitsAudience(user, g, { visitor: true, nsfwRoom: nsfw })) continue;
		const row = await env.DB.prepare('SELECT COUNT(*) n FROM room_members WHERE room_id = ? AND user_id != ?').bind(g.room_id, g.seat_id).first();
		const active = await env.DB.prepare('SELECT COUNT(*) n FROM tg_group_activity WHERE chat_id = ? AND last_at > ?').bind(g.chat_id, Date.now() - DAY_MS).first();
		out.push({ roomId: g.room_id, title: g.title, audience: g.audience, inRoom: row?.n || 0, activeToday: active?.n || 0 });
	}
	return out.sort((a, b) => b.activeToday + b.inRoom - (a.activeToday + a.inRoom));
}

// ============================================================
// Posting into a group (rate limit, bundling, who wrote what)
// ============================================================

const SEND_METHODS = new Set(['sendMessage', 'sendPhoto', 'sendVideo', 'sendAnimation', 'sendSticker', 'sendDocument', 'sendVoice', 'sendAudio', 'sendVideoNote', 'copyMessage', 'sendDice']);

/** All bot calls into a group chat go through here (lib/telegram.js). */
export async function deliverToGroup(env, method, body, token) {
	const chatId = String(body.chat_id);
	if (!SEND_METHODS.has(method)) return callTelegram(method, body, token, env);
	const g = await groupByChat(env, chatId);
	if (!g || g.status !== 'active') return callTelegram(method, body, token, env); // e.g. the settings menu before connecting
	const now = Date.now();
	if (await takeSlot(env, g, now)) {
		await flushOutbox(env, g, token, now, { slotTaken: true });
		return callTelegram(method, body, token, env);
	}
	// Busy: keep it for the next bundled post.
	const text = body.text ?? body.caption ?? '';
	const label = method === 'sendMessage' ? text : `${text ? `${text} ` : ''}${t('en', 'tgg_media_bundled')}`;
	await env.DB.prepare('INSERT INTO tg_group_outbox (chat_id, text, created_at) VALUES (?, ?, ?)').bind(chatId, String(label).slice(0, 1000), now).run();
	return { ok: true, result: { message_id: 0, chat: { id: chatId }, date: Math.floor(now / 1000), _bundled: true } };
}

async function takeSlot(env, g, now) {
	const res = await env.DB.prepare(
		`UPDATE tg_groups SET
		   post_window_count = CASE WHEN post_window_start <= ? THEN 1 ELSE post_window_count + 1 END,
		   post_window_start = CASE WHEN post_window_start <= ? THEN ? ELSE post_window_start END
		 WHERE chat_id = ? AND (post_window_start <= ? OR post_window_count < ?)`,
	)
		.bind(now - 60000, now - 60000, now, g.chat_id, now - 60000, POSTS_PER_MINUTE)
		.run();
	return !!res?.meta?.changes;
}

/** Posts what waited as one message (needs a free slot). */
async function flushOutbox(env, g, token, now = Date.now(), { slotTaken = false } = {}) {
	const { results } = await env.DB.prepare('SELECT id, text FROM tg_group_outbox WHERE chat_id = ? ORDER BY id LIMIT 30').bind(g.chat_id).all();
	if (!results?.length) return;
	if (!slotTaken && !(await takeSlot(env, g, now))) return;
	const parts = [];
	let len = 0;
	const used = [];
	for (const r of results) {
		if (len + r.text.length > 3800) break;
		parts.push(r.text);
		len += r.text.length + 2;
		used.push(r.id);
	}
	await env.DB.prepare(`DELETE FROM tg_group_outbox WHERE id IN (${used.map(() => '?').join(',')})`).bind(...used).run();
	await callTelegram('sendMessage', { chat_id: g.chat_id, text: parts.join('\n\n'), parse_mode: 'HTML', disable_web_page_preview: true }, token, env).catch(() => {});
}

/** The relay posted `messageId` into a group seat's chat on behalf of `senderId`. */
export async function notePost(env, seatId, messageId, senderId) {
	if (!messageId || !(await isSeat(env, seatId))) return;
	const g = await env.DB.prepare('SELECT chat_id FROM tg_groups WHERE seat_id = ?').bind(String(seatId)).first();
	if (!g) return;
	await env.DB.prepare('INSERT OR REPLACE INTO tg_group_posts (chat_id, message_id, sender_id, created_at) VALUES (?, ?, ?, ?)')
		.bind(g.chat_id, Number(messageId), String(senderId), Date.now())
		.run()
		.catch(() => {});
}

// ============================================================
// Boards in the group: /top and /events
// ============================================================

async function topBoard(env, g, lang) {
	const { results } = await env.DB.prepare(
		`SELECT a.user_id, a.messages, u.nickname, u.temp_name, u.rating_sum, u.rating_count FROM tg_group_activity a JOIN users u ON u.id = a.user_id
		 WHERE a.chat_id = ? AND a.last_at > ? ORDER BY a.messages DESC LIMIT 10`,
	)
		.bind(g.chat_id, Date.now() - 30 * DAY_MS)
		.all();
	if (!results?.length) return sendMessageHTML(g.chat_id, t(lang, 'tgg_top_empty'), env.BOT_TOKEN);
	const medal = (i) => ['🥇', '🥈', '🥉'][i] || `${i + 1}.`;
	const lines = results.map((r, i) => {
		const karma = r.rating_count >= 5 ? ` · ⭐ ${(r.rating_sum / r.rating_count).toFixed(1)}` : '';
		const name = r.nickname && r.nickname !== 'identity_anon' ? r.nickname : r.temp_name || 'Anon';
		return `${medal(i)} <b>${esc(name)}</b>: ${r.messages}${karma}`;
	});
	return sendMessageHTML(g.chat_id, `${t(lang, 'tgg_top_title', { title: esc(g.title || '') })}\n\n${lines.join('\n')}`, env.BOT_TOKEN, {
		reply_markup: { inline_keyboard: [[{ text: t(lang, 'btn_tgg_meet'), url: telegramStartLink('match') }]] },
	});
}

async function eventsBoard(env, g, lang) {
	const lines = [];
	const buttons = [];
	// Planned events: this group's own, then the schedule's next ones (core/events.js).
	const ev = await import('../../core/events.js');
	const { results: own } = await env.DB.prepare("SELECT id FROM events WHERE room_id = ? AND status IN ('scheduled', 'live') ORDER BY starts_at LIMIT 4").bind(g.room_id).all();
	const ownEvents = (await Promise.all((own || []).map((r) => ev.getEvent(env, r.id)))).filter(Boolean);
	const line = (e) => `${e.status === 'live' ? '🟢' : '🕐'} ${ev.relLabel(e.startsAt, lang)}: ${ev.ACTIVITIES[e.activity]?.emoji || '📅'} <b>${esc(e.title)}</b>`;
	if (ownEvents.length) lines.push(`${t(lang, 'tgg_events_here')}\n${ownEvents.map(line).join('\n')}`);
	const viewerProfile = { age: g.audience === 'teens' ? '15' : '25', nsfwEnabled: g.audience === 'adults' && (await adultsNsfw()), setupCompleted: true };
	const others = (await ev.listEvents(env, { id: `group:${g.room_id}`, profile: viewerProfile }).catch(() => [])).filter((e) => e.roomId !== g.room_id).slice(0, 4);
	if (others.length) {
		const named = await Promise.all(others.map(async (e) => `${line(e)} · ${esc(await ev.placeName(env, e, lang))}`));
		lines.push(`${t(lang, 'tgg_events_schedule')}\n${named.join('\n')}`);
	}
	for (const e of [...ownEvents, ...others].slice(0, 4)) buttons.push([{ text: `${ev.ACTIVITIES[e.activity]?.emoji || '📅'} ${e.title.slice(0, 30)}`, url: telegramStartLink(`ev_${e.id}`) }]);
	const { getLiveShoutouts } = await import('../../lib/db.js');
	const viewer = { profile: { age: g.audience === 'teens' ? '15' : '25', nsfwEnabled: g.audience === 'adults' && (await adultsNsfw()) } };
	for (const s of (await getLiveShoutouts(env, viewer)).slice(0, 3)) {
		lines.push(`📢 <b>${esc(s.name === 'identity_anon' ? 'Anon' : s.name)}</b>: <i>"${esc(s.text)}"</i>`);
		buttons.push([{ text: `📢 ${s.name === 'identity_anon' ? 'Anon' : s.name}`, callback_data: `shout_go_${s.id}` }]);
	}
	const { getActiveGroupIds } = await import('../../lib/db.js');
	let parties = 0;
	for (const id of await getActiveGroupIds(env)) {
		if (!id?.startsWith('party_') || parties >= 3) continue;
		const meta = await getRoom(env, id);
		if (!meta || meta.isPrivate || (g.audience === 'teens' && meta.type === 'nsfw')) continue;
		parties++;
		lines.push(`${meta.status === 'scheduled' ? '📅' : '🎉'} <b>${esc(meta.topic || 'Party')}</b>`);
		buttons.push([{ text: `🎉 ${String(meta.topic || 'Party').slice(0, 30)}`, url: telegramStartLink(id) }]);
	}
	buttons.push([
		{ text: t(lang, 'btn_tgg_post_shoutout'), url: telegramStartLink('post_shoutout') },
		{ text: t(lang, 'btn_tgg_host_party'), url: telegramStartLink('host_party') },
	]);
	buttons.push([{ text: t(lang, 'btn_tgg_events_open'), url: telegramStartLink('events') }]);
	const txt = `${lines.length ? `${t(lang, 'tgg_events_title')}\n\n${lines.join('\n\n')}` : t(lang, 'tgg_events_empty')}\n\n${t(lang, 'tgg_events_footer')}`;
	return sendMessageHTML(g.chat_id, txt, env.BOT_TOKEN, { reply_markup: { inline_keyboard: buttons }, disable_web_page_preview: true });
}

// ============================================================
// Every minute
// ============================================================

/**
 * A bot no longer in every group leaves the groups whose rules don't let it in (the ones
 * it was only in because of that); it stays where it is allowed anyway.
 */
export async function withdrawBot(env, botId) {
	const { results } = await env.DB.prepare("SELECT rm.room_id FROM room_members rm WHERE rm.user_id = ? AND rm.room_id LIKE 'tg_%'").bind(botId).all();
	const bot = await getUser(env, botId);
	const { botLeave } = await import('../bots/rooms.js');
	let left = 0;
	for (const { room_id } of results || []) {
		const g = await groupByRoom(env, room_id);
		const ok = g && bot ? await checkBotJoin(env, g, bot, 'en') : { ok: false };
		if (!ok.ok) {
			await botLeave(env, botId, room_id);
			left++;
		}
	}
	return left;
}

export async function groupsTick(env, token = env.BOT_TOKEN, now = Date.now()) {
	const { results } = await env.DB.prepare("SELECT DISTINCT o.chat_id FROM tg_group_outbox o JOIN tg_groups g ON g.chat_id = o.chat_id WHERE g.status = 'active'").all();
	for (const { chat_id } of results || []) {
		const g = await groupByChat(env, chat_id);
		if (g) await flushOutbox(env, g, token, now);
	}
	await env.DB.prepare('DELETE FROM tg_group_outbox WHERE created_at < ?').bind(now - 10 * 60 * 1000).run();
	await env.DB.prepare('DELETE FROM tg_group_posts WHERE created_at < ?').bind(now - 2 * DAY_MS).run();
	// Light accounts nobody used for 30 days (they never opened the bot).
	const { results: stale } = await env.DB.prepare('SELECT id FROM users WHERE group_only = 1 AND last_action_ts < ? AND created_at < ? LIMIT 20')
		.bind(now - LIGHT_ACCOUNT_DAYS * DAY_MS, now - LIGHT_ACCOUNT_DAYS * DAY_MS)
		.all();
	if (stale?.length) {
		const { destroyUser } = await import('../../core/user.js');
		for (const { id } of stale) await destroyUser(env, id).catch(() => {});
	}
}

/**
 * Room ids someone can put their bot in: the Telegram groups they connected or chat in,
 * and PureTalk's main rooms. For /rooms, /newbot and /mybots.
 */
export async function roomIdsFor(env, user, lang = langOf(user)) {
	const { results } = await env.DB.prepare(
		`SELECT DISTINCT g.room_id, g.title FROM tg_groups g
		 WHERE g.status = 'active' AND (g.connected_by = ? OR g.chat_id IN (SELECT chat_id FROM tg_group_activity WHERE user_id = ?))
		 ORDER BY g.updated_at DESC LIMIT 10`,
	)
		.bind(user.id, user.id)
		.all();
	const groups = (results || []).map((g) => `👥 ${esc(g.title || '')}: <code>${g.room_id}</code>`);
	const main = ['global_sfw_lounge', ...(user.profile?.nsfwEnabled ? ['global_nsfw_den'] : [])].map((id) => `🛋️ ${t(lang, id === 'global_sfw_lounge' ? 'lobby_name_lounge' : 'lobby_name_den')}: <code>${id}</code>`);
	return t(lang, 'bot_room_ids', { groups: groups.length ? groups.join('\n') : t(lang, 'bot_room_ids_no_groups'), main: main.join('\n') });
}

/** For the admin tools: every connected group. */
export async function listGroups(env) {
	const { results } = await env.DB.prepare('SELECT * FROM tg_groups ORDER BY updated_at DESC LIMIT 200').all();
	return results || [];
}

