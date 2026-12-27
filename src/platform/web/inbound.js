// src/platform/web/inbound.js
//
// Turns web client frames into the same Telegram-shaped updates the bot
// receives from Telegram, and runs them through the same pipeline
// (handleMessage / handleCallback). Web users therefore get every bot feature:
// commands, input prompts, menus, games, matching, groups, moderation.
//
// Client -> server frames:
//   { type: 'ping' }
//   { type: 'sync', after_rev }                       replay missed messages
//   { type: 'get_state' }
//   { type: 'send', client_id, text?, media?: { kind, url }, reply_to? }
//                                                      bots get { type: 'ack', client_id }; a resend is ignored
//   { type: 'callback', message_id, data }            press a button the bot sent
//   { type: 'action', data }                           native web UI shortcut (allow-listed)
//
// Server -> client events: see platform/web/botapi.js and buildWebState().

import * as store from './store.js';
import { toTelegramMessage } from './store.js';
import { escapeHtml } from './format.js';
import { deliverToWeb } from '../realtime.js';
import { mediaOrigins } from '../storage.js';

const MAX_TEXT = 4096;
const RESEND_WINDOW_MS = 10 * 60 * 1000; // a bot's resent message (same client_id) is ignored this long
const LINK_REGEX = /(https?:\/\/[^\s]+|www\.[^\s]+|\b[a-z0-9]+([\-.][a-z0-9]+)*\.[a-z]{2,5}\b)/i;
const MEDIA_KINDS = new Set(['photo', 'video', 'animation', 'sticker']);
// From people visiting from another server (their server handed us the file, federation/media.js).
const VISITOR_KINDS = new Set(['voice', 'audio', 'document', 'video_note']);

function allowedMediaUrl(env, url) {
	if (typeof url !== 'string' || url.length > 2048) return false;
	let u;
	try {
		u = new URL(url);
	} catch {
		return false;
	}
	if (mediaOrigins(env).includes(u.origin)) return true; // our own uploads (may be http on a LAN/dev box)
	if (u.protocol !== 'https:') return false;
	return u.host === 'i.giphy.com' || /^media\d*\.giphy\.com$/.test(u.host) || isAdultMediaUrl(url);
}

/** Adult GIF hosts (RedGIFs): allowed only while the sender is in an 18+ room. */
function isAdultMediaUrl(url) {
	return typeof url === 'string' && /^https:\/\/media\.redgifs\.com\/[A-Za-z0-9-]+\.mp4$/.test(url);
}

/** Is the room this message goes to 18+? (A bot in several rooms names it; others use theirs.) */
async function inNsfwRoom(env, userId, namedRoom) {
	const { getUser, getRoom } = await import('../../lib/db.js');
	let roomId = null;
	if (namedRoom) {
		const rooms = await import('../bots/rooms.js');
		if ((await rooms.isBot(env, userId)) && (await rooms.isInRoom(env, userId, namedRoom))) roomId = namedRoom;
	} else {
		const user = await getUser(env, userId);
		if (user?.state === 'in_group') roomId = user.groupId;
	}
	if (!roomId) return false;
	const room = await getRoom(env, roomId).catch(() => null);
	return room?.type === 'nsfw';
}

/** Builds a Telegram Message from a validated web 'send' frame. */
function toTelegramUpdateMessage(userId, stored, frame, replyTo) {
	const msg = {
		message_id: stored.message_id,
		date: stored.date,
		chat: { id: String(userId), type: 'private' },
		from: { id: String(userId), is_bot: false },
		_transport: 'web',
	};
	if (frame.media) {
		const ref = frame.media.url;
		const kind = frame.media.kind;
		if (kind === 'photo') msg.photo = [{ file_id: ref }];
		else if (kind === 'video') msg.video = { file_id: ref };
		else if (kind === 'animation') msg.animation = { file_id: ref };
		else if (kind === 'sticker') msg.sticker = { file_id: ref, emoji: frame.media.emoji };
		else msg[kind] = { file_id: ref, file_name: frame.media.name };
		if (frame.text) msg.caption = frame.text;
		msg._webMedia = true;
	} else {
		msg.text = frame.text;
	}
	if (replyTo) msg.reply_to_message = toTelegramMessage(userId, replyTo);
	return msg;
}

async function rejectToUser(env, userId, text) {
	const { callWebBotApi } = await import('./botapi.js');
	await callWebBotApi(env, userId, 'sendMessage', { text, parse_mode: 'HTML' });
}

async function getAccount(env, userId) {
	return env.DB.prepare('SELECT account_status FROM users WHERE id = ?').bind(String(userId)).first();
}

/** 3 identical messages in a row followed by a 4th triggers the anti-spam ban (as before). */
/** Short non-reversible fingerprint, so repeats can be spotted without keeping the text. */
function fingerprint(signature) {
	let h = 5381;
	for (let i = 0; i < signature.length; i++) h = ((h << 5) + h + signature.charCodeAt(i)) | 0;
	return `${signature.length}:${(h >>> 0).toString(36)}`;
}

async function isDuplicateSpam(env, userId, signature) {
	const recent = await store.recentIncoming(env, userId, 3);
	if (recent.length < 3) return false;
	const fp = fingerprint(signature);
	return recent.every((m) => (m.sig || fingerprint((m.media?.url || m.text || '').trim().toLowerCase())) === fp);
}

async function isRelayingChat(env, userId, text, media) {
	if (!media && text.trim().startsWith('/')) return false;
	const row = await env.DB.prepare('SELECT state FROM users WHERE id = ?').bind(String(userId)).first();
	if (row?.state !== 'in_1v1' && row?.state !== 'in_group') return false;
	const keyboard = await store.getReplyKeyboard(env, userId).catch(() => null);
	const labels = (keyboard?.keyboard || []).flat().map((b) => (typeof b === 'string' ? b : b.text));
	return !labels.includes(text);
}

/** A bot answering in a 1-on-1 (platform/bots/private.js): it isn't in the chat, so nothing here is relayed as its own. */
async function handlePrivateBotSend(env, userId, frame, reply) {
	const priv = await import('../bots/private.js');
	const text = typeof frame.text === 'string' ? frame.text.slice(0, MAX_TEXT) : '';
	const media = frame.media && MEDIA_KINDS.has(frame.media.kind) ? { kind: frame.media.kind, url: frame.media.url, emoji: frame.media.emoji } : null;
	if (!text.trim() && !media) return;
	let res;
	if (media && !allowedMediaUrl(env, media.url)) res = { ok: false, error: 'media_not_allowed' };
	else if (media && isAdultMediaUrl(media.url) && !(await priv.isNsfwChat(env, userId, frame.room))) res = { ok: false, error: 'nsfw_off' };
	else res = await priv.sendFromBot(env, userId, frame.room, { text, media, reply_to: frame.reply_to });
	if (!res.ok) reply({ type: 'error', action: 'send', room: frame.room, error: res.error });
}

async function handleSend(env, userId, frame, ctx, reply = () => {}) {
	const { isPrivateChatId } = await import('../bots/private.js');
	if (isPrivateChatId(frame.room) && (await (await import('../bots/index.js')).getBot(env, userId))) return handlePrivateBotSend(env, userId, frame, reply);


	const text = typeof frame.text === 'string' ? frame.text.slice(0, MAX_TEXT) : '';
	let media = frame.media && MEDIA_KINDS.has(frame.media.kind) ? { kind: frame.media.kind, url: frame.media.url } : null;
	if (!media && VISITOR_KINDS.has(frame.media?.kind)) {
		const { keyOfOwnMedia } = await import('../storage.js');
		const { getFederatedAccount } = await import('../federation/host.js');
		if (keyOfOwnMedia(env, frame.media.url) && (await getFederatedAccount(env, userId))) {
			media = { kind: frame.media.kind, url: frame.media.url, name: typeof frame.media.name === 'string' ? frame.media.name.replace(/[<>/\\]/g, '').slice(0, 100) : undefined };
		}
	}
	if (media?.kind === 'sticker' && typeof frame.media.emoji === 'string') media.emoji = frame.media.emoji.slice(0, 8);
	if (!text.trim() && !media) return;

	const account = await getAccount(env, userId);
	if (!account) return;
	const restricted = (account.account_status || 'guest') !== 'registered';

	if (media && !allowedMediaUrl(env, media.url)) {
		return rejectToUser(env, userId, '⚠️ That media link is not allowed.');
	}
	if (media && isAdultMediaUrl(media.url) && !(await inNsfwRoom(env, userId, typeof frame.room === 'string' ? frame.room : null))) {
		return rejectToUser(env, userId, '⚠️ RedGIFs links only work in 18+ rooms.');
	}
	if (restricted && media) {
		return rejectToUser(env, userId, '⚠️ <b>Sending media requires a verified account.</b> Please verify your email first.');
	}
	if (restricted && LINK_REGEX.test(text)) {
		return rejectToUser(env, userId, '⚠️ <b>Link sharing requires a verified account.</b> Please verify your email first.');
	}

	// Repeating chat content to a partner is spam; repeating /start or a menu
	// button is just navigation (and isn't punished on Telegram either).
	const signature = (media?.url || text).trim().toLowerCase();
	if ((await isRelayingChat(env, userId, text, media)) && (await isDuplicateSpam(env, userId, signature))) {
		const { executeBan } = await import('../../core/user.js');
		await executeBan(env, userId, 'Automated Anti-Spam Trigger', 'System', env.BOT_TOKEN);
		await deliverToWeb(env, userId, [{ type: 'session_terminated', reason: 'banned_for_spam' }]);
		return;
	}

	const replyTo = frame.reply_to ? await store.getMessageRef(env, userId, frame.reply_to) : null;

	const payload = { html: escapeHtml(text), text, client_id: typeof frame.client_id === 'string' ? frame.client_id.slice(0, 64) : undefined };
	if (media) payload.media = media;
	if (replyTo) payload.reply_to_message_id = replyTo.message_id;
	const stored = await store.insertMessage(env, userId, 'in', payload);
	await deliverToWeb(env, userId, [{ type: 'message', message: stored }]);

	const msg = toTelegramUpdateMessage(userId, stored, { ...frame, text, media }, replyTo);
	// A bot in several rooms says which one this is for.
	// (People are in one room: for them `room` changes nothing.)
	if (typeof frame.room === 'string' && frame.room) {
		const rooms = await import('../bots/rooms.js');
		if (await rooms.isBot(env, userId)) {
			if (!(await rooms.isInRoom(env, userId, frame.room))) return rejectToUser(env, userId, '⚠️ Not in that room.');
			msg._room = frame.room;
		}
	} else if (frame.reply_to) {
		// A bot answering a message without saying where (older libraries, single-room bots):
		// the answer goes to the room that message came from, e.g. a Telegram group's room.
		const rooms = await import('../bots/rooms.js');
		if (await rooms.isBot(env, userId)) {
			const row = await env.DB.prepare('SELECT room_id FROM message_maps WHERE user_id = ? AND msg_id = ? LIMIT 1').bind(userId, Number(frame.reply_to)).first().catch(() => null);
			if (row?.room_id && (await rooms.isInRoom(env, userId, row.room_id))) msg._room = row.room_id;
		}
	}
	const { handleMessage } = await import('../../handlers/message.js');
	await handleMessage(msg, env, ctx);
	// Signed in on Telegram too: show them what they said on the web there.
	await echoToTelegram(env, userId, text, stored.message_id).catch(() => {});

	// The user's own message has been handled and echoed to their app; don't keep it
	// (only a fingerprint for the anti-spam check).
	await store.forgetContent(env, userId, stored.message_id, { sig: fingerprint(signature) });
}

async function handleCallbackFrame(env, userId, frame, ctx) {
	const data = typeof frame.data === 'string' ? frame.data : '';
	const stored = await store.getMessage(env, userId, frame.message_id);
	if (!data || !stored || stored.direction !== 'out') return;

	// Only buttons the bot actually sent can be pressed, like on Telegram.
	const buttons = (stored.reply_markup?.inline_keyboard || []).flat();
	if (!buttons.some((b) => b.callback_data === data)) return;

	const cb = {
		id: `web:${userId}:${crypto.randomUUID().slice(0, 8)}`,
		from: { id: String(userId), is_bot: false },
		data,
		message: toTelegramMessage(userId, stored),
		_transport: 'web',
		_fromHost: stored.meta?.fed, // sent by a server they were visiting (federation/home.js)
	};
	const { handleCallback } = await import('../../handlers/callback.js');
	await handleCallback(cb, env, ctx);
}

// Callbacks the web shell may trigger from its own controls (sidebar, arcade drawer,
// profile inspector) without a bot message. Everything else must come from a button.
const SHELL_ACTIONS = [
	/^(start_1v1|start_group|search_global|search_filtered|do_stop|do_next|force_stop|confirm_stop_yes|confirm_skip_yes|back_chat)$/,
	/^(view_profile|view_friends|view_referral|view_inbox|view_shop|view_leaderboard|view_help|hub_view_sfw|hub_view_nsfw|hub_view_parties|hub_view_communities|hub_view_all|group_who|group_arcade|game_spin|play_blackjack)$/,
	/^join_lobby_[\w-]+$/,
	/^(ev|tz)_[\w-]+$/, // What's on (the web app also has its own Events page)
	/^(view_clubs_board|club_create_init|(club_join_select|club_trial|club_buy|manage_club|club_withdraw|club_set_price_menu|club_prompt_price|club_employees|club_deposit|club_dissolve_confirm|club_dissolve_do|club_edit_name|club_edit_intro|club_edit_rules)_[\w-]+)$/, // clubs
	/^cbot_menu$/, // bots in 1-on-1s
	/^fed_(menu|leave)$/,
	/^fed_visit_[\w.:-]+$/, // visit another server (the web app's Network page)
	/^confirm_join_room_[\w-]+$/,
	/^connect_campaign_[\w-]+$/,
	/^throw_dice_[a-z]+$/,
	/^arcade_mult_\d+$/,
	/^(ww_init_sfw|ww_init_nsfw|poker_init|masq_init|bet_init)_[\w-]+$/,
	/^poll_init$/,
	/^(poke|block|friend_add|friend_rm|secretdm|party_kick|party_ban|party_unmute|manage_party|tip_menu|init_gift)_[\w-]+$/,
	/^(view_shop|shopx_sec_[a-z]+)$/,
	/^(view_clubs_board|host_party_sfw|host_party_nsfw|view_my_parties)$/,
];

async function handleActionFrame(env, userId, frame, ctx) {
	const data = typeof frame.data === 'string' ? frame.data : '';
	// Bots can be in several rooms: join / leave one without leaving the others.
	const botRoom = /^bot_(join|leave)_([\w-]+)$/.exec(data);
	if (botRoom) {
		const rooms = await import('../bots/rooms.js');
		const res = botRoom[1] === 'join' ? await rooms.botJoin(env, userId, botRoom[2]) : await rooms.botLeave(env, userId, botRoom[2]);
		if (!res.ok) await deliverToWeb(env, userId, [{ type: 'error', action: data, error: res.error }]);
		await deliverToWeb(env, userId, [await buildWebState(env, userId)]);
		return;
	}
	if (!SHELL_ACTIONS.some((re) => re.test(data))) return;
	const { dispatchCallback } = await import('../../handlers/api/dispatch.js');
	await dispatchCallback(env, userId, data, ctx);
}

/** Current chat state for the web shell (header, sidebar, reply keyboard). */
export async function buildWebState(env, userId) {
	const { getUser } = await import('../../lib/db.js');
	const user = await getUser(env, userId);
	if (!user) return { type: 'state', state: 'gone' };

	// Visiting another instance: (re)open the link; the host's own state event follows.
	const { getVisit, openLink, forward } = await import('../federation/home.js');
	const visit = await getVisit(env, userId).catch(() => null);
	if (visit) {
		await openLink(env, visit);
		await forward(env, visit, { type: 'get_state' });
	}

	const nameOf = (u) => {
		const n = u?.profile?.nickname;
		return n && n !== 'identity_anon' && n !== 'Anon' ? n : u?.tempName || 'Anon';
	};

	let partner = null;
	if (user.state === 'in_1v1' && user.partnerId) {
		const p = await getUser(env, user.partnerId);
		if (p) {
			partner = {
				name: nameOf(p),
				age: p.profile?.age || '?',
				gender: p.profile?.gender || 'a',
				country: p.profile?.country || null,
			};
		}
	}

	let room = null;
	if (user.state === 'in_group' && user.groupId) {
		const { getRoom } = await import('../../lib/db.js');
		const meta = await getRoom(env, user.groupId).catch(() => null);
		room = { id: user.groupId, topic: meta?.topic || null, type: meta?.type || 'sfw', is_lobby: !!meta?.isLobby, is_party: !!meta?.isParty };
		// What to call it: a lobby's (translated) name, a custom room's own name, a party's topic.
		const { PERMANENT_LOBBIES } = await import('../../config/lobbies.js');
		const { t } = await import('../../config/locales.js');
		const lang = user.profile?.botLang || 'en';
		const lobby = PERMANENT_LOBBIES.find((l) => l.id === user.groupId);
		const topic = meta?.topic && !String(meta.topic).startsWith('ib_') ? (String(meta.topic).startsWith('lobby_name_') ? t(lang, meta.topic) : meta.topic) : null;
		room.name = lobby ? (lobby.custom ? lobby.name_key : t(lang, lobby.name_key)) : topic || (meta?.isParty ? t(lang, 'label_room_party') : t(lang, 'label_room_group'));
	}

	// Bots can be in several rooms.
	const { isBot, botRooms } = await import('../bots/rooms.js');
	let rooms;
	if (await isBot(env, user.id)) {
		const { getRoom } = await import('../../lib/db.js');
		rooms = [];
		for (const id of await botRooms(env, user.id)) {
			const meta = await getRoom(env, id).catch(() => null);
			rooms.push({ id, type: meta?.type || 'sfw', is_party: !!meta?.isParty });
		}
	}

	return {
		type: 'state',
		user_id: user.id,
		...(rooms ? { rooms } : {}),
		state: user.state,
		partner,
		room,
		account_status: user.account_status || 'guest',
		nickname: nameOf(user),
		federation: visit ? { host: visit.host_name, host_url: visit.host_url, home: (await import('../federation/keys.js')).serverName(env) } : null,
		coins: user.wallet?.coins || 0,
		lang: user.profile?.botLang || 'en',
		setup_completed: !!user.profile?.setupCompleted,
		reply_keyboard: await store.getReplyKeyboard(env, user.id),
		bot_username: env.BOT_USERNAME || null,
	};
}

/**
 * Handles one frame from a web client.
 * @param reply (event) => void   sends directly to the socket the frame came from
 */
export async function handleWebFrame(env, userId, frame, ctx, reply) {
	// The hub may run in its own Durable Object (Cloudflare): load the instance settings here too.
	await (await import('../../config/instance.js')).ensureInstanceSettings(env);
	if (!frame || typeof frame !== 'object') return;
	// A bot's program is running (its heartbeat; see platform/bots, sweepSilentBots).
	await (await import('../bots/index.js')).noteBotAlive(env, userId).catch(() => {});
	switch (frame.type) {
		case 'ping':
			return reply({ type: 'pong' });
		case 'sync': {
			const { messages, rev } = await store.listSince(env, userId, Number(frame.after_rev) || 0);
			reply({ type: 'sync', messages, rev, full: !Number(frame.after_rev) });
			return reply(await buildWebState(env, userId));
		}
		case 'get_state': {
			const { getVisit, forward } = await import('../federation/home.js');
			const visit = await getVisit(env, userId);
			if (visit) await forward(env, visit, { type: 'get_state' });
			return reply(await buildWebState(env, userId));
		}
		case 'send': {
			// Bots resend what wasn't confirmed after a reconnect: each client_id is handled once,
			// and confirmed with { type: 'ack', client_id } (sent, or refused with a notice).
			const cid = typeof frame.client_id === 'string' ? frame.client_id.slice(0, 64) : '';
			const fromBot = !!cid && !!(await (await import('../bots/index.js')).getBot(env, userId));
			if (!fromBot) return handleSend(env, userId, frame, ctx, reply);
			const key = `sent:${userId}:${cid}`;
			const first = await env.DB.prepare('INSERT OR IGNORE INTO cooldowns (key, expires_at) VALUES (?, ?)').bind(key, Date.now() + RESEND_WINDOW_MS).run();
			if (first?.meta?.changes === 0) return reply({ type: 'ack', client_id: cid, duplicate: true });
			try {
				await handleSend(env, userId, frame, ctx, reply);
			} catch (e) {
				await env.DB.prepare('DELETE FROM cooldowns WHERE key = ?').bind(key).run().catch(() => {}); // let a retry try again
				throw e;
			}
			return reply({ type: 'ack', client_id: cid });
		}
		// Bots and coins (core/wallet.js): only bot accounts, only coins that exist.
		case 'wallet':
		case 'charge':
		case 'pay': {
			const wallet = await import('../../core/wallet.js');
			if (!(await wallet.isBotAccount(env, userId))) return reply({ type: 'error', action: frame.type, error: 'bots_only', ref: frame.ref });
			const args = { messageId: frame.message_id, amount: frame.amount, reason: frame.reason };
			const res =
				frame.type === 'wallet'
					? { ok: true, coins: await wallet.balanceOf(env, userId) }
					: frame.type === 'charge'
					? await wallet.botCharge(env, userId, args)
					: await wallet.botPay(env, userId, args);
			if (!res.ok) return reply({ type: 'error', action: frame.type, error: res.error, message: res.message, ref: frame.ref });
			return reply({ type: frame.type === 'wallet' ? 'wallet' : `${frame.type}_ok`, ...res, ok: undefined, ref: frame.ref });
		}
		// A bot says which commands and words it wants from 1-on-1s (platform/bots/private.js).
		case 'private_triggers': {
			const res = await (await import('../bots/private.js')).setTriggers(env, userId, frame);
			if (!res.ok) return reply({ type: 'error', action: frame.type, error: res.error });
			return reply({ type: 'private_triggers_ok', commands: res.commands, words: res.words });
		}
		case 'callback':
			return handleCallbackFrame(env, userId, frame, ctx);
		case 'action':
			return handleActionFrame(env, userId, frame, ctx);
		default:
			return;
	}
}

/** Pushes a fresh state event to a web user (no-op for Telegram users). */
export async function pushWebState(env, userId) {
	const { resolveRecipient } = await import('../recipients.js');
	const r = await resolveRecipient(env, userId);
	if (r?.kind !== 'web') return;
	const { getVisit } = await import('../federation/home.js');
	if (await getVisit(env, r.userId)) return; // the host sends the state while visiting
	await deliverToWeb(env, r.userId, [await buildWebState(env, r.userId)]);
}

/** Shows a message the user sent from Telegram in their web chat, when they are signed in there too. */
export async function echoToWeb(env, userId, text) {
	const { resolveRecipient } = await import('../recipients.js');
	const r = await resolveRecipient(env, userId);
	const onWeb = r?.kind === 'telegram' && r.mirror?.kind === 'web';
	if (!onWeb || !text) return;
	const stored = await store.insertMessage(env, userId, 'in', { html: escapeHtml(String(text).slice(0, MAX_TEXT)), text: String(text).slice(0, MAX_TEXT), meta: { kind: 'echo', from: 'telegram' } });
	const delivered = await deliverToWeb(env, userId, [{ type: 'message', message: stored }]);
	if (delivered > 0) await store.forgetContent(env, userId, stored.message_id);
}

/** Shows a message the user sent from the web in their Telegram chat, quietly, when they have Telegram too. */
async function echoToTelegram(env, userId, text, webMessageId) {
	if (!text || text.trim().startsWith('/')) return;
	const row = await env.DB.prepare('SELECT state FROM users WHERE id = ?').bind(String(userId)).first();
	if (row?.state !== 'in_1v1' && row?.state !== 'in_group') return;
	const { resolveRecipient } = await import('../recipients.js');
	const r = await resolveRecipient(env, userId);
	if (r?.kind !== 'web' || r.mirror?.kind !== 'telegram') return;
	const keyboard = await store.getReplyKeyboard(env, userId).catch(() => null);
	const labels = (keyboard?.keyboard || []).flat().map((b) => (typeof b === 'string' ? b : b.text));
	if (labels.includes(text)) return; // a keyboard button, not something they said
	const { tg } = await import('../../lib/telegram.js');
	const res = await tg(
		'sendMessage',
		{ chat_id: userId, text: `🗣 <i>You:</i> ${escapeHtml(text.slice(0, MAX_TEXT))}`, parse_mode: 'HTML', disable_notification: true, _only: 'telegram' },
		env.BOT_TOKEN,
	);
	const tgId = res?.result?.message_id;
	if (tgId && webMessageId) {
		await env.DB.prepare('INSERT INTO mirror_map (user_id, a_kind, a_id, b_kind, b_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
			.bind(String(userId), 'web', webMessageId, 'telegram', tgId, Date.now())
			.run()
			.catch(() => {});
	}
}
