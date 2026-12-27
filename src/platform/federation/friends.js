// src/platform/federation/friends.js
//
// Friends on other servers. A friend elsewhere is that person's stand-in
// (match.js) in the ordinary friend list, so core/friends.js works as usual; this
// module does what needs their server:
//
//   POST /friend          { action, from, to, ... }   from: their person, to: ours
//     request             only between two people who just had a 1-on-1
//     accept              only an answer to a request from here
//     remove
//     ask                 { chat, user }: wants a 1-on-1 now -> { live }
//     answer              { chat, accept, user? }: the chat starts on both servers
//   POST /friends/status  { friends: [{ from, to }] } -> { friends: [{ from, to, status, last_seen }] }
//
// Friendship is checked on both servers, every time. A friend's server learns
// whether they're on, busy or away; never which room they are in.

import { t } from '../../config/locales.js';
import { esc } from '../../lib/utils.js';
import { getUser, hasBlockConflict, isUserJailed, isUserBanned } from '../../lib/db.js';
import { sendMenuHTML, sendMessageHTML } from '../../lib/telegram.js';
import { signedPost } from './client.js';
import { limited, remoteProfile } from './limits.js';
import { deliver } from './outbox.js';
import { maybeStandIn, publicProfile, startWithStandIn, standInOf } from './match.js';
import { supports } from './protocol.js';

const HOUR_MS = 60 * 60 * 1000;
const REQUEST_TTL_MS = 14 * 24 * HOUR_MS;
const STATUS_CACHE_MS = 30 * 1000;
const MAX_STATUS = 50;
const PER_MINUTE = 120; // friend actions from one server
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const langOf = (u) => u?.profile?.botLang || 'en';
const nameOf = (u) => (u?.profile?.nickname && u.profile.nickname !== 'identity_anon' ? u.profile.nickname : u?.tempName || 'Anon');
const core = () => import('../../core/friends.js');

/** Never a minor with anyone who has 18+ on, whatever the other server says. */
function mayMeet(a, b) {
	const minor = (u) => !(Number(u?.profile?.age) >= 18);
	return !((minor(a) || minor(b)) && (a?.profile?.nsfwEnabled || b?.profile?.nsfwEnabled));
}

/** Sends one friend action to the stand-in's server. status 0: no answer; 501: it can't do this. */
async function tell(env, standIn, localId, action, extra = {}) {
	const peer = await env.DB.prepare("SELECT url FROM fed_peers WHERE name = ? AND status = 'approved'").bind(standIn.peer).first();
	if (!peer) return { status: 0, data: {} };
	if (!(await supports(env, peer.url, 'friends'))) return { status: 501, data: {} };
	return signedPost(env, `${peer.url}/api/federation/v1/friend`, { action, from: String(localId), to: standIn.remote_user_id, ...extra }, { timeout: 6000 });
}

const request = (env, userId, standInId, direction) =>
	env.DB.prepare('SELECT 1 FROM fed_friend_requests WHERE user_id = ? AND stand_in = ? AND direction = ? AND created_at > ?')
		.bind(String(userId), standInId, direction, Date.now() - REQUEST_TTL_MS)
		.first();
const saveRequest = (env, userId, standInId, direction) =>
	env.DB.prepare('INSERT OR REPLACE INTO fed_friend_requests (user_id, stand_in, direction, created_at) VALUES (?, ?, ?, ?)').bind(String(userId), standInId, direction, Date.now()).run();
const dropRequests = (env, userId, standInId) => env.DB.prepare('DELETE FROM fed_friend_requests WHERE user_id = ? AND stand_in = ?').bind(String(userId), standInId).run();

const why = (lang, standIn, status) => t(lang, status === 501 ? 'err_fed_friend_unsupported' : 'err_fed_friend_unreachable', { server: esc(standIn.peer) });

// --- our users ------------------------------------------------------------------------

/** "Add friend" on someone from another server. */
export async function requestFriend(env, user, standInId) {
	const lang = langOf(user);
	const standIn = await standInOf(env, standInId);
	if (!standIn) return { ok: false, message: t(lang, 'err_user_not_found') };
	if (await request(env, user.id, standInId, 'in')) return acceptFriend(env, user, standInId); // they asked first
	await saveRequest(env, user.id, standInId, 'out');
	const { status } = await tell(env, standIn, user.id, 'request');
	if (status === 200) return { ok: true };
	await dropRequests(env, user.id, standInId);
	return { ok: false, message: status === 403 ? t(lang, 'err_fed_friend_no_chat') : why(lang, standIn, status) };
}

/** Accepting a request from another server: friends once that server has it too. */
export async function acceptFriend(env, user, standInId) {
	const lang = langOf(user);
	const [standIn, other] = [await standInOf(env, standInId), await getUser(env, standInId)];
	if (!standIn || !other || !(await request(env, user.id, standInId, 'in'))) return { ok: false, message: t(lang, 'err_fed_friend_gone') };
	const { status } = await tell(env, standIn, user.id, 'accept');
	if (status !== 200) {
		if (status === 403) await dropRequests(env, user.id, standInId);
		return { ok: false, message: status === 403 ? t(lang, 'err_fed_friend_gone') : why(lang, standIn, status) };
	}
	await dropRequests(env, user.id, standInId);
	await (await core()).addFriendship(env, user, other);
	return { ok: true, friends: true, name: nameOf(other) };
}

/** After a friendship ended here. If their server misses it, its next status check tells it. */
export async function friendRemoved(env, userId, standInId) {
	statuses.delete(`${userId}|${standInId}`);
	const standIn = await standInOf(env, standInId);
	if (standIn) await tell(env, standIn, userId, 'remove');
}

/** Asks a friend's server for a 1-on-1. @returns {'live' | 'invited' | 'not_friends' | {error}} */
export async function askToChat(env, user, standInId, chat) {
	const standIn = await standInOf(env, standInId);
	const { status, data } = await tell(env, standIn, user.id, 'ask', { chat, user: publicProfile(user) });
	if (status === 200) return data.live === true ? 'live' : 'invited';
	if (status === 403) return 'not_friends';
	return { error: why(langOf(user), standIn, status) };
}

/** Our user accepted a friend's request: their server starts the chat, then we do. */
export async function acceptChat(env, user, standInId, chat) {
	const lang = langOf(user);
	const standIn = await standInOf(env, standInId);
	const setStatus = (s) => env.DB.prepare('UPDATE friend_chat_requests SET status = ? WHERE id = ?').bind(s, chat).run();
	// Until we're ready, messages in this chat are asked to come again (chatStarting).
	await setStatus('accepting');
	const { status, data } = await tell(env, standIn, user.id, 'answer', { chat, accept: true, user: publicProfile(user) });
	const them = remoteProfile(data.user);
	const fine = status === 200 && data.ok === true && them.id === standIn.remote_user_id && them.age && mayMeet(user, { profile: them });
	if (!fine) {
		await setStatus('expired');
		// They may have started it (no answer reached us): it's off.
		if (status === 0 || status === 200) {
			await deliver(env, { peer: standIn.peer, stand_in: standInId, chat, path: '/api/federation/v1/chat/end', payload: { from: String(user.id), to: standIn.remote_user_id, chat } });
		}
		return { ok: false, message: status === 0 || status === 501 ? why(lang, standIn, status) : t(lang, 'err_friend_chat_gone') };
	}
	await startWithStandIn(env, user, standIn.peer, data.user, chat);
	await setStatus('accepted');
	return { ok: true };
}

export async function declineChat(env, userId, standInId, chat) {
	const standIn = await standInOf(env, standInId);
	if (standIn) await tell(env, standIn, userId, 'answer', { chat, accept: false });
}

/** Is this chat being set up here right now? (Their first message can be faster than us.) */
export async function chatStarting(env, peer, remoteUserId, chat) {
	const row = await env.DB.prepare("SELECT from_id FROM friend_chat_requests WHERE id = ? AND status = 'accepting' AND created_at > ?").bind(String(chat || ''), Date.now() - 5 * 60 * 1000).first();
	const standIn = row && (await standInOf(env, row.from_id));
	return !!standIn && standIn.peer === peer && standIn.remote_user_id === String(remoteUserId || '');
}

// --- who's on ---------------------------------------------------------------------------

const statuses = new Map(); // 'user|stand-in' -> { status, lastSeen, at }

export const knownStatus = (userId, standInId) => {
	const s = statuses.get(`${userId}|${standInId}`);
	return s && Date.now() - s.at < 10 * 60 * 1000 ? s : null;
};

/** Asks the servers of this user's friends who is on. A server that doesn't answer: they show as away. */
export async function refreshStatuses(env, user) {
	const now = Date.now();
	if (statuses.size > 5000) statuses.clear();
	const byPeer = new Map();
	for (const id of (await (await core()).friendIds(env, user)).filter(maybeStandIn)) {
		const known = statuses.get(`${user.id}|${id}`);
		if (known && now - known.at < STATUS_CACHE_MS) continue;
		const row = await standInOf(env, id);
		if (row) byPeer.set(row.peer, [...(byPeer.get(row.peer) || []), row]);
	}
	await Promise.all(
		[...byPeer].map(async ([name, rows]) => {
			rows = rows.slice(0, MAX_STATUS);
			for (const r of rows) statuses.set(`${user.id}|${r.user_id}`, { status: 'offline', lastSeen: knownStatus(user.id, r.user_id)?.lastSeen || null, at: now });
			const peer = await env.DB.prepare("SELECT url, down_until FROM fed_peers WHERE name = ? AND status = 'approved'").bind(name).first();
			if (!peer || peer.down_until > now || !(await supports(env, peer.url, 'friends'))) return;
			const { status, data } = await signedPost(env, `${peer.url}/api/federation/v1/friends/status`, { friends: rows.map((r) => ({ from: String(user.id), to: r.remote_user_id })) }, { timeout: 2500 });
			if (status !== 200 || !Array.isArray(data.friends)) return;
			for (const r of rows) {
				const got = data.friends.find((f) => f?.to === r.remote_user_id && f?.from === String(user.id));
				if (got?.status === 'none') {
					// No longer friends over there.
					statuses.delete(`${user.id}|${r.user_id}`);
					await (await core()).removeFriend(env, user, r.user_id, { tellServer: false });
				} else if (['online', 'busy', 'offline', 'hidden'].includes(got?.status)) {
					const seen = Number(got.last_seen);
					statuses.set(`${user.id}|${r.user_id}`, { status: got.status, lastSeen: seen > 0 && seen <= now ? seen : null, at: now });
				}
			}
		}),
	);
}

// --- requests from other servers --------------------------------------------------------

const no = (status, error) => ({ status, data: { error } });
const OK = { status: 200, data: { ok: true } };

export async function handleFriend(env, peer, body) {
	if (await limited(env, `fedfriend:${peer}`, PER_MINUTE)) return no(429, 'slow_down');
	const row = await env.DB.prepare('SELECT * FROM fed_partners WHERE peer = ? AND remote_user_id = ?').bind(peer, String(body?.from || '')).first();
	const to = String(body?.to || '');
	// The same answer whether or not we have such a person.
	const strangers = no(403, 'not_friends');
	if (!row || !UUID.test(to) || maybeStandIn(to)) return strangers;
	const [local, them] = [await getUser(env, to), await getUser(env, row.user_id)];
	if (!local || !them) return strangers;
	const friends = await core();

	if (body.action === 'request') {
		if (row.local_partner_id !== local.id) return strangers;
		if (await friends.areFriends(env, local, them)) return OK;
		// Blocked, guest or already asked: they aren't told.
		const guest = [local, them].some((u) => u.account_status === 'guest');
		if (guest || (await hasBlockConflict(env, local.id, them.id)) || (await request(env, local.id, them.id, 'in'))) return OK;
		await saveRequest(env, local.id, them.id, 'in');
		const lang = langOf(local);
		await sendMenuHTML(
			local.id,
			t(lang, 'msg_friend_req_received', { name: esc(nameOf(them)) }),
			[[{ text: t(lang, 'btn_accept'), callback_data: `friend_accept_${them.id}` }, { text: t(lang, 'btn_decline'), callback_data: `friend_decline_${them.id}` }]],
			env.BOT_TOKEN,
		).catch(() => {});
		return OK;
	}

	if (body.action === 'accept') {
		if (await friends.areFriends(env, local, them)) return OK; // our answer got lost
		if (!(await request(env, local.id, them.id, 'out')) || (await hasBlockConflict(env, local.id, them.id))) return strangers;
		await dropRequests(env, local.id, them.id);
		await friends.addFriendship(env, local, them);
		await sendMessageHTML(local.id, t(langOf(local), 'msg_friend_accepted_notif', { name: esc(nameOf(them)) }), env.BOT_TOKEN).catch(() => {});
		return OK;
	}

	if (!(await friends.areFriends(env, local, them))) return strangers;

	if (body.action === 'remove') {
		await friends.removeFriend(env, local, them.id, { tellServer: false });
		return OK;
	}

	const chat = String(body.chat || '');
	if (!UUID.test(chat)) return no(400, 'bad_chat');

	if (body.action === 'ask') {
		const asker = remoteProfile(body.user);
		if (asker.id !== row.remote_user_id || !asker.age) return no(400, 'bad_user');
		if (!mayMeet(local, { profile: asker }) || (await hasBlockConflict(env, local.id, them.id)) || (await isUserBanned(env, local.id))) return { status: 200, data: { live: false } };
		return { status: 200, data: { live: await friends.receiveChatRequest(env, them, local, chat) } };
	}

	if (body.action === 'answer') {
		if (body.accept !== true) {
			await friends.declineChatRequest(env, them, chat);
			return OK;
		}
		const answerer = remoteProfile(body.user);
		if (answerer.id !== row.remote_user_id || !answerer.age) return no(400, 'bad_user');
		if (!mayMeet(local, { profile: answerer }) || (await isUserJailed(env, local.id))) return no(409, 'gone');
		const taken = await friends.takeChatRequest(env, them, chat);
		if (!taken.ok || taken.from.id !== local.id) return no(409, 'gone');
		await startWithStandIn(env, taken.from, peer, body.user, chat);
		return { status: 200, data: { ok: true, user: publicProfile(taken.from) } };
	}
	return no(400, 'unknown_action');
}

export async function handleFriendStatus(env, peer, body) {
	if (await limited(env, `fedfriend:${peer}`, PER_MINUTE)) return no(429, 'slow_down');
	if (!Array.isArray(body?.friends)) return no(400, 'bad_request');
	const friends = await core();
	const out = [];
	for (const f of body.friends.slice(0, MAX_STATUS)) {
		const [from, to] = [String(f?.from || ''), String(f?.to || '')];
		const row = await env.DB.prepare('SELECT user_id FROM fed_partners WHERE peer = ? AND remote_user_id = ?').bind(peer, from).first();
		const [local, them] = row && UUID.test(to) && !maybeStandIn(to) ? [await getUser(env, to), await getUser(env, row.user_id)] : [];
		if (!local || !them || !(await friends.areFriends(env, local, them))) {
			out.push({ from, to, status: 'none' });
			continue;
		}
		const p = await friends.presenceOf(env, them, local);
		const status = p.status === 'hidden' ? 'hidden' : p.status === 'chat' ? 'busy' : p.online ? 'online' : 'offline';
		out.push({ from, to, status, last_seen: status === 'offline' && p.lastSeen ? Math.floor(p.lastSeen / HOUR_MS) * HOUR_MS : null });
	}
	return { status: 200, data: { friends: out } };
}
