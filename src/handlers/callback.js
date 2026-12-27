// src/handlers/callback.js
import { getUser, saveUser } from '../lib/db.js'; // Relational SQL D1 imports
import { answerCallback, sendMessageHTML } from '../lib/telegram.js';
import { showMainMenu } from '../ui/chat.js';
import { migrateUser } from '../core/user.js';
import { t } from '../config/locales.js';
import { esc } from '../lib/utils.js';

// Sub-Handler Imports
import { handleOnboardingCallbacks } from './callbacks/onboarding.js';
import { handleProfileCallbacks } from './callbacks/profile.js';
import { handleChatCallbacks } from './callbacks/chat.js';
import { handleShopCallbacks } from './callbacks/shop.js';
import { handleSocialCallbacks } from './callbacks/social.js';
import { handleGameCallbacks } from './callbacks/games.js';
import { handleShoutoutCallbacks } from './callbacks/shoutouts.js';

/**
 * Runs the handler, then re-checks the jail for users who are serving a
 * sentence: whatever the action was, they end up back in their jail room.
 */
export async function handleCallback(cb, env, ctx) {
	const result = await handleCallbackInner(cb, env, ctx);
	// Buttons that answer for themselves (popups) but ended without a word: stop the spinner.
	await (await import('../lib/telegram.js')).answerCallback(cb.id, env.BOT_TOKEN).catch(() => {});
	try {
		const { resolveIdentity, getJailSentence, getUser } = await import('../lib/db.js');
		const uuid = await resolveIdentity(env, String(cb.message.chat.id));
		if (uuid && (await getJailSentence(env, uuid))) {
			const u = await getUser(env, uuid);
			if (u) await (await import('../core/jail.js')).enforceJail(env, u);
		}
	} catch (e) {
		console.error('[JAIL-POSTCHECK]', e?.message || e);
	}
	return result;
}

async function handleCallbackInner(cb, env, ctx) {
	const chatId = cb.message.chat.id.toString();
	let data = cb.data;
	const token = env.BOT_TOKEN;
	const msgId = cb.message.message_id;
	const adminId = env.ADMIN_ID ? env.ADMIN_ID.toString() : '0';

	try {
		console.log(`[CALLBACK-ENTRY] Chat: ${chatId} | Data: "${data}"`);

		// 1. BAN CHECK
		const { isUserBanned } = await import('../lib/db.js');
		if (await isUserBanned(env, chatId)) {
			return answerCallback(cb.id, token, '⛔️ Your account is banned.', true);
		}

		const { interceptCallback } = await import('../platform/federation/home.js');
		if (await interceptCallback(env, cb)) return;

		// 2. LOAD & MIGRATE USER (Relational)
		let user = await getUser(env, chatId);
		if (!user) return;
		user = migrateUser(user, chatId, adminId);

		// Bots live in rooms; random 1-on-1 matching is for people (nobody should be
		// paired with a program without knowing).
		if (/^(search_|confirm_skip_yes|do_next)/.test(data)) {
			const { getBot } = await import('../platform/bots/index.js');
			if (await getBot(env, user.id)) return answerCallback(cb.id, token, '🤖 Bots cannot use random 1-on-1 matching.', true);
		}

		if (data.startsWith('fedpeer_')) {
			const { handlePeerAdmin } = await import('../platform/federation/host.js');
			const done = await handlePeerAdmin(env, user, data);
			return answerCallback(cb.id, token, done || '❌ Admins only.', true);
		}

		// Admins: which bots Telegram groups can have, and clearing out abandoned ones.
		if (data.startsWith('botoffer_') || data.startsWith('botclean_')) {
			const screen = await (await import('../platform/bots/index.js')).handleBotAdmin(env, user, data);
			await answerCallback(cb.id, token, screen ? '' : '❌ Admins only.', !screen);
			if (!screen) return;
			const { sendMenuOrEdit } = await import('../lib/telegram.js');
			return sendMenuOrEdit(chatId, screen.txt, screen.buttons, token, msgId, 'HTML');
		}

		const { noteActiveTransport } = await import('../platform/recipients.js');
		await noteActiveTransport(env, user, cb._transport || 'telegram').catch(() => {});

		// --- JAIL EXPIRE/RELEASE AUTODETECT ---
		if (user.groupId === 'sfw_jail' || user.groupId === 'nsfw_jail') {
			const { getJailSentence } = await import('../lib/db.js');
			const activeSentence = await getJailSentence(env, user.id); // 🎯 Fix: use user.id (UUID)

			// 🎯 FIXED: Bypass this eviction check if the user is an Admin or Moderator
			if (!activeSentence && !user.isAdmin && !user.isMod) {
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

				await answerCallback(cb.id, token);
				const { showMainMenu } = await import('../ui/chat.js');
				return showMainMenu(chatId, token, user);
			}
		}

		// 3. JAIL: a jailed user is always in their jail room, and only a short list
		// of buttons works there (games in the room, their own profile, help).
		const jailCore = await import('../core/jail.js');
		const jailState = await jailCore.enforceJail(env, user);
		if (jailState.sentence && !jailCore.jailAllowsCallback(data)) {
			const errMsg =
				t(user.profile.botLang || 'en', 'err_jailed_escape') === 'err_jailed_escape'
					? '🔒 You are jailed! You cannot leave or start other chats until your sentence is over.'
					: t(user.profile.botLang || 'en', 'err_jailed_escape');
			return answerCallback(cb.id, token, errMsg.replace(/<[^>]+>/g, ''), true);
		}

		// 3. ACTION LOCK (Targeted Debounce to prevent double-tapping state-changing buttons)
		const now = Date.now();
		const isStateChanging =
			data.includes('join') ||
			data.includes('leave') ||
			data.includes('stop') ||
			data.includes('next') ||
			data.startsWith('friend_') ||
			data.startsWith('accept_') ||
			data.startsWith('force_accept_') ||
			data.startsWith('throw_dice_') ||
			data === 'game_spin' ||
			data.startsWith('poke_') ||
			data.startsWith('gift_') ||
			data.startsWith('buy_') ||
			data.startsWith('bounty_') ||
			data.startsWith('confirm_') ||
			data === 'play_blackjack' ||
			data.startsWith('bj_') ||
			data.startsWith('rate_'); // 🛡️ Added to prevent rapid-click exploits
		// The double-tap guard is for people; the system acting for someone (e.g. putting
		// them back in their room after a 1-on-1, core/greeters.js) isn't a tap.
		if (isStateChanging && cb._transport !== 'internal') {
			if (user.lastActionTs && now - user.lastActionTs < 800) {
				return answerCallback(cb.id, token, '⏳ Processing...');
			}
			user.lastActionTs = now;
			await saveUser(env, chatId, user); // Persist the action lock timestamp to SQLite
		}

		if (user.awaitingInput) user.awaitingInput = null;

		// ============================================================
		// --- IDENTITY RESOLUTION ENGINE ---
		// ============================================================
		const resolveWhitelist = [
			'block_',
			'unblock_',
			'friend_add_',
			'friend_rm_',
			'poke_',
			'secretdm_',
			'group_member_',
			'rate_',
			'report_target_',
			'report_reason_',
			'reply_whisper_',
			'ping_friend_',
			'force_accept_inbox_',
			'group_summon_one_',
			'accept_inbox_',
			'mod_ban_',
			'mod_warn_',
			'shout_chat_',
			'init_gift_',
			'connect_campaign_',
		];

		const needsResolution = resolveWhitelist.some((prefix) => data.startsWith(prefix));

		if (needsResolution) {
			const parts = data.split('_');
			let changed = false;

			for (let i = 0; i < parts.length; i++) {
				const p = parts[i];
				const looksLikeAlias = p === 'u' && parts[i + 1];
				const looksLikeLegacy = /^\d{7,}$/.test(p);

				if (looksLikeAlias || looksLikeLegacy) {
					const { resolveTID } = await import('../lib/db.js');
					const idToLookup = looksLikeAlias ? `u_${parts[i + 1]}` : p;
					const realTID = await resolveTID(env, idToLookup);

					if (realTID) {
						if (looksLikeAlias) parts.splice(i, 2, realTID);
						else parts[i] = realTID;
						changed = true;
					}
				}
			}
			if (changed) data = parts.join('_');
		}

		// ============================================================
		// 4. ACKNOWLEDGE (POPUP FIREWALL)
		// ============================================================
		const requiresPopup =
			data === 'err_nsfw_gate' ||
			data === 'ob_claim_chest' ||
			+data.startsWith('join_lobby_') ||
			+data.startsWith('confirm_join_room_') ||
			+data.startsWith('party_join_direct_') ||
			data.startsWith('report_') ||
			data.startsWith('buy_') ||
			data.startsWith('poke_') ||
			data.startsWith('gift_') ||
			data.startsWith('party_') ||
			data.startsWith('accept_inbox_') ||
			data.startsWith('force_accept_inbox_') ||
			data.startsWith('mod_') ||
			data.startsWith('shout_') || // shoutouts answer themselves (not enough coins, gone, ...)
			data.startsWith('ev_') || // so do events ("not yet", "gone") and the time picker
			data.startsWith('club_') || // and clubs ("only the owner", "free visit used", ticket bought)
			data.startsWith('creq_') || // a bot asking for coins
			data.startsWith('tip_') ||
			data.startsWith('shopx_') ||
			data.startsWith('manage_club_') ||
			data.startsWith('tz_') ||
			data.startsWith('greet_') || // so do greeter buttons ("someone already said hi")
			data.startsWith('fchat_') || // and friend chat requests ("they're busy", "expired")
			data.startsWith('friend_chat_') ||
			data === 'toggle_friend_alerts' ||
			data === 'toggle_hide_presence' ||
			data.startsWith('wait_room_') ||
			data === 'wait_keep' ||
			data === 'looking_stop' ||
			data === 'post_shoutout' ||
			data.startsWith('throw_dice_') || // 🎯 FIXED: Allows dice alerts to display
			data.startsWith('arcade_') || // 🎯 FIXED: Allows arcade alerts to display
			data.startsWith('bj_') || // 🎯 FIXED: Allows blackjack alerts to display
			// Multiplayer games answer themselves (errors like "only the host can start").
			data.startsWith('ww_') ||
			data.startsWith('poker_') ||
			data.startsWith('masq_') ||
			data.startsWith('game_reset_') ||
			data === 'game_spin';

		if (cb.id !== '0' && !requiresPopup) {
			await answerCallback(cb.id, token);
		}

		// Navigation
		if (data === 'back_main') {
			const { getKV, delKV } = await import('../lib/db.js');
			const { tg } = await import('../lib/telegram.js');

			// 🛡️ WALLET CLEANER: Delete both potential Wallet & Ledger messages on exit
			const msg1Id = await getKV(env, `wallet_msg1:${chatId}`, null);
			const msg2Id = await getKV(env, `wallet_msg2:${chatId}`, null);

			if (msg1Id) {
				await tg('deleteMessage', { chat_id: chatId, message_id: msg1Id }, token).catch(() => {});
				await delKV(env, `wallet_msg1:${chatId}`);
			}
			if (msg2Id) {
				await tg('deleteMessage', { chat_id: chatId, message_id: msg2Id }, token).catch(() => {});
				await delKV(env, `wallet_msg2:${chatId}`);
			}

			const msg2IdHub = await getKV(env, `hub_msg2:${chatId}`, null);
			if (msg2IdHub) {
				await tg('deleteMessage', { chat_id: chatId, message_id: Number(msg2IdHub) }, token).catch(() => {});
				await delKV(env, `hub_msg2:${chatId}`);
			}

			return showMainMenu(chatId, token, user);
		}
		if (data === 'noop') return answerCallback(cb.id, token);

		const context = { cb, env, user, data, chatId, token, msgId, ctx };
		// ============================================================
		// 5. ROUTING LOGIC
		// ============================================================

		// Bots move only coins that exist (core/wallet.js): no welcome coins, and none of the
		// house's coin games (arcade, blackjack, werewolf's house bonus, poker, masquerade).
		if (/^(ob_claim_chest|throw_dice_|arcade_|play_blackjack|bj_|ww_|poker_|masq_|bet_opt_|rate_)/.test(data)) {
			const { isBotAccount } = await import('../core/wallet.js');
			if (await isBotAccount(env, user.id)) return answerCallback(cb.id, token, 'Bots can’t play coin games or collect rewards. They can charge and pay people with coins they have.', true);
		}

		// --- A. ONBOARDING ---
		if (data.startsWith('ob_') || data === 'skip_onboarding' || data === 'ob_nick_skip') {
			return handleOnboardingCallbacks(context);
		}

		// --- A1. FRIENDS: live chat requests and the friend settings ---
		if (data.startsWith('fchat_') || data === 'toggle_friend_alerts' || data === 'toggle_hide_presence') {
			const { handleFriendCallbacks } = await import('./callbacks/friends.js');
			return handleFriendCallbacks(context);
		}

		// --- A2. NEWCOMERS MEET THE COMMUNITY (greeters) ---
		if (data.startsWith('greet_') || data.startsWith('wait_room_') || data === 'wait_keep' || data === 'looking_stop') {
			const { handleGreeterCallbacks } = await import('./callbacks/greeters.js');
			return handleGreeterCallbacks(context);
		}

		// --- A2b. A BOT ASKING FOR COINS (core/wallet.js) ---
		if (data.startsWith('creq_pay_') || data.startsWith('creq_no_')) {
			const pay = data.startsWith('creq_pay_');
			const { answerCharge } = await import('../core/wallet.js');
			const r = await answerCharge(env, user, data.slice(pay ? 9 : 8), pay);
			const lang = user.profile?.botLang || 'en';
			await answerCallback(cb.id, token, r.ok ? t(lang, r.paid ? 'wallet_toast_paid' : 'wallet_toast_declined', { amount: r.amount }) : r.message, !r.ok);
			const { tg } = await import('../lib/telegram.js');
			await tg('editMessageReplyMarkup', { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } }, token).catch(() => {});
			return;
		}

		// --- A2c. BOTS IN 1-ON-1S: each person's switches (platform/bots/private.js) ---
		if (data === 'cbot_menu' || data.startsWith('cbot_t_')) {
			const priv = await import('../platform/bots/private.js');
			if (data.startsWith('cbot_t_')) await priv.toggleBot(env, user, data.slice('cbot_t_'.length));
			const { txt, buttons } = await priv.botsMenu(env, user);
			const { sendMenu, sendMenuOrEdit } = await import('../lib/telegram.js');
			// Opened from the chat card: a message of its own, so the card stays.
			if (data === 'cbot_menu') return sendMenu(chatId, txt, buttons, token, 'HTML');
			return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
		}

		// --- A3. EVENTS AND THE SCHEDULE ---
		if (data.startsWith('ev_') || data.startsWith('tz_')) {
			const { handleEventCallbacks } = await import('./callbacks/events.js');
			return handleEventCallbacks(context);
		}

		// --- B. SHOUTOUTS ---
		if (data.startsWith('shout_') || data === 'post_shoutout' || data.startsWith('bounty_release:') || data.startsWith('bounty_claim_')) {
			const { handleShoutoutCallbacks } = await import('./callbacks/shoutouts.js');
			return handleShoutoutCallbacks(context);
		}

		// --- C. MODERATION ---
		if (data.startsWith('mod_')) {
			if (user.isMod || user.isAdmin) {
				const { handleModActions } = await import('./callbacks/mod_actions.js');
				return handleModActions(context);
			}
			return answerCallback(cb.id, token, '❌ Permission Denied.', true);
		}

		// --- D. SOCIAL & FRIENDS ---
		if (
			data === 'view_friends' ||
			data.startsWith('view_friends_page_') ||
			data === 'view_referral' ||
			data === 'view_achievements' ||
			data === 'view_help' ||
			data === 'contact_admin' ||
			data.startsWith('ping_') ||
			data.startsWith('poke_') ||
			data.startsWith('social_') ||
			data.startsWith('friend_') ||
			data.startsWith('block_') ||
			data.startsWith('unblock_') ||
			data.startsWith('secretdm_') ||
			data.startsWith('report_target_') ||
			data.startsWith('report_reason_') ||
			data === 'party_invite_friends' ||
			data === 'party_invite_all' ||
			data.startsWith('party_invite_one_') ||
			data === 'group_invite_friends' ||
			data.startsWith('group_invite_friends_page_') ||
			data.startsWith('group_summon_one_')
		) {
			return handleSocialCallbacks(context);
		}

		// --- E. SHOP & COSMETICS ---
		if (data.startsWith('stats_toggle_')) {
			const window = data.replace('stats_toggle_', '');
			const { sendPersonalStats } = await import('../ui/stats.js');
			return sendPersonalStats(chatId, user, env, token, null, window, 0);
		}

		if (data.startsWith('stats_logpage_')) {
			const parts = data.split('_'); // stats_logpage_timeWindow_newPageIdx
			const timeWindow = parts[2];
			const newPageIdx = parseInt(parts[3], 10) || 0;

			const { sendPersonalStats } = await import('../ui/stats.js');
			return sendPersonalStats(chatId, user, env, token, null, timeWindow, newPageIdx);
		}

		if (data === 'view_leaderboard') {
			const { sendGlobalLeaderboard } = await import('../ui/stats.js');
			return sendGlobalLeaderboard(chatId, user, env, token, msgId);
		}
		if (
			data.startsWith('tip_menu_') ||
			data.startsWith('tip_send_') ||
			data.startsWith('shopx_') ||
			data === 'view_shop' ||
			data === 'open_gifts' ||
			data === 'gift_coins_init' ||
			data.startsWith('init_gift_') ||
			data.startsWith('shop_view_') ||
			data.startsWith('buy_') ||
			data.startsWith('gift_') ||
			data.startsWith('rate_') ||
			data.startsWith('equip_') ||
			data.startsWith('stars_')
		) {
			return handleShopCallbacks(context);
		}

		// --- F. CHAT, GROUPS & PARTIES ---
		if (
			data === 'nudge_join_italy' ||
			data === 'nudge_join_germany' ||
			data === 'nudge_join_india' ||
			data === 'nudge_join_indonesia' ||
			data === 'err_nsfw_gate' ||
			data === 'cancel_search' ||
			data === 'search_global' ||
			data === 'search_filtered' ||
			data === 'search_group_sfw' ||
			data === 'search_group_nsfw' ||
			data === 'view_my_parties' ||
			data === 'group_arcade' ||
			data.startsWith('throw_dice_') ||
			data.startsWith('hub_view_') ||
			data.startsWith('confirm_join_room_') ||
			data.startsWith('manage_party_') ||
			data.startsWith('party_do_cancel_') ||
			data.startsWith('party_cancel_confirm_') ||
			data === 'force_stop' ||
			data.startsWith('party_move_now_') ||
			data.startsWith('party_divert_all_') ||
			data === 'host_party_menu' ||
			data.startsWith('join_lobby_') ||
			data.startsWith('host_') ||
			data.startsWith('host_time_') ||
			data.startsWith('party_join_direct_') ||
			data.startsWith('confirm_') ||
			data.startsWith('pvote_') ||
			data === 'view_party_board' ||
			data === 'view_feed' ||
			data === 'view_inbox' ||
			data === 'back_chat' ||
			data === 'do_stop' ||
			data === 'do_next' ||
			data.startsWith('party_pub_') ||
			data.startsWith('party_sil_') ||
			data.startsWith('party_mute_') || // 🎯 ADDED: Mute routing
			data.startsWith('party_unmute_') || // 🎯 ADDED: Unmute routing
			data.startsWith('party_kick_') || // 🎯 ADDED: Kick routing
			data.startsWith('party_ban_') ||
			(data.startsWith('group_') && !data.startsWith('group_invite_friends')) ||
			data.startsWith('group_') ||
			data.startsWith('start_') ||
			data.startsWith('accept_inbox_') ||
			data.startsWith('delete_inbox_') ||
			data.startsWith('force_accept_inbox_') ||
			data === 'poll_init' ||
			data === 'poll_set_anon' ||
			data === 'poll_set_public' ||
			data.startsWith('poll_vote_') ||
			data === 'group_skip' ||
			data.startsWith('connect_campaign_') ||
			data.startsWith('jail_target_') ||
			data.startsWith('jail_page_') ||
			data.startsWith('tag_user_') ||
			data.startsWith('bet_') ||
			data.startsWith('manage_club_') ||
			data === 'view_clubs_board' ||
			data.startsWith('club_') ||
			data.startsWith('jail_ping_mods_') // 🎯 ROUTING KEY ADDED: Forwards the call requests to chat.js
		) {
			return handleChatCallbacks(context);
		}

		// --- G. PROFILE & SETTINGS ---
		if (
			data.startsWith('ignore_lang_') ||
			data.startsWith('toggle_trans_') ||
			data === 'toggle_ghost' || // 🎯 ADD THIS: Forwards the toggle action to profile.js
			data.startsWith('blang_') ||
			data.startsWith('lang_') ||
			data.startsWith('int_') ||
			data.startsWith('bnd_') ||
			data.startsWith('moodset_') ||
			data.startsWith('setp_') ||
			data.startsWith('view_') ||
			data.startsWith('edit_') ||
			data.startsWith('setg_') ||
			data === 'toggle_nsfw'
		) {
			return handleProfileCallbacks(context);
		}

		// --- H. GAMES ---
		if (
			data.startsWith('game_') ||
			data.startsWith('ww_') ||
			data.startsWith('poker_') ||
			data.startsWith('masq_') || // <--- Added here
			data.startsWith('game_reset_') ||
			data.startsWith('arcade_') || // 🎯 FIXED: Routes multiplier and other arcade events
			data === 'play_blackjack' ||
			data.startsWith('bj_')
		) {
			return handleGameCallbacks(context);
		}

		// --- I. ADMIN ---
		if (data.startsWith('admin_')) {
			if (chatId === adminId || user.isAdmin) {
				const { handleAdmin } = await import('./admin/main.js');
				return handleAdmin(data, chatId, env, token, user);
			}
			return answerCallback(cb.id, token, '❌ Admin Only', true);
		}

		console.warn(`[CALLBACK-UNHANDLED] No route matched for data: "${data}"`);
	} catch (err) {
		console.error(`[CALLBACK-CRASH] Chat: ${chatId} | Error: ${err.stack || err}`);

		// 🛡️ UN-HANG SAFETY GATE: Instantly answers the callback to stop the loading wheel
		if (cb && cb.id) {
			await answerCallback(cb.id, token, `❌ Error: ${err.message}`, true).catch(() => {});
		}

		const safeError = 'An unexpected error occurred. The Admin has been notified.';
		await sendMessageHTML(chatId, `❌ <b>System Error</b>\n<code>${safeError}</code>`, token).catch(() => {});

		if (adminId && adminId !== '0') {
			await sendMessageHTML(
				adminId,
				`🚨 <b>Logic Crash</b>\nUser: <code>${chatId}</code>\nError: <code>${esc(err.message)}</code>\n<pre>${esc(err.stack || '')}</pre>`,
				token,
			).catch(() => {});
		}
	}
}
