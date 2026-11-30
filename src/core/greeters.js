// src/core/greeters.js
//
// Newcomers meet the community. Most people who are online sit in rooms, while
// newcomers ask for a 1-on-1 and leave when nobody answers. So:
//
//  1. Someone who has waited 20 s for a 1-on-1 is shown as a card in the room
//     with the most people who could talk to them ("👋 New here: Ana, 24 …
//     [Say hi]"). The first to tap gets the chat; the others' cards update.
//  2. A 1-on-1 doesn't cost your room: you step out of it, and when the chat
//     ends you're back (users.return_room).
//  3. Greeting counts: after 5 you get the 🤝 Welcomer title, and a good
//     rating from the person you greeted adds to your karma.
//  4. After 30 s in the queue, the newcomer is offered to wait in a room while
//     staying in line (users.looking_since with state in_group).
//
// Who can be paired follows the existing rules, a little stricter: adults with
// adults and teens with teens, 18+ rooms only for someone with NSFW on, blocks
// both ways. Wait times and outcomes go to match_waits (numbers only).

import { t } from '../config/locales.js';
import { esc } from '../lib/utils.js';
import { getUser, saveUser } from '../lib/db.js';
import { sendMessageHTML, tg } from '../lib/telegram.js';

export const CARD_AFTER_MS = 20 * 1000;
export const LOUNGE_OFFER_AFTER_MS = 30 * 1000;
export const ROOM_WAIT_MAX_MS = 30 * 60 * 1000; // waiting in a room ends after this
export const RETURN_ROOM_MAX_MS = 6 * 60 * 60 * 1000; // after a long chat, don't drag people back
export const WELCOMER_GREETS = 5;
export const GOOD_GREET_KARMA = 25; // rep points (karma +0.125)
const CARD_COOLDOWN_PER_SEARCHER_MS = 10 * 60 * 1000;
const CARD_COOLDOWN_PER_ROOM_MS = 2 * 60 * 1000;
const NEW_USER_MS = 3 * 24 * 60 * 60 * 1000;
const WAITS_KEPT_MS = 60 * 24 * 60 * 60 * 1000;

const langOf = (u) => u?.profile?.botLang || 'en';
const adultOf = (age) => {
	const n = parseInt(age, 10);
	return isNaN(n) ? null : n >= 18;
};
function nameOf(u, lang) {
	const nick = u?.profile?.nickname;
	return nick && nick !== 'identity_anon' && nick !== 'Anon' ? nick : u?.tempName || t(lang, 'identity_anon');
}

async function onCooldown(env, key, now) {
	return !!(await env.DB.prepare('SELECT 1 FROM cooldowns WHERE key = ? AND expires_at > ?').bind(key, now).first());
}
async function setCooldown(env, key, until) {
	await env.DB.prepare('INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES (?, ?)').bind(key, until).run();
}

/** Callback data that puts someone into a room through the normal join flow, or null. */
async function joinCallback(env, roomId) {
	if (!roomId) return null;
	const { PERMANENT_LOBBIES } = await import('../config/lobbies.js');
	if (PERMANENT_LOBBIES.some((l) => l.id === roomId)) return `join_lobby_${roomId}`;
	if (roomId.startsWith('party_')) {
		const { getRoom } = await import('../lib/db.js');
		const meta = await getRoom(env, roomId).catch(() => null);
		if (meta && meta.status !== 'scheduled') return `party_join_direct_${roomId}`;
	}
	return null;
}

async function roomLabel(env, roomId, lang) {
	const { roomName } = await import('./shoutouts.js');
	return (await roomName(env, roomId, lang)) || t(lang, 'label_room_group');
}

// ============================================================
// Looking for a 1-on-1 (and how long it took)
// ============================================================

/** Someone started looking for a 1-on-1 (state 'searching', or waiting in a room). */
export async function startLooking(env, user, now = Date.now()) {
	if (user.lookingSince) return;
	user.lookingSince = now;
	const isNew = now - (user.createdAt || now) < NEW_USER_MS ? 1 : 0;
	await env.DB.prepare('INSERT INTO match_waits (user_id, started_at, new_user) VALUES (?, ?, ?)').bind(user.id, now, isNew).run();
}

/**
 * They stopped looking: found a chat ('matched', via 'queue' | 'greet' | 'alert'),
 * gave up ('cancelled'), or waited too long ('timeout'). Saves nothing on `user`
 * itself: the caller saves it.
 */
export async function stopLooking(env, user, outcome, via = null, token = env.BOT_TOKEN, now = Date.now()) {
	if (!user?.lookingSince) return;
	user.lookingSince = 0;
	await env.DB.prepare(
		`UPDATE match_waits SET ended_at = ?, outcome = ?, via = ?
		 WHERE id = (SELECT id FROM match_waits WHERE user_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1)`,
	)
		.bind(now, outcome, via, user.id)
		.run();
	const { results } = await env.DB.prepare("SELECT id FROM greet_requests WHERE searcher_id = ? AND status = 'open'").bind(user.id).all();
	for (const r of results || []) {
		await env.DB.prepare("UPDATE greet_requests SET status = 'closed' WHERE id = ?").bind(r.id).run();
		await updateCards(env, r.id, (lang) => t(lang, outcome === 'matched' ? 'greet_card_found' : 'greet_card_gone', { name: esc(nameOf(user, lang)) }), token);
	}
}

/** Is this person (still) looking? Also true while they wait in a room. */
export function isLooking(u) {
	return !!u?.lookingSince && (u.state === 'searching' || u.state === 'in_group');
}

// ============================================================
// 1. The room card
// ============================================================

/** People in `roomId` who could take a 1-on-1 with `searcher` right now. */
async function eligibleGreeters(env, roomId, searcher) {
	const { results } = await env.DB.prepare(
		`SELECT u.id, u.bot_lang, u.age, u.nsfw_enabled, u.state, u.group_id FROM room_members rm
		 JOIN users u ON u.id = rm.user_id
		 WHERE rm.room_id = ? AND u.id != ? AND u.state = 'in_group'
		   AND u.id NOT IN (SELECT user_id FROM bots)
		   AND u.id NOT IN (SELECT user_id FROM jail_sentences WHERE expires_at = 0 OR expires_at > ?)
		   AND u.id NOT IN (SELECT user_id FROM banned_users)
		   AND u.id NOT IN (SELECT blocked_id FROM blocks WHERE user_id = ?)
		   AND u.id NOT IN (SELECT user_id FROM blocks WHERE blocked_id = ?)`,
	)
		.bind(roomId, searcher.id, Date.now(), searcher.id, searcher.id)
		.all();
	const adult = adultOf(searcher.profile?.age);
	return (results || []).filter((m) => adultOf(m.age) === adult);
}

/** The room to post in: the permanent lobby with the most people who could say hi. */
async function bestRoom(env, searcher) {
	const { PERMANENT_LOBBIES } = await import('../config/lobbies.js');
	const adult = adultOf(searcher.profile?.age);
	if (adult === null) return null;
	let best = null;
	for (const lobby of PERMANENT_LOBBIES) {
		if (lobby.staffOnly || /jail/.test(lobby.id)) continue;
		if (lobby.type === 'nsfw' && !searcher.profile?.nsfwEnabled) continue;
		if (lobby.canAccess && !lobby.canAccess(searcher)) continue;
		const people = await eligibleGreeters(env, lobby.id, searcher);
		if (people.length && (!best || people.length > best.people.length)) best = { roomId: lobby.id, people };
	}
	return best;
}

function cardText(searcher, lang, now = Date.now()) {
	const p = searcher.profile || {};
	const facts = [p.age, p.country].filter((x) => x && x !== '?').join(' · ');
	const ints = (p.interests || []).slice(0, 3).map((i) => t(lang, `int_${i}`)).join(', ');
	const isNew = now - (searcher.createdAt || now) < NEW_USER_MS;
	let txt = t(lang, isNew ? 'greet_card_new' : 'greet_card_title', { name: esc(nameOf(searcher, lang)) });
	if (facts) txt += `, ${esc(facts)}`;
	if (ints) txt += `\n${t(lang, 'greet_card_into', { list: esc(ints) })}`;
	txt += `\n${t(lang, 'greet_card_looking')}`;
	return txt;
}

/** Posts the card 20 s after someone starts looking, if they still are (a background task). */
export async function greetCardLater(env, userId, token = env.BOT_TOKEN) {
	if (env.GREET_CARD_LATER === 'off') return; // tests drive greeterTick() themselves
	await new Promise((r) => setTimeout(r, CARD_AFTER_MS + 500));
	const u = await getUser(env, userId);
	if (u && isLooking(u)) await postGreetCard(env, u, token);
}

/** Posts the card for one person who's been looking for a while. Returns the request id or null. */
export async function postGreetCard(env, searcher, token = env.BOT_TOKEN, now = Date.now()) {
	if (!isLooking(searcher)) return null;
	if (await onCooldown(env, `greet_card:${searcher.id}`, now)) return null;
	const best = await bestRoom(env, searcher);
	if (!best) return null;
	if (await onCooldown(env, `greet_room:${best.roomId}`, now)) return null;

	const id = `g${now.toString(36)}${Math.random().toString(36).slice(2, 7)}`;
	await env.DB.prepare('INSERT INTO greet_requests (id, searcher_id, room_id, created_at) VALUES (?, ?, ?, ?)')
		.bind(id, searcher.id, best.roomId, now)
		.run();
	await setCooldown(env, `greet_card:${searcher.id}`, now + CARD_COOLDOWN_PER_SEARCHER_MS);
	await setCooldown(env, `greet_room:${best.roomId}`, now + CARD_COOLDOWN_PER_ROOM_MS);

	for (const m of best.people) {
		const lang = m.bot_lang || 'en';
		const res = await sendMessageHTML(m.id, cardText(searcher, lang, now), token, {
			reply_markup: { inline_keyboard: [[{ text: t(lang, 'btn_greet_say_hi'), callback_data: `greet_${id}` }]] },
			_meta: { kind: 'system', room_event: 'greet', room_id: best.roomId },
		}).catch(() => null);
		const messageId = res?.result?.message_id;
		if (messageId) await env.DB.prepare('INSERT INTO greet_cards (request_id, user_id, message_id) VALUES (?, ?, ?)').bind(id, m.id, messageId).run();
	}
	return id;
}

/** Rewrites everyone's card (and drops its button) once it's taken or closed. */
async function updateCards(env, requestId, textFor, token, skipUser = null) {
	const { results } = await env.DB.prepare(
		'SELECT gc.user_id, gc.message_id, u.bot_lang FROM greet_cards gc LEFT JOIN users u ON u.id = gc.user_id WHERE gc.request_id = ?',
	)
		.bind(requestId)
		.all();
	for (const c of results || []) {
		if (c.user_id === skipUser) continue;
		await tg('editMessageText', { chat_id: c.user_id, message_id: c.message_id, text: textFor(c.bot_lang || 'en'), parse_mode: 'HTML' }, token).catch(() => {});
	}
	await env.DB.prepare('DELETE FROM greet_cards WHERE request_id = ?').bind(requestId).run();
}

/**
 * Someone tapped "Say hi" on a card. The first one wins.
 * @returns {{ok: true, searcherId, searcher} | {ok: false, message}}
 */
export async function claimGreet(env, greeter, requestId, now = Date.now()) {
	const lang = langOf(greeter);
	const req = await env.DB.prepare('SELECT * FROM greet_requests WHERE id = ?').bind(requestId).first();
	if (!req) return { ok: false, message: t(lang, 'err_greet_gone') };
	if (req.searcher_id === greeter.id) return { ok: false, message: t(lang, 'err_greet_own') };
	if (greeter.state === 'in_1v1') return { ok: false, message: t(lang, 'err_greet_busy') };
	const searcher = await getUser(env, req.searcher_id);
	if (!searcher || !isLooking(searcher)) {
		if (req.status === 'open') await env.DB.prepare("UPDATE greet_requests SET status = 'closed' WHERE id = ?").bind(requestId).run();
		return { ok: false, message: t(lang, 'err_greet_gone') };
	}
	if (adultOf(searcher.profile?.age) !== adultOf(greeter.profile?.age)) return { ok: false, message: t(lang, 'err_greet_gone') };
	const { hasBlockConflict } = await import('../lib/db.js');
	if (await hasBlockConflict(env, greeter.id, searcher.id)) return { ok: false, message: t(lang, 'err_greet_gone') };

	const won = await env.DB.prepare("UPDATE greet_requests SET status = 'taken', taken_by = ?, taken_at = ? WHERE id = ? AND status = 'open'")
		.bind(greeter.id, now, requestId)
		.run();
	if (!won?.meta?.changes) return { ok: false, message: t(lang, 'err_greet_taken') };
	return { ok: true, searcherId: searcher.id, searcher, request: req };
}

/** After the chat started: update the other cards and credit the greeter. */
export async function afterGreet(env, greeter, searcher, requestId, token = env.BOT_TOKEN) {
	await updateCards(env, requestId, (lang) => t(lang, 'greet_card_taken', { name: esc(nameOf(searcher, lang)) }), token, greeter.id);
	if (!greeter.stats) greeter.stats = {};
	greeter.stats.greets = (greeter.stats.greets || 0) + 1;
	if (!Array.isArray(greeter.titles)) greeter.titles = [];
	let newTitle = false;
	if (greeter.stats.greets >= WELCOMER_GREETS && !greeter.titles.includes('title_welcomer')) {
		greeter.titles.push('title_welcomer');
		newTitle = true;
	}
	await saveUser(env, greeter.id, greeter);
	if (newTitle) {
		await sendMessageHTML(greeter.id, t(langOf(greeter), 'msg_welcomer_unlocked', { count: WELCOMER_GREETS }), token).catch(() => {});
	}
}

/** The newcomer rated the person who greeted them: a good rating adds karma (once). */
export async function greetRated(env, voterId, targetId, stars) {
	if (stars < 4) return false;
	const req = await env.DB.prepare(
		"SELECT id FROM greet_requests WHERE searcher_id = ? AND taken_by = ? AND status = 'taken' AND rated = 0 AND taken_at > ? ORDER BY taken_at DESC LIMIT 1",
	)
		.bind(String(voterId), String(targetId), Date.now() - 24 * 60 * 60 * 1000)
		.first();
	if (!req) return false;
	await env.DB.batch([
		env.DB.prepare('UPDATE greet_requests SET rated = 1 WHERE id = ?').bind(req.id),
		env.DB.prepare('UPDATE users SET rep_points = COALESCE(rep_points, 0) + ? WHERE id = ?').bind(GOOD_GREET_KARMA, String(targetId)),
	]);
	return true;
}

// ============================================================
// 2. Back to your room
// ============================================================

/** Remember the room someone steps out of for a 1-on-1 (lobbies and parties). */
export function rememberRoom(user, now = Date.now()) {
	const room = user.groupId;
	if (!room || /jail/.test(room) || room.startsWith('club_')) return;
	user.returnRoom = `${room}|${now}`;
}

/** A 1-on-1 ended: put them back in the room they came from (if it's still there for them). */
export async function returnToRoom(env, userId, token = env.BOT_TOKEN, now = Date.now()) {
	const user = await getUser(env, userId);
	if (!user?.returnRoom) return false;
	const [roomId, ts] = String(user.returnRoom).split('|');
	user.returnRoom = null;
	await saveUser(env, user.id, user);
	if (user.state !== 'idle' || now - Number(ts || 0) > RETURN_ROOM_MAX_MS) return false;
	const data = await joinCallback(env, roomId);
	if (!data) return false;
	const { dispatchCallback } = await import('../handlers/api/dispatch.js');
	await dispatchCallback(env, user.id, data, null, { transport: 'internal' });
	const fresh = await getUser(env, user.id);
	return fresh?.groupId === roomId;
}

// ============================================================
// 4. Waiting in a room
// ============================================================

async function sendLoungeOffer(env, user, token, now) {
	const best = await bestRoom(env, user);
	if (!best) return false;
	const lang = langOf(user);
	const room = await roomLabel(env, best.roomId, lang);
	await sendMessageHTML(user.id, t(lang, 'msg_wait_in_room_offer', { count: best.people.length, room: esc(room) }), token, {
		reply_markup: {
			inline_keyboard: [
				[{ text: t(lang, 'btn_wait_in_room', { room }), callback_data: `wait_room_${best.roomId}` }],
				[{ text: t(lang, 'btn_keep_waiting'), callback_data: 'wait_keep' }],
			],
		},
	}).catch(() => {});
	return true;
}

/** "Wait in the Lounge": join the room and stay in line for a 1-on-1. */
export async function waitInRoom(env, user, roomId, context) {
	const lang = langOf(user);
	if (!isLooking(user)) return { ok: false, message: t(lang, 'err_wait_not_looking') };
	const since = user.lookingSince;
	const { handleLobbyCallbacks } = await import('../handlers/callbacks/chat/rooms.js');
	await handleLobbyCallbacks({ ...context, data: `join_lobby_${roomId}`, keepLooking: true });
	const fresh = await getUser(env, user.id);
	if (fresh?.groupId !== roomId) return { ok: false, message: t(lang, 'err_greet_gone') };
	fresh.lookingSince = since;
	await saveUser(env, fresh.id, fresh);
	const room = await roomLabel(env, roomId, lang);
	await sendMessageHTML(user.id, t(lang, 'msg_waiting_in_room', { room: esc(room) }), context.token, {
		reply_markup: { inline_keyboard: [[{ text: t(lang, 'btn_stop_looking'), callback_data: 'looking_stop' }]] },
	}).catch(() => {});
	return { ok: true };
}

// ============================================================
// Every minute (and 20 s after someone starts looking)
// ============================================================

export async function greeterTick(env, token = env.BOT_TOKEN, now = Date.now()) {
	const { results } = await env.DB.prepare(
		"SELECT id FROM users WHERE looking_since > 0 AND looking_since <= ? AND state IN ('searching', 'in_group') ORDER BY looking_since LIMIT 50",
	)
		.bind(now - CARD_AFTER_MS)
		.all();
	for (const { id } of results || []) {
		const u = await getUser(env, id);
		if (!u || !isLooking(u)) continue;
		// Waiting in a room for half an hour is enough: stop quietly, with a note.
		if (u.state === 'in_group' && now - u.lookingSince > ROOM_WAIT_MAX_MS) {
			await stopLooking(env, u, 'timeout', null, token, now);
			await saveUser(env, u.id, u);
			await sendMessageHTML(u.id, t(langOf(u), 'msg_looking_timeout'), token).catch(() => {});
			continue;
		}
		const open = await env.DB.prepare("SELECT 1 FROM greet_requests WHERE searcher_id = ? AND status = 'open' AND created_at >= ?")
			.bind(u.id, u.lookingSince)
			.first();
		if (!open) await postGreetCard(env, u, token, now);
		if (u.state === 'searching' && now - u.lookingSince >= LOUNGE_OFFER_AFTER_MS) {
			const key = `wait_offer:${u.id}:${u.lookingSince}`;
			if (!(await onCooldown(env, key, now))) {
				await setCooldown(env, key, now + ROOM_WAIT_MAX_MS);
				await sendLoungeOffer(env, u, token, now);
			}
		}
	}

	// Someone who was looking but is neither in line nor in a chat anymore left without saying so.
	await env.DB.prepare(
		`UPDATE match_waits SET ended_at = ?, outcome = 'abandoned'
		 WHERE ended_at IS NULL AND started_at < ?
		   AND user_id NOT IN (SELECT id FROM users WHERE looking_since > 0)`,
	)
		.bind(now, now - 60 * 1000)
		.run();
	await env.DB.prepare('DELETE FROM match_waits WHERE started_at < ?').bind(now - WAITS_KEPT_MS).run();
	await env.DB.prepare("DELETE FROM greet_requests WHERE created_at < ? AND status != 'taken'").bind(now - 24 * 60 * 60 * 1000).run();
	await env.DB.prepare('DELETE FROM greet_requests WHERE created_at < ?').bind(now - 7 * 24 * 60 * 60 * 1000).run();
}

/** For the admin: how waiting for a 1-on-1 went over the last `days`. */
export async function waitStats(env, days = 7, now = Date.now()) {
	const since = now - days * 24 * 60 * 60 * 1000;
	const { results } = await env.DB.prepare(
		'SELECT new_user, outcome, via, ended_at - started_at AS waited FROM match_waits WHERE started_at >= ? AND ended_at IS NOT NULL',
	)
		.bind(since)
		.all();
	const sum = (rows) => {
		const matched = rows.filter((r) => r.outcome === 'matched');
		const waits = matched.map((r) => r.waited).sort((a, b) => a - b);
		return {
			searches: rows.length,
			matched: matched.length,
			byGreet: matched.filter((r) => r.via === 'greet').length,
			medianWaitS: waits.length ? Math.round(waits[Math.floor(waits.length / 2)] / 1000) : null,
			gaveUp: rows.filter((r) => r.outcome !== 'matched').length,
		};
	};
	return { all: sum(results || []), newcomers: sum((results || []).filter((r) => r.new_user)) };
}

