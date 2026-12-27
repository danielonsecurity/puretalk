// src/core/friends.js
//
// Friends you can actually reach, on Telegram and the web:
//
// - Presence: who's online and where (in a room, in a 1-on-1, around), or when
//   they were last seen. Ghost mode and "hide my status" show you as ⚪ with no
//   time. "Join" is offered only for rooms you could enter anyway.
// - One-tap chat: a live "Ana wants to chat · Accept / Not now" that expires
//   after 2 minutes (one per friend per hour). Accepting starts a 1-on-1; both
//   go back to their rooms afterwards (greeters.js). Unanswered or offline: an
//   invite is left in their inbox, like before.
// - Close friends are friends you had a 1-on-1 with in the last 30 days
//   (friend_contacts, only kept between friends). They're the only ones you
//   hear about without asking:
//     · a party they host: once per party, at most 2 a day;
//     · a daily nudge when you haven't been on for 12 h and close friends are
//       online right now: at most once a day, silent, never while you're on.
//   Friend alerts can be turned off (chat requests still come through).

import { t } from '../config/locales.js';
import { esc } from '../lib/utils.js';
import { getUser, saveUser, resolveIdentity } from '../lib/db.js';
import { sendMessageHTML, tg } from '../lib/telegram.js';
import { maybeStandIn } from '../platform/federation/match.js';

// Friends on other servers (their stand-ins) are asked about there.
const remote = () => import('../platform/federation/friends.js');

export const ONLINE_MS = 10 * 60 * 1000;
export const CHAT_REQUEST_TTL_MS = 2 * 60 * 1000;
export const CHAT_REQUEST_COOLDOWN_MS = 60 * 60 * 1000;
export const CLOSE_FRIEND_MS = 30 * 24 * 60 * 60 * 1000;
export const NUDGE_AWAY_MS = 12 * 60 * 60 * 1000;
export const NUDGE_EVERY_MS = 24 * 60 * 60 * 1000;
export const PARTY_NOTICES_PER_DAY = 2;
const DAY_MS = 24 * 60 * 60 * 1000;

const langOf = (u) => u?.profile?.botLang || 'en';
function nameOf(u, lang) {
	const nick = u?.profile?.nickname;
	return nick && nick !== 'identity_anon' && nick !== 'Anon' ? nick : u?.tempName || t(lang, 'identity_anon');
}
const isGhost = (u) => !!(u?.ghostEnabled && (u.wallet?.isPremium || (u.ghostUntil || 0) > Date.now()));
const adultOf = (u) => {
	const n = parseInt(u?.profile?.age, 10);
	return isNaN(n) ? null : n >= 18;
};

async function onCooldown(env, key, now) {
	return !!(await env.DB.prepare('SELECT 1 FROM cooldowns WHERE key = ? AND expires_at > ?').bind(key, now).first());
}
async function setCooldown(env, key, until) {
	await env.DB.prepare('INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES (?, ?)').bind(key, until).run();
}

/** A user's friends as account ids, de-duplicated (older rows may hold a Telegram id). */
export async function friendIds(env, user) {
	const out = new Set();
	for (const f of user?.friends || []) {
		const id = (await resolveIdentity(env, f).catch(() => null)) || String(f);
		if (id !== user.id) out.add(id);
	}
	return [...out];
}

export async function areFriends(env, a, b) {
	const ids = await friendIds(env, a);
	return ids.includes(b.id) && (await friendIds(env, b)).includes(a.id);
}

/** Can `viewer` walk into `roomId` right now (the same rules as joining it)? */
async function canJoin(env, viewer, roomId) {
	if (!roomId || /jail/.test(roomId) || roomId.startsWith('club_')) return false;
	const { PERMANENT_LOBBIES } = await import('../config/lobbies.js');
	const lobby = PERMANENT_LOBBIES.find((l) => l.id === roomId);
	if (lobby) {
		if (lobby.staffOnly && !(viewer.isAdmin || viewer.isMod)) return false;
		if (lobby.canAccess && !lobby.canAccess(viewer)) return false;
		return lobby.type !== 'nsfw' || (!!viewer.profile?.nsfwEnabled && adultOf(viewer) === true);
	}
	if (!roomId.startsWith('party_')) return false;
	const { getRoom } = await import('../lib/db.js');
	const meta = await getRoom(env, roomId).catch(() => null);
	if (!meta || meta.status === 'scheduled' || meta.isPrivate) return false;
	if ((meta.blacklisted || []).includes(viewer.id)) return false;
	return meta.type !== 'nsfw' || (!!viewer.profile?.nsfwEnabled && adultOf(viewer) === true);
}

/**
 * Where a friend is, as `viewer` may see it.
 * status: 'room' | 'chat' | 'searching' | 'around' (all online) | 'offline' | 'hidden'
 */
export async function presenceOf(env, viewer, friend, lang = langOf(viewer), now = Date.now()) {
	const name = nameOf(friend, lang);
	const base = { id: friend.id, botId: friend.botId, name, isBot: false };
	if (maybeStandIn(friend.id)) {
		const known = (await remote()).knownStatus(viewer.id, friend.id);
		if (known?.status === 'hidden') return { ...base, status: 'hidden', online: false };
		if (known?.status === 'online') return { ...base, status: 'around', online: true };
		if (known?.status === 'busy') return { ...base, status: 'chat', online: true };
		return { ...base, status: 'offline', online: false, lastSeen: known?.lastSeen || null };
	}
	if (friend.hidePresence || isGhost(friend) || friend.state === 'deactivated') return { ...base, status: 'hidden', online: false };
	const last = friend.lastActionTs || 0;
	const online = now - last < ONLINE_MS;
	if (!online) return { ...base, status: 'offline', online: false, lastSeen: last || null };
	if (friend.state === 'in_1v1') return { ...base, status: 'chat', online: true };
	if (friend.state === 'searching') return { ...base, status: 'searching', online: true };
	if (friend.state === 'in_group' && friend.groupId) {
		const { roomName } = await import('./shoutouts.js');
		const room = (await roomName(env, friend.groupId, lang)) || t(lang, 'label_room_group');
		return { ...base, status: 'room', online: true, roomId: friend.groupId, room, canJoin: viewer.groupId !== friend.groupId && (await canJoin(env, viewer, friend.groupId)) };
	}
	return { ...base, status: 'around', online: true };
}

const ORDER = { room: 0, around: 1, searching: 2, chat: 3, offline: 4, hidden: 5 };

/** The friends list: online first (rooms, then around, then busy), then by last seen. */
export async function listFriends(env, viewer, lang = langOf(viewer), now = Date.now()) {
	await (await remote()).refreshStatuses(env, viewer).catch((e) => console.error('[FED-FRIENDS]', e?.message || e));
	const out = [];
	const close = new Set(await closeFriendIds(env, viewer.id, now));
	for (const id of await friendIds(env, viewer)) {
		const f = await getUser(env, id);
		if (!f) continue;
		out.push({ ...(await presenceOf(env, viewer, f, lang, now)), close: close.has(id) });
	}
	return out.sort((a, b) => ORDER[a.status] - ORDER[b.status] || (b.lastSeen || 0) - (a.lastSeen || 0) || a.name.localeCompare(b.name));
}

export async function onlineFriendCount(env, viewer, now = Date.now()) {
	const all = await friendIds(env, viewer);
	const ids = all.filter((id) => !maybeStandIn(id));
	let elsewhere = 0; // as last heard: the main menu doesn't wait for other servers
	if (ids.length < all.length) {
		const { knownStatus } = await remote();
		elsewhere = all.filter((id) => maybeStandIn(id) && ['online', 'busy'].includes(knownStatus(viewer.id, id)?.status)).length;
	}
	if (!ids.length) return elsewhere;
	const marks = ids.map(() => '?').join(',');
	const row = await env.DB.prepare(
		`SELECT COUNT(*) n FROM users WHERE id IN (${marks}) AND last_action_ts > ? AND hide_presence = 0
		   AND NOT (ghost_enabled = 1 AND (is_premium = 1 OR ghost_until > ?)) AND state != 'deactivated'`,
	)
		.bind(...ids, now - ONLINE_MS, now)
		.first();
	return (row?.n || 0) + elsewhere;
}

/** "2 h ago", "yesterday", "5 days ago" */
export function lastSeenLabel(ts, lang, now = Date.now()) {
	if (!ts) return t(lang, 'friend_seen_long_ago');
	const mins = Math.floor((now - ts) / 60000);
	if (mins < 60) return t(lang, 'time_mins_ago', { mins: Math.max(1, mins) });
	const hours = Math.floor(mins / 60);
	if (hours < 24) return t(lang, 'time_hours_ago', { hours });
	const days = Math.floor(hours / 24);
	return days === 1 ? t(lang, 'friend_seen_yesterday') : t(lang, 'friend_seen_days', { days });
}

export function presenceLine(p, lang) {
	switch (p.status) {
		case 'room':
			return t(lang, 'friend_in_room', { room: esc(p.room) });
		case 'chat':
			return t(lang, 'friend_in_chat');
		case 'searching':
			return t(lang, 'friend_searching');
		case 'around':
			return t(lang, 'friend_around');
		case 'offline':
			return lastSeenLabel(p.lastSeen, lang);
		default:
			return '';
	}
}

// ============================================================
// Close friends (talked in the last 30 days)
// ============================================================

/** Two friends just started a 1-on-1. Ignored for people who aren't friends. */
export async function noteFriendChat(env, a, b, now = Date.now()) {
	if (!a?.id || !b?.id || !(await areFriends(env, a, b))) return;
	await env.DB.batch([
		env.DB.prepare('INSERT OR REPLACE INTO friend_contacts (user_id, friend_id, last_chat_at) VALUES (?, ?, ?)').bind(a.id, b.id, now),
		env.DB.prepare('INSERT OR REPLACE INTO friend_contacts (user_id, friend_id, last_chat_at) VALUES (?, ?, ?)').bind(b.id, a.id, now),
	]);
}

export async function closeFriendIds(env, userId, now = Date.now()) {
	const { results } = await env.DB.prepare('SELECT friend_id FROM friend_contacts WHERE user_id = ? AND last_chat_at > ?')
		.bind(String(userId), now - CLOSE_FRIEND_MS)
		.all();
	return (results || []).map((r) => r.friend_id);
}

/** Ends a friendship both ways (and forgets when they last talked). */
export async function removeFriend(env, user, otherRef, { tellServer = true } = {}) {
	const otherId = (await resolveIdentity(env, otherRef).catch(() => null)) || String(otherRef);
	const other = await getUser(env, otherId);
	const elsewhere = tellServer && maybeStandIn(otherId) && (await friendIds(env, user)).includes(otherId);
	const drop = async (u, gone) => {
		const goneIds = new Set([String(gone.id), gone.telegramId ? String(gone.telegramId) : null].filter(Boolean));
		const before = (u.friends || []).length;
		const kept = [];
		for (const f of u.friends || []) {
			const id = (await resolveIdentity(env, f).catch(() => null)) || String(f);
			if (!goneIds.has(String(f)) && id !== gone.id) kept.push(f);
		}
		u.friends = kept;
		if (kept.length !== before) await saveUser(env, u.id, u);
	};
	await drop(user, other || { id: otherId });
	if (other) await drop(other, user);
	await env.DB.prepare('DELETE FROM friend_contacts WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)')
		.bind(user.id, otherId, otherId, user.id)
		.run();
	if (elsewhere) {
		const telling = remote().then((r) => r.friendRemoved(env, user.id, otherId)).catch((e) => console.error('[FED-FRIENDS]', e?.message || e));
		if (globalThis.ctx?.waitUntil) globalThis.ctx.waitUntil(telling);
		else await telling;
	}
}

/** Accepting a friend request: account ids on both sides. */
export async function addFriendship(env, a, b, now = Date.now()) {
	for (const [u, other] of [
		[a, b],
		[b, a],
	]) {
		const ids = await friendIds(env, u);
		if (!ids.includes(other.id)) {
			u.friends = [...(u.friends || []), other.id];
			await saveUser(env, u.id, u);
		}
	}
	// You usually add someone right after a 1-on-1: that counts as talking.
	await env.DB.batch([
		env.DB.prepare('INSERT OR REPLACE INTO friend_contacts (user_id, friend_id, last_chat_at) VALUES (?, ?, ?)').bind(a.id, b.id, now),
		env.DB.prepare('INSERT OR REPLACE INTO friend_contacts (user_id, friend_id, last_chat_at) VALUES (?, ?, ?)').bind(b.id, a.id, now),
	]);
}

// ============================================================
// One-tap chat
// ============================================================

const fail = (error, message) => ({ ok: false, error, message });

/**
 * Asks a friend for a 1-on-1. Online: a live request (2 minutes). Offline: an
 * invite in their inbox.
 * @returns {{ok: true, live: boolean} | {ok: false, error, message}}
 */
export async function requestChat(env, from, toRef, token = env.BOT_TOKEN, now = Date.now()) {
	const lang = langOf(from);
	const toId = (await resolveIdentity(env, toRef).catch(() => null)) || String(toRef);
	const to = await getUser(env, toId);
	if (!to || to.id === from.id) return fail('not_found', t(lang, 'err_user_not_found'));
	if (!(await areFriends(env, from, to))) return fail('not_friends', t(lang, 'err_not_friends'));
	const { hasBlockConflict, isUserJailed } = await import('../lib/db.js');
	if (await hasBlockConflict(env, from.id, to.id)) return fail('blocked', t(lang, 'err_shout_blocked'));
	if (from.state === 'in_1v1') return fail('busy_self', t(lang, 'err_greet_busy'));
	const toName = nameOf(to, lang);
	const key = `fchat:${from.id}:${to.id}`;
	if (await onCooldown(env, key, now)) return fail('cooldown', t(lang, 'err_friend_chat_cooldown', { name: toName }));
	if (maybeStandIn(to.id)) return requestChatElsewhere(env, from, to, key, token, now);

	const p = await presenceOf(env, from, to, lang, now);
	const reachable = p.online && to.state !== 'in_1v1' && !(await isUserJailed(env, to.id).catch(() => false));
	await setCooldown(env, key, now + CHAT_REQUEST_COOLDOWN_MS);

	if (!reachable) {
		await leaveInvite(env, from, to);
		const why = p.status === 'chat' ? 'msg_friend_chat_busy_left_invite' : 'msg_friend_chat_offline_left_invite';
		return { ok: true, live: false, message: t(lang, why, { name: esc(toName) }) };
	}

	const id = `fc${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	const sent = await askCard(env, from, to, id, token);
	const waiting = await sendMessageHTML(from.id, t(lang, 'msg_friend_chat_waiting', { name: esc(toName) }), token).catch(() => null);
	await saveChatRequest(env, id, from, to, now, sent, waiting);
	return { ok: true, live: true, id };
}

const saveChatRequest = (env, id, from, to, now, sent, waiting) =>
	env.DB.prepare('INSERT INTO friend_chat_requests (id, from_id, to_id, created_at, to_message_id, from_message_id) VALUES (?, ?, ?, ?, ?, ?)')
		.bind(id, from.id, to.id, now, sent?.result?.message_id || null, waiting?.result?.message_id || null)
		.run();

/** "X wants to chat" with Accept / Not now. */
function askCard(env, from, to, id, token) {
	const toLang = langOf(to);
	return sendMessageHTML(to.id, t(toLang, 'msg_friend_chat_request', { name: esc(nameOf(from, toLang)) }), token, {
		reply_markup: {
			inline_keyboard: [
				[
					{ text: t(toLang, 'btn_accept'), callback_data: `fchat_ok_${id}` },
					{ text: t(toLang, 'btn_friend_chat_not_now'), callback_data: `fchat_no_${id}` },
				],
			],
		},
	}).catch(() => null);
}

/** The friend is on another server: that server asks them, or leaves them an invite. */
async function requestChatElsewhere(env, from, to, key, token, now) {
	const lang = langOf(from);
	const name = esc(nameOf(to, lang));
	const id = crypto.randomUUID();
	await saveChatRequest(env, id, from, to, now); // first: the answer can be quick
	const asked = await (await remote()).askToChat(env, from, to.id, id);
	if (asked === 'live') {
		await setCooldown(env, key, now + CHAT_REQUEST_COOLDOWN_MS);
		const waiting = await sendMessageHTML(from.id, t(lang, 'msg_friend_chat_waiting', { name }), token).catch(() => null);
		await env.DB.prepare('UPDATE friend_chat_requests SET from_message_id = ? WHERE id = ?').bind(waiting?.result?.message_id || null, id).run();
		return { ok: true, live: true, id };
	}
	await env.DB.prepare('DELETE FROM friend_chat_requests WHERE id = ?').bind(id).run();
	if (asked === 'invited') {
		await setCooldown(env, key, now + CHAT_REQUEST_COOLDOWN_MS);
		return { ok: true, live: false, message: t(lang, 'msg_friend_chat_offline_left_invite', { name }) };
	}
	if (asked === 'not_friends') {
		await removeFriend(env, from, to.id, { tellServer: false });
		return fail('not_friends', t(lang, 'err_not_friends'));
	}
	return fail('unreachable', asked.error);
}

/** A friend on another server (`from`, a stand-in) wants to chat. @returns {Promise<boolean>} asked live? */
export async function receiveChatRequest(env, from, to, id, token = env.BOT_TOKEN, now = Date.now()) {
	const key = `fchat:${from.id}:${to.id}`;
	if (await onCooldown(env, key, now)) return false; // their server should have said so
	await setCooldown(env, key, now + CHAT_REQUEST_COOLDOWN_MS - 60 * 1000);
	const { isUserJailed } = await import('../lib/db.js');
	const p = await presenceOf(env, from, to, langOf(to), now);
	if (!p.online || to.state === 'in_1v1' || (await isUserJailed(env, to.id).catch(() => false))) {
		await leaveInvite(env, from, to);
		return false;
	}
	await saveChatRequest(env, id, from, to, now);
	const sent = await askCard(env, from, to, id, token);
	await env.DB.prepare('UPDATE friend_chat_requests SET to_message_id = ? WHERE id = ?').bind(sent?.result?.message_id || null, id).run();
	return true;
}

async function leaveInvite(env, from, to) {
	const { addInboxMessage, deleteInboxMessage } = await import('../lib/db.js');
	const toLang = langOf(to);
	await deleteInboxMessage(env, to.id, from.id, 'chat_invite', null).catch(() => {});
	await addInboxMessage(env, to.id, from.id, `${t(toLang, 'inbox_prefix_invite')} ${t(toLang, 'msg_direct_invite_received', { name: nameOf(from, toLang) })}`, 'chat_invite');
}

async function edit(env, userId, messageId, text, token) {
	if (!messageId) return;
	await tg('editMessageText', { chat_id: userId, message_id: messageId, text, parse_mode: 'HTML' }, token).catch(() => {});
}

/** The friend tapped Accept. Returns the requester to connect with, or a reason. */
export async function takeChatRequest(env, accepter, requestId, now = Date.now()) {
	const lang = langOf(accepter);
	const r = await env.DB.prepare('SELECT * FROM friend_chat_requests WHERE id = ?').bind(requestId).first();
	if (!r || r.to_id !== accepter.id) return fail('gone', t(lang, 'err_friend_chat_gone'));
	if (r.status !== 'open' || now - r.created_at > CHAT_REQUEST_TTL_MS) return fail('gone', t(lang, 'err_friend_chat_gone'));
	if (accepter.state === 'in_1v1') return fail('busy_self', t(lang, 'err_greet_busy'));
	const from = await getUser(env, r.from_id);
	if (!from || from.state === 'in_1v1') return fail('busy', t(lang, 'err_friend_chat_they_busy'));
	const won = await env.DB.prepare("UPDATE friend_chat_requests SET status = 'accepted' WHERE id = ? AND status = 'open'").bind(requestId).run();
	if (!won?.meta?.changes) return fail('gone', t(lang, 'err_friend_chat_gone'));
	return { ok: true, from, request: r };
}

export async function afterChatAccepted(env, accepter, request, token = env.BOT_TOKEN) {
	await edit(env, request.to_id, request.to_message_id, t(langOf(accepter), 'msg_friend_chat_accepted_card'), token);
}

export async function declineChatRequest(env, decliner, requestId, token = env.BOT_TOKEN) {
	const lang = langOf(decliner);
	const r = await env.DB.prepare('SELECT * FROM friend_chat_requests WHERE id = ?').bind(requestId).first();
	if (!r || r.to_id !== decliner.id || r.status !== 'open') return fail('gone', t(lang, 'err_friend_chat_gone'));
	await env.DB.prepare("UPDATE friend_chat_requests SET status = 'declined' WHERE id = ?").bind(requestId).run();
	await edit(env, r.to_id, r.to_message_id, t(lang, 'msg_friend_chat_declined_card'), token);
	if (maybeStandIn(r.from_id)) await (await remote()).declineChat(env, decliner.id, r.from_id, r.id);
	const from = await getUser(env, r.from_id);
	if (from) {
		const fl = langOf(from);
		await edit(env, from.id, r.from_message_id, t(fl, 'msg_friend_chat_declined', { name: esc(nameOf(decliner, fl)) }), token);
		await sendMessageHTML(from.id, t(fl, 'msg_friend_chat_declined', { name: esc(nameOf(decliner, fl)) }), token).catch(() => {});
	}
	return { ok: true };
}

/** Requests nobody answered within 2 minutes: tell the requester, leave an invite. */
async function expireChatRequests(env, token, now) {
	const { results } = await env.DB.prepare("SELECT * FROM friend_chat_requests WHERE status = 'open' AND created_at <= ? LIMIT 50")
		.bind(now - CHAT_REQUEST_TTL_MS)
		.all();
	for (const r of results || []) {
		const done = await env.DB.prepare("UPDATE friend_chat_requests SET status = 'expired' WHERE id = ? AND status = 'open'").bind(r.id).run();
		if (!done?.meta?.changes) continue;
		const [from, to] = [await getUser(env, r.from_id), await getUser(env, r.to_id)];
		if (to) await edit(env, to.id, r.to_message_id, t(langOf(to), 'msg_friend_chat_missed_card', { name: esc(nameOf(from, langOf(to))) }), token);
		if (from && to) {
			if (!maybeStandIn(to.id)) await leaveInvite(env, from, to).catch(() => {}); // their server does it there
			const fl = langOf(from);
			await sendMessageHTML(from.id, t(fl, 'msg_friend_chat_no_answer', { name: esc(nameOf(to, fl)) }), token).catch(() => {});
		}
	}
	await env.DB.prepare('DELETE FROM friend_chat_requests WHERE created_at < ?').bind(now - DAY_MS).run();
}

// ============================================================
// Telling close friends (parties, the daily nudge)
// ============================================================

/** Who to tell about `subject`'s activity: their close friends, with friend alerts on. */
async function closeFriendsToTell(env, subject, now) {
	const { results } = await env.DB.prepare(
		`SELECT u.id FROM friend_contacts fc JOIN users u ON u.id = fc.user_id
		 WHERE fc.friend_id = ? AND fc.last_chat_at > ? AND u.friend_alerts = 1 AND u.state != 'deactivated'
		   AND u.id NOT IN (SELECT user_id FROM banned_users) AND u.id NOT IN (SELECT user_id FROM bots)`,
	)
		.bind(subject.id, now - CLOSE_FRIEND_MS)
		.all();
	const out = [];
	for (const { id } of results || []) {
		const u = await getUser(env, id);
		if (u && (await friendIds(env, u)).includes(subject.id)) out.push(u);
	}
	return out;
}

/** A close friend hosts a party (live or scheduled, not private). Once per party, 2 a day at most. */
export async function notifyPartyHosted(env, hostRef, partyId, meta, token = env.BOT_TOKEN, now = Date.now()) {
	if (!meta || meta.isPrivate) return 0;
	const host = await getUser(env, hostRef);
	if (!host || isGhost(host) || host.hidePresence) return 0;
	let sent = 0;
	const day = Math.floor(now / DAY_MS);
	for (const u of await closeFriendsToTell(env, host, now)) {
		if (u.state === 'in_1v1' || u.groupId === partyId) continue;
		if (meta.type === 'nsfw' && !(u.profile?.nsfwEnabled && adultOf(u) === true)) continue;
		if (adultOf(u) !== adultOf(host)) continue;
		const { hasBlockConflict } = await import('../lib/db.js');
		if (await hasBlockConflict(env, u.id, host.id)) continue;
		if (await onCooldown(env, `fparty_seen:${partyId}:${u.id}`, now)) continue;
		// One row per notice today; at most PARTY_NOTICES_PER_DAY of them.
		// (A key range, not LIKE: D1 refuses LIKE patterns this long.)
		const prefix = `fparty_n:${u.id}:${day}:`;
		const today = await env.DB.prepare('SELECT COUNT(*) n FROM cooldowns WHERE key >= ? AND key < ? AND expires_at > ?').bind(prefix, `${prefix}\uffff`, now).first();
		if ((today?.n || 0) >= PARTY_NOTICES_PER_DAY) continue;
		await setCooldown(env, `fparty_n:${u.id}:${day}:${partyId}`, now + 2 * DAY_MS);
		await setCooldown(env, `fparty_seen:${partyId}:${u.id}`, now + 7 * DAY_MS);
		const lang = langOf(u);
		const topic = meta.topic?.startsWith('ib_') ? t(lang, meta.topic) : meta.topic || t(lang, 'label_room_party');
		const scheduled = meta.status === 'scheduled' && meta.startTime > now;
		const key = scheduled ? 'msg_friend_party_scheduled' : 'msg_friend_party_live';
		const when = scheduled ? new Date(meta.startTime).toISOString().slice(11, 16) + ' UTC' : '';
		const button = scheduled
			? { text: t(lang, 'btn_friend_party_rsvp'), callback_data: `party_join_direct_${partyId}` }
			: { text: t(lang, 'btn_friend_party_join'), callback_data: `party_join_direct_${partyId}` };
		await sendMessageHTML(u.id, t(lang, key, { name: esc(nameOf(host, lang)), topic: esc(topic), when }), token, {
			reply_markup: { inline_keyboard: [[button]] },
		}).catch(() => {});
		sent++;
	}
	return sent;
}

/**
 * A close friend hosts an event, or says they're going to one (core/events.js):
 * once per event per person, sharing the party notices' daily limit, only for
 * events they may see and aren't going to already.
 */
export async function notifyEventFriends(env, subjectRef, ev, kind = 'host', token = env.BOT_TOKEN, now = Date.now()) {
	if (!ev || ev.isPrivate || !['scheduled', 'live'].includes(ev.status)) return 0;
	const subject = await getUser(env, subjectRef);
	if (!subject || isGhost(subject) || subject.hidePresence) return 0;
	const events = await import('./events.js');
	const { hasBlockConflict } = await import('../lib/db.js');
	let sent = 0;
	const day = Math.floor(now / DAY_MS);
	for (const u of await closeFriendsToTell(env, subject, now)) {
		if (u.state === 'in_1v1' || u.id === ev.hostId) continue;
		if (!(await events.canSee(env, ev, u))) continue;
		if (await env.DB.prepare('SELECT 1 FROM event_rsvps WHERE event_id = ? AND user_id = ?').bind(ev.id, u.id).first()) continue;
		if (await hasBlockConflict(env, u.id, subject.id)) continue;
		if (await onCooldown(env, `fevent_seen:${ev.id}:${u.id}`, now)) continue;
		// (A key range, not LIKE: D1 refuses LIKE patterns this long.)
		const prefix = `fparty_n:${u.id}:${day}:`;
		const today = await env.DB.prepare('SELECT COUNT(*) n FROM cooldowns WHERE key >= ? AND key < ? AND expires_at > ?').bind(prefix, `${prefix}\uffff`, now).first();
		if ((today?.n || 0) >= PARTY_NOTICES_PER_DAY) continue;
		await setCooldown(env, `fparty_n:${u.id}:${day}:${ev.id}`, now + 2 * DAY_MS);
		await setCooldown(env, `fevent_seen:${ev.id}:${u.id}`, now + 15 * DAY_MS);
		const lang = langOf(u);
		await sendMessageHTML(
			u.id,
			t(lang, kind === 'host' ? 'msg_friend_event_host' : 'msg_friend_event_going', {
				name: esc(nameOf(subject, lang)),
				emoji: events.ACTIVITIES[ev.activity]?.emoji || '📅',
				title: esc(ev.title),
				when: ev.status === 'live' ? t(lang, 'ev_rel_now') : events.whenLabel(ev.startsAt, u, lang, now),
				place: esc(await events.placeName(env, ev, lang)),
			}),
			token,
			{ reply_markup: { inline_keyboard: [[{ text: t(lang, 'btn_ev_going'), callback_data: `ev_going_${ev.id}` }, { text: t(lang, 'btn_ev_open'), callback_data: `ev_view_${ev.id}` }]] } },
		).catch(() => {});
		sent++;
	}
	return sent;
}

/**
 * The daily nudge: people who haven't been on for 12 h, whose close friends are
 * online right now. At most once a day each, silent, and capped per run.
 */
export async function nudgeTick(env, token = env.BOT_TOKEN, now = Date.now()) {
	if (await onCooldown(env, 'sys:friend_nudge_tick', now)) return 0;
	await setCooldown(env, 'sys:friend_nudge_tick', now + 10 * 60 * 1000);
	const { results } = await env.DB.prepare(
		`SELECT DISTINCT fc.user_id FROM friend_contacts fc
		 JOIN users f ON f.id = fc.friend_id
		 JOIN users u ON u.id = fc.user_id
		 WHERE fc.last_chat_at > ? AND f.last_action_ts > ? AND f.hide_presence = 0 AND f.state != 'deactivated'
		   AND u.friend_alerts = 1 AND u.state != 'deactivated' AND u.last_action_ts < ? AND u.last_action_ts > ?
		   AND u.id NOT IN (SELECT user_id FROM bots) AND u.id NOT IN (SELECT user_id FROM banned_users)
		 LIMIT 50`,
	)
		.bind(now - CLOSE_FRIEND_MS, now - ONLINE_MS, now - NUDGE_AWAY_MS, now - CLOSE_FRIEND_MS)
		.all();
	let sent = 0;
	for (const { user_id } of results || []) {
		if (await onCooldown(env, `fnudge:${user_id}`, now)) continue;
		const u = await getUser(env, user_id);
		if (!u) continue;
		const lang = langOf(u);
		const close = new Set(await closeFriendIds(env, u.id, now));
		const online = [];
		for (const id of await friendIds(env, u)) {
			if (!close.has(id)) continue;
			const f = await getUser(env, id);
			if (!f) continue;
			const p = await presenceOf(env, u, f, lang, now);
			if (p.online) online.push(p);
		}
		if (!online.length) continue;
		await setCooldown(env, `fnudge:${u.id}`, now + NUDGE_EVERY_MS);
		online.sort((a, b) => ORDER[a.status] - ORDER[b.status]);
		const names = online.slice(0, 3).map((p) => `<b>${esc(p.name)}</b>`);
		const who = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} ${t(lang, 'word_and')} ${names.at(-1)}`;
		const first = online[0];
		const where = first.status === 'room' ? ` ${t(lang, 'friend_nudge_where', { name: esc(first.name), room: esc(first.room) })}` : '';
		await sendMessageHTML(u.id, t(lang, 'msg_friend_nudge', { who, where }), token, {
			disable_notification: true,
			reply_markup: { inline_keyboard: [[{ text: t(lang, 'btn_open_friends'), callback_data: 'view_friends' }]] },
		}).catch(() => {});
		sent++;
	}
	return sent;
}

/** Every minute. */
export async function friendsTick(env, token = env.BOT_TOKEN, now = Date.now()) {
	await expireChatRequests(env, token, now);
	await nudgeTick(env, token, now);
	await env.DB.prepare('DELETE FROM friend_contacts WHERE last_chat_at < ?').bind(now - 2 * CLOSE_FRIEND_MS).run();
}
