// src/core/events.js
//
// Events and the schedule ("📅 What's on"): a title, an exact time, a place and
// an activity, with RSVPs. The same rules for Telegram (handlers/callbacks/events.js)
// and the web app (handlers/api/event_handlers.js):
//
// - Places: a new party room (made 15 minutes before), a lobby (The Lounge, The
//   Den, the room you're in), a club you own, or a Telegram group you admin.
//   Events in shared lobbies wait for a moderator; the others are listed at once.
// - Adults see adults' events, teens see teens'; 18+ events need NSFW on. Invite-only
//   parties and private Telegram groups' events are only shown to those who belong.
// - At most MAX_UPCOMING upcoming events per host (a repeating one counts once).
//   Repeats: daily or weekly; each date has its own RSVPs.
// - 15 minutes before: people going are reminded. At the start: they're told, the
//   room hears it, and "Join" puts them in the room (and the game's lobby, if any).

import { t } from '../config/locales.js';
import { esc } from '../lib/utils.js';
import { getUser, getRoom, saveRoom, trackEconomy } from '../lib/db.js';
import { sendMessageHTML } from '../lib/telegram.js';
import { isAdultUser } from '../lib/db/shoutouts.js';
import { nsfwAllowed } from '../config/instance.js';

export const ACTIVITIES = {
	hangout: { emoji: '💬' },
	werewolf: { emoji: '🐺' },
	poker: { emoji: '🃏' },
	masquerade: { emoji: '🎭' },
};
export const REPEATS = ['none', 'daily', 'weekly'];
export const MAX_UPCOMING = 3;
export const TITLE_MIN = 3;
export const TITLE_MAX = 60;
export const MIN_AHEAD_MS = 10 * 60 * 1000;
export const MAX_AHEAD_MS = 14 * 24 * 3600 * 1000;
export const REMIND_BEFORE_MS = 15 * 60 * 1000;
export const LIVE_FOR_MS = 3 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;

const langOf = (u) => u?.profile?.botLang || 'en';
const isStaff = (u) => !!(u?.isAdmin || u?.isMod);
const fail = (error, message) => ({ ok: false, error, message });

function rowToEvent(r) {
	if (!r) return null;
	return {
		id: r.id,
		seriesId: r.series_id || null,
		hostId: r.host_id,
		title: r.title,
		activity: r.activity,
		placeKind: r.place_kind,
		roomId: r.room_id || null,
		type: r.type,
		startsAt: r.starts_at,
		repeat: r.repeat,
		status: r.status,
		reminded: !!r.reminded,
		isPrivate: !!r.is_private,
		adult: !!r.adult,
		featured: !!r.featured,
		prize: r.prize || 0,
		prizeStatus: r.prize_status || null,
		prizeWinner: r.prize_winner || null,
		createdAt: r.created_at,
	};
}

export async function getEvent(env, id) {
	return rowToEvent(await env.DB.prepare('SELECT * FROM events WHERE id = ?').bind(String(id)).first());
}

async function goingIds(env, id) {
	const { results } = await env.DB.prepare('SELECT user_id FROM event_rsvps WHERE event_id = ? ORDER BY created_at').bind(id).all();
	return (results || []).map((r) => r.user_id);
}

// ============================================================
// Time: everyone's own clock (Telegram: set once; web: the browser's)
// ============================================================

/** Offsets people can pick, in minutes ahead of UTC. */
export const TZ_OFFSETS = [-600, -540, -480, -420, -360, -300, -240, -210, -180, -120, -60, 0, 60, 120, 180, 210, 240, 300, 330, 345, 360, 420, 480, 540, 570, 600, 660, 720, 780];

const pad = (n) => String(n).padStart(2, '0');
export function clock(ms, offset = 0) {
	const d = new Date(ms + offset * 60000);
	return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}
/** Days from today (0 = today) in that clock. */
export function dayIndex(ms, offset = 0, now = Date.now()) {
	return Math.floor((ms + offset * 60000) / DAY_MS) - Math.floor((now + offset * 60000) / DAY_MS);
}
export function dayLabel(ms, offset, lang, now = Date.now()) {
	const n = dayIndex(ms, offset, now);
	if (n === 0) return t(lang, 'ev_today');
	if (n === 1) return t(lang, 'ev_tomorrow');
	const d = new Date(ms + offset * 60000);
	return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}
/** "Today 21:00" in this person's clock ("21:00 UTC" if they haven't set it). */
export function whenLabel(ms, user, lang = langOf(user), now = Date.now()) {
	const off = user?.tzOffset;
	if (off === null || off === undefined) return `${dayLabel(ms, 0, lang, now)} ${clock(ms, 0)} UTC`;
	return `${dayLabel(ms, off, lang, now)} ${clock(ms, off)}`;
}
/** "in 3 h", "in 25 min", "in 2 days": for Telegram groups, where we don't know anyone's clock. */
export function relLabel(ms, lang, now = Date.now()) {
	const mins = Math.round((ms - now) / 60000);
	if (mins <= 0) return t(lang, 'ev_rel_now');
	if (mins < 60) return t(lang, 'ev_rel_min', { n: mins });
	if (mins < 48 * 60) return t(lang, 'ev_rel_h', { n: Math.round(mins / 60) });
	return t(lang, 'ev_rel_days', { n: Math.round(mins / 1440) });
}
/** A time from a picked day (0 = today), hour and minute in that clock. */
export function startsAtFrom(day, hour, minute, offset, now = Date.now()) {
	const localMidnight = Math.floor((now + offset * 60000) / DAY_MS) * DAY_MS;
	return localMidnight + day * DAY_MS + hour * 3600000 + minute * 60000 - offset * 60000;
}

// ============================================================
// Places
// ============================================================

async function groupType(g) {
	const { nsfwAllowed: allowed } = await import('../config/instance.js');
	return g.audience === 'adults' && allowed() ? 'nsfw' : 'sfw';
}

/** Telegram groups this person admins (their own connected ones, or ones they chat in). */
async function adminGroupsOf(env, user) {
	const tgId = (await env.DB.prepare('SELECT telegram_id FROM identities WHERE id = ?').bind(user.id).first().catch(() => null))?.telegram_id;
	if (!tgId) return [];
	const { results } = await env.DB.prepare(
		`SELECT * FROM tg_groups WHERE status = 'active' AND (connected_by = ? OR chat_id IN (SELECT chat_id FROM tg_group_activity WHERE user_id = ?))
		 ORDER BY updated_at DESC LIMIT 8`,
	)
		.bind(user.id, user.id)
		.all();
	const { isGroupAdmin } = await import('../platform/telegram-groups/index.js');
	const out = [];
	for (const g of results || []) if (await isGroupAdmin(env, g.chat_id, tgId).catch(() => false)) out.push(g);
	return out;
}

/**
 * Where this person can plan an event: [{ key, kind, roomId, name, type, review }].
 * kind: party (a new room), lobby, club, tg.
 */
export async function placesFor(env, user, lang = langOf(user)) {
	const adult = isAdultUser(user) === true;
	const canNsfw = adult && user.profile?.nsfwEnabled === true && nsfwAllowed();
	const out = [{ key: 'party_sfw', kind: 'party', roomId: null, name: t(lang, 'ev_place_party'), type: 'sfw', review: false }];
	if (canNsfw) out.push({ key: 'party_nsfw', kind: 'party', roomId: null, name: t(lang, 'ev_place_party_nsfw'), type: 'nsfw', review: false });

	const { PERMANENT_LOBBIES, lobbyCategory } = await import('../config/lobbies.js');
	const { roomName } = await import('./shoutouts.js');
	const lobbyOk = (l) => l && !/_jail/.test(l.id) && !l.staffOnly && (l.type !== 'nsfw' || canNsfw) && (!l.canAccess || l.canAccess(user));
	const lobbies = PERMANENT_LOBBIES.filter((l) => lobbyOk(l) && ['general', 'nsfw'].includes(lobbyCategory(l)) && !l.custom);
	const here = PERMANENT_LOBBIES.find((l) => l.id === user.groupId);
	if (lobbyOk(here) && !lobbies.includes(here)) lobbies.unshift(here);
	for (const l of lobbies.slice(0, 6)) {
		out.push({ key: `room_${l.id}`, kind: 'lobby', roomId: l.id, name: await roomName(env, l.id, lang), type: l.type === 'nsfw' ? 'nsfw' : 'sfw', review: !isStaff(user) });
	}

	const { results: clubs } = await env.DB.prepare('SELECT id, title FROM clubs WHERE owner_id = ? LIMIT 5').bind(user.id).all().catch(() => ({ results: [] }));
	for (const c of clubs || []) {
		const meta = await getRoom(env, c.id).catch(() => null);
		if (!meta) continue;
		const type = meta.type === 'nsfw' ? 'nsfw' : 'sfw';
		if (type === 'nsfw' && !canNsfw) continue;
		out.push({ key: `room_${c.id}`, kind: 'club', roomId: c.id, name: `🏢 ${c.title || meta.topic || 'Club'}`, type, review: false });
	}

	for (const g of await adminGroupsOf(env, user).catch(() => [])) {
		out.push({ key: `room_${g.room_id}`, kind: 'tg', roomId: g.room_id, name: `👥 ${g.title || 'Group'}`, type: await groupType(g), review: false, adult: g.audience !== 'teens' });
	}
	return out;
}

export async function placeName(env, ev, lang) {
	if (ev.placeKind === 'party') return t(lang, ev.isPrivate ? 'ev_place_party_private' : 'ev_place_party_short');
	if (ev.placeKind === 'tg') {
		const g = await env.DB.prepare('SELECT title FROM tg_groups WHERE room_id = ?').bind(ev.roomId).first().catch(() => null);
		return `👥 ${g?.title || 'Group'}`;
	}
	if (ev.placeKind === 'club') {
		const c = await env.DB.prepare('SELECT title FROM clubs WHERE id = ?').bind(ev.roomId).first().catch(() => null);
		return `🏢 ${c?.title || 'Club'}`;
	}
	const { roomName } = await import('./shoutouts.js');
	return (await roomName(env, ev.roomId, lang)) || ev.roomId;
}

/** The PureTalk action that puts someone in the event's room. */
export function joinAction(ev) {
	if (!ev.roomId) return null;
	if (ev.placeKind === 'party') return `party_join_direct_${ev.roomId}`;
	if (ev.placeKind === 'club') return `club_join_select_${ev.roomId}`;
	return `join_lobby_${ev.roomId}`;
}

// ============================================================
// Who sees what
// ============================================================

export async function canSee(env, ev, viewer) {
	if (!viewer) return false;
	if (ev.hostId === viewer.id || isStaff(viewer)) return true;
	if (ev.status === 'pending' || ev.status === 'rejected') return false;
	const adult = isAdultUser(viewer) === true;
	if (adult !== ev.adult) return false;
	if (ev.type === 'nsfw' && !(adult && viewer.profile?.nsfwEnabled && nsfwAllowed())) return false;
	if (ev.isPrivate) return !!(await env.DB.prepare('SELECT 1 FROM event_rsvps WHERE event_id = ? AND user_id = ?').bind(ev.id, viewer.id).first());
	if (ev.placeKind === 'lobby') {
		const { PERMANENT_LOBBIES } = await import('../config/lobbies.js');
		const l = PERMANENT_LOBBIES.find((x) => x.id === ev.roomId);
		if (l?.canAccess && !l.canAccess(viewer)) return false;
	}
	if (ev.placeKind === 'tg') {
		const g = await env.DB.prepare('SELECT chat_id, visibility FROM tg_groups WHERE room_id = ?').bind(ev.roomId).first().catch(() => null);
		if (!g) return false;
		if (g.visibility === 'private') {
			return !!(await env.DB.prepare('SELECT 1 FROM tg_group_activity WHERE chat_id = ? AND user_id = ?').bind(g.chat_id, viewer.id).first());
		}
	}
	return true;
}

/** One event as the apps show it. */
export async function eventView(env, ev, viewer, lang = langOf(viewer)) {
	const going = await goingIds(env, ev.id);
	const host = await getUser(env, ev.hostId).catch(() => null);
	const { displayName } = await import('./user.js');
	const { startLink } = await import('../lib/links.js');
	return {
		id: ev.id,
		title: ev.title,
		activity: ev.activity,
		emoji: ACTIVITIES[ev.activity]?.emoji || '📅',
		activityLabel: t(lang, `ev_act_${ev.activity}`),
		place: { kind: ev.placeKind, roomId: ev.roomId, name: await placeName(env, ev, lang) },
		type: ev.type,
		startsAt: ev.startsAt,
		repeat: ev.repeat,
		status: ev.status,
		isPrivate: ev.isPrivate,
		going: going.length,
		youGoing: going.includes(viewer?.id),
		host: host ? displayName(host, lang) : t(lang, 'identity_anon'),
		isHost: ev.hostId === viewer?.id,
		link: startLink(`ev_${ev.id}`),
		featured: ev.featured,
		prize: ev.prize,
		prizeStatus: ev.prizeStatus,
		prizeWinner: ev.prizeWinner ? await nameOf(env, ev.prizeWinner, lang) : null,
		canGivePrize: ev.hostId === viewer?.id && ev.prizeStatus === 'held' && ['live', 'done'].includes(ev.status),
		goingNames: ev.hostId === viewer?.id && ev.prizeStatus === 'held' ? await Promise.all((await goingIds(env, ev.id)).filter((u) => u !== ev.hostId).slice(0, 10).map((u) => nameOf(env, u, lang))) : [],
	};
}

async function nameOf(env, userId, lang) {
	const u = await getUser(env, userId).catch(() => null);
	const { displayName } = await import('./user.js');
	return u ? displayName(u, lang) : t(lang, 'identity_anon');
}

/** Upcoming and live events this person may see (the next 7 days), soonest first. */
export async function listEvents(env, viewer, { now = Date.now(), days = 7, roomId = null } = {}) {
	const { results } = await env.DB.prepare(
		`SELECT * FROM events WHERE status IN ('scheduled', 'live') AND starts_at < ? ${roomId ? 'AND room_id = ?' : ''} ORDER BY starts_at LIMIT 150`,
	)
		.bind(now + days * DAY_MS, ...(roomId ? [roomId] : []))
		.all();
	const out = [];
	for (const r of results || []) {
		const ev = rowToEvent(r);
		if (await canSee(env, ev, viewer)) out.push(ev);
	}
	return out;
}

/** Events waiting for a moderator. */
export async function pendingEvents(env) {
	const { results } = await env.DB.prepare("SELECT * FROM events WHERE status = 'pending' ORDER BY starts_at LIMIT 50").all();
	return (results || []).map(rowToEvent);
}

export async function upcomingOf(env, userId) {
	const { results } = await env.DB.prepare("SELECT * FROM events WHERE host_id = ? AND status IN ('pending', 'scheduled', 'live') ORDER BY starts_at").bind(userId).all();
	return (results || []).map(rowToEvent);
}

// ============================================================
// Planning, RSVPs, cancelling, review
// ============================================================

export function cleanTitle(s) {
	return String(s || '')
		.replace(/<[^>]*>?/gm, '')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, TITLE_MAX);
}
export function defaultTitle(activity, lang) {
	return t(lang, `ev_default_title_${activity}`);
}

/**
 * Plans an event. { title, activity, place (a key from placesFor), startsAt (ms), repeat, isPrivate }.
 * @returns {{ok: true, event, status} | {ok: false, error, message}}
 */
export async function createEvent(env, user, input = {}, token = env.BOT_TOKEN, now = Date.now()) {
	const lang = langOf(user);
	if (!user?.profile?.setupCompleted || user.groupOnly) return fail('profile', t(lang, 'ev_err_profile'));
	const activity = ACTIVITIES[input.activity] ? input.activity : 'hangout';
	const title = cleanTitle(input.title) || defaultTitle(activity, lang);
	if (title.length < TITLE_MIN) return fail('title', t(lang, 'ev_err_title', { min: TITLE_MIN, max: TITLE_MAX }));
	const startsAt = Math.floor(Number(input.startsAt) / 60000) * 60000; // whole minutes, never later than asked
	if (!startsAt || startsAt < now + MIN_AHEAD_MS - 60000) return fail('time', t(lang, 'ev_err_too_soon'));
	if (startsAt > now + MAX_AHEAD_MS) return fail('time', t(lang, 'ev_err_too_far'));
	const repeat = REPEATS.includes(input.repeat) ? input.repeat : 'none';

	const place = (await placesFor(env, user, lang)).find((p) => p.key === input.place);
	if (!place) return fail('place', t(lang, 'ev_err_place'));
	if (!isStaff(user)) {
		const series = new Set((await upcomingOf(env, user.id)).map((e) => e.seriesId || e.id));
		if (series.size >= MAX_UPCOMING) return fail('limit', t(lang, 'ev_err_limit', { max: MAX_UPCOMING }));
	}

	const id = `ev_${now.toString(36)}${Math.random().toString(36).slice(2, 7)}`;
	const status = place.review ? 'pending' : 'scheduled';
	const adult = place.adult ?? isAdultUser(user) === true;
	await env.DB.prepare(
		`INSERT INTO events (id, series_id, host_id, title, activity, place_kind, room_id, type, starts_at, repeat, status, is_private, adult, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	)
		.bind(id, repeat === 'none' ? null : id, user.id, title, activity, place.kind, place.roomId, place.type, startsAt, repeat, status, place.kind === 'party' && input.isPrivate ? 1 : 0, adult ? 1 : 0, now)
		.run();
	await env.DB.prepare('INSERT OR IGNORE INTO event_rsvps (event_id, user_id, created_at) VALUES (?, ?, ?)').bind(id, user.id, now).run();
	const ev = await getEvent(env, id);
	if (status === 'pending') await notifyStaffForReview(env, ev, token);
	else await tellFriends(env, user.id, ev, 'host', token);
	return { ok: true, event: ev, status };
}

/** I'm going (true) or not (false). */
export async function setRsvp(env, user, id, going, now = Date.now()) {
	const lang = langOf(user);
	const ev = await getEvent(env, id);
	if (!ev || !['scheduled', 'live'].includes(ev.status) || !(await canSee(env, ev, user))) return fail('gone', t(lang, 'ev_err_gone'));
	if (!going && ev.hostId === user.id) return fail('host', t(lang, 'ev_err_host_going'));
	if (going) {
		const res = await env.DB.prepare('INSERT OR IGNORE INTO event_rsvps (event_id, user_id, created_at) VALUES (?, ?, ?)').bind(ev.id, user.id, now).run();
		if (res.meta?.changes) await tellFriends(env, user.id, ev, 'going');
	}
	else await env.DB.prepare('DELETE FROM event_rsvps WHERE event_id = ? AND user_id = ?').bind(ev.id, user.id).run();
	return { ok: true, event: ev, going: (await goingIds(env, ev.id)).length };
}

/** An invite link to a private party adds you to its list. */
export async function acceptInvite(env, user, id, now = Date.now()) {
	const ev = await getEvent(env, id);
	if (!ev || !ev.isPrivate || !['scheduled', 'live'].includes(ev.status)) return;
	await env.DB.prepare('INSERT OR IGNORE INTO event_rsvps (event_id, user_id, created_at) VALUES (?, ?, ?)').bind(ev.id, user.id, now).run();
}

/** The host (or staff) cancels this date, or (series) every coming date. */
export async function cancelEvent(env, user, id, { series = false } = {}, token = env.BOT_TOKEN) {
	const lang = langOf(user);
	const ev = await getEvent(env, id);
	if (!ev || !['pending', 'scheduled', 'live'].includes(ev.status)) return fail('gone', t(lang, 'ev_err_gone'));
	if (ev.hostId !== user.id && !isStaff(user)) return fail('host_only', t(lang, 'ev_err_host_only'));
	const ids =
		series && ev.seriesId
			? ((await env.DB.prepare("SELECT id FROM events WHERE series_id = ? AND status IN ('pending', 'scheduled', 'live')").bind(ev.seriesId).all()).results || []).map((r) => r.id)
			: [ev.id];
	for (const eid of ids) {
		await env.DB.prepare("UPDATE events SET status = 'cancelled' WHERE id = ?").bind(eid).run();
		await refundPrize(env, eid);
		for (const uid of await goingIds(env, eid)) {
			if (uid === user.id) continue;
			const u = await getUser(env, uid).catch(() => null);
			if (!u) continue;
			const l = langOf(u);
			await sendMessageHTML(uid, t(l, 'ev_msg_cancelled', { title: esc(ev.title), when: whenLabel(ev.startsAt, u, l) }), token).catch(() => {});
		}
	}
	return { ok: true, cancelled: ids.length };
}

function reviewCard(ev, hostName, placeLabel, pendingCount) {
	const txt =
		`🛡️ <b>Event waiting for review</b> (${pendingCount} in queue)\n` +
		`──────────────────────\n` +
		`👤 <b>${esc(hostName)}</b> · ${ev.adult ? '18+' : '13–17'} · ${ev.type === 'nsfw' ? '🔞 NSFW' : '🟢 SFW'}\n` +
		`📍 ${esc(placeLabel)} · ${ACTIVITIES[ev.activity]?.emoji || ''} ${ev.activity}\n` +
		`🕐 ${new Date(ev.startsAt).toISOString().slice(0, 16).replace('T', ' ')} UTC${ev.repeat !== 'none' ? ` · repeats ${ev.repeat}` : ''}\n\n` +
		`<i>"${esc(ev.title)}"</i>`;
	const buttons = [
		[
			{ text: '✅ Approve', callback_data: `ev_mod_ok_${ev.id}` },
			{ text: '🗑 Reject', callback_data: `ev_mod_no_${ev.id}` },
		],
	];
	return { txt, buttons };
}

async function notifyStaffForReview(env, ev, token) {
	try {
		const { getModUserIds } = await import('../lib/db.js');
		const staff = new Set((await getModUserIds(env)).map(String));
		if (env.ADMIN_ID) staff.add(env.ADMIN_ID.toString());
		const host = await getUser(env, ev.hostId);
		const { displayName } = await import('./user.js');
		const { txt, buttons } = reviewCard(ev, host ? displayName(host, 'en') : '?', await placeName(env, ev, 'en'), (await pendingEvents(env)).length);
		for (const id of staff) await sendMessageHTML(id, txt, token, { reply_markup: { inline_keyboard: buttons } }).catch(() => {});
	} catch (e) {
		console.error('[EVENT-REVIEW-NOTIFY]', e);
	}
}

export async function reviewEvent(env, id, approve, token = env.BOT_TOKEN) {
	const ev = await getEvent(env, id);
	if (!ev || ev.status !== 'pending') return null;
	await env.DB.prepare('UPDATE events SET status = ? WHERE id = ?').bind(approve ? 'scheduled' : 'rejected', ev.id).run();
	if (approve) await tellFriends(env, ev.hostId, { ...ev, status: 'scheduled' }, 'host', token);
	const host = await getUser(env, ev.hostId).catch(() => null);
	if (host) {
		const l = langOf(host);
		await sendMessageHTML(ev.hostId, t(l, approve ? 'ev_msg_approved' : 'ev_msg_rejected', { title: esc(ev.title), when: whenLabel(ev.startsAt, host, l) }), token, {
			reply_markup: approve ? { inline_keyboard: [[{ text: t(l, 'btn_ev_open'), callback_data: `ev_view_${ev.id}` }]] } : undefined,
		}).catch(() => {});
	}
	return { ...ev, status: approve ? 'scheduled' : 'rejected' };
}

async function tellFriends(env, userId, ev, kind, token = env.BOT_TOKEN) {
	const { notifyEventFriends } = await import('./friends.js');
	await notifyEventFriends(env, userId, ev, kind, token).catch((e) => console.error('[EVENT-FRIENDS]', e?.message || e));
}

// ============================================================
// Tonight: one line a day in busy rooms
// ============================================================

export const TONIGHT_AHEAD_MS = 12 * 3600 * 1000;
export const TONIGHT_EVERY_MS = 20 * 3600 * 1000;
export const TONIGHT_MIN_PEOPLE = 3;

/**
 * Busy lobbies (TONIGHT_MIN_PEOPLE people or more) hear once every 20 hours
 * what's planned in the next 12 hours, with "I'm going" buttons. Each person
 * only sees events they may see; nothing is sent if nothing fits.
 */
export async function tonightTick(env, token = env.BOT_TOKEN, now = Date.now()) {
	const { results: upcoming } = await env.DB.prepare(
		"SELECT * FROM events WHERE status = 'scheduled' AND is_private = 0 AND starts_at > ? AND starts_at <= ? ORDER BY starts_at LIMIT 20",
	)
		.bind(now + REMIND_BEFORE_MS, now + TONIGHT_AHEAD_MS)
		.all();
	if (!upcoming?.length) return 0;
	const evs = upcoming.map(rowToEvent);
	const { PERMANENT_LOBBIES } = await import('../config/lobbies.js');
	let rooms = 0;
	for (const lobby of PERMANENT_LOBBIES) {
		if (/_jail/.test(lobby.id) || lobby.staffOnly) continue;
		const key = `ev_tonight:${lobby.id}`;
		if (await env.DB.prepare('SELECT 1 FROM cooldowns WHERE key = ? AND expires_at > ?').bind(key, now).first()) continue;
		const { results: members } = await env.DB.prepare(
			'SELECT rm.user_id FROM room_members rm WHERE rm.room_id = ? AND rm.user_id NOT IN (SELECT user_id FROM bots)',
		)
			.bind(lobby.id)
			.all();
		if ((members || []).length < TONIGHT_MIN_PEOPLE) continue;
		let reached = 0;
		for (const m of members) {
			const u = await getUser(env, m.user_id).catch(() => null);
			if (!u) continue;
			const mine = [];
			for (const ev of evs) {
				if (mine.length >= 3 || ev.hostId === u.id) continue;
				if (await env.DB.prepare('SELECT 1 FROM event_rsvps WHERE event_id = ? AND user_id = ?').bind(ev.id, u.id).first()) continue;
				if (await canSee(env, ev, u)) mine.push(ev);
			}
			if (!mine.length) continue;
			const l = langOf(u);
			const lines = [];
			for (const ev of mine) lines.push(`${clock(ev.startsAt, u.tzOffset ?? 0)}${u.tzOffset == null ? ' UTC' : ''} ${ACTIVITIES[ev.activity]?.emoji || '📅'} <b>${esc(ev.title)}</b> · ${esc(await placeName(env, ev, l))}`);
			await sendMessageHTML(u.id, `${t(l, 'ev_tonight_title')}\n${lines.join('\n')}`, token, {
				disable_notification: true,
				reply_markup: {
					inline_keyboard: [
						...mine.map((ev) => [{ text: `✅ ${t(l, 'btn_ev_going')}: ${ev.title.slice(0, 24)}`, callback_data: `ev_going_${ev.id}` }]),
						[{ text: t(l, 'btn_ev_all'), callback_data: 'ev_list' }],
					],
				},
				_meta: { kind: 'system', room_event: 'events_tonight', room_id: lobby.id, room_type: lobby.type },
			}).catch(() => {});
			reached++;
		}
		if (reached) {
			await env.DB.prepare('INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES (?, ?)').bind(key, now + TONIGHT_EVERY_MS).run();
			rooms++;
		}
	}
	return rooms;
}

// ============================================================
// The clock: reminders, starting, repeats (every minute, handlers/update.js)
// ============================================================

async function tell(env, ev, uids, key, token, extra = {}) {
	for (const uid of uids) {
		const u = await getUser(env, uid).catch(() => null);
		if (!u || u.isBot) continue;
		const l = langOf(u);
		await sendMessageHTML(uid, t(l, key, { title: esc(ev.title), emoji: ACTIVITIES[ev.activity]?.emoji || '📅', place: esc(await placeName(env, ev, l)), ...extra }), token, {
			reply_markup: { inline_keyboard: [[{ text: t(l, 'btn_ev_join'), callback_data: `ev_go_${ev.id}` }]] },
		}).catch(() => {});
	}
}

/** People in the event's room hear it's starting (not for a new party room: nobody is there yet). */
async function announceInRoom(env, ev, token) {
	if (!ev.roomId || ev.placeKind === 'party') return;
	const host = await getUser(env, ev.hostId).catch(() => null);
	const { displayName } = await import('./user.js');
	const { results } = await env.DB.prepare('SELECT rm.user_id, u.bot_lang FROM room_members rm JOIN users u ON u.id = rm.user_id WHERE rm.room_id = ? AND rm.user_id NOT IN (SELECT user_id FROM bots)').bind(ev.roomId).all();
	for (const m of results || []) {
		if (m.user_id === ev.hostId) continue;
		const l = m.bot_lang || 'en';
		await sendMessageHTML(
			m.user_id,
			t(l, 'ev_room_starting', { emoji: ACTIVITIES[ev.activity]?.emoji || '📅', title: esc(ev.title), host: esc(host ? displayName(host, l) : '?') }),
			token,
			{
				reply_markup: { inline_keyboard: [[{ text: t(l, ev.activity === 'hangout' ? 'btn_ev_im_here' : 'btn_ev_play'), callback_data: `ev_go_${ev.id}` }]] },
				_meta: { kind: 'system', room_event: 'event', room_id: ev.roomId, room_type: ev.type },
			},
		).catch(() => {});
	}
}

async function makePartyRoom(env, ev, now) {
	const host = await getUser(env, ev.hostId);
	if (!host) return null;
	const { createPartyRoom } = await import('./groups.js');
	const mins = Math.max(1, Math.ceil((ev.startsAt - now) / 60000));
	const { partyId, meta } = await createPartyRoom(env, ev.hostId, host.botId, ev.title, ev.type, mins);
	meta.isPrivate = ev.isPrivate;
	await saveRoom(env, partyId, meta);
	await env.DB.prepare('UPDATE events SET room_id = ? WHERE id = ?').bind(partyId, ev.id).run();
	return partyId;
}

async function scheduleNext(env, ev, now) {
	const step = ev.repeat === 'daily' ? DAY_MS : ev.repeat === 'weekly' ? 7 * DAY_MS : 0;
	if (!step) return;
	let next = ev.startsAt + step;
	while (next < now + MIN_AHEAD_MS) next += step;
	const id = `ev_${now.toString(36)}${Math.random().toString(36).slice(2, 7)}`;
	await env.DB.prepare(
		`INSERT INTO events (id, series_id, host_id, title, activity, place_kind, room_id, type, starts_at, repeat, status, is_private, adult, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, ?, ?)`,
	)
		.bind(id, ev.seriesId || ev.id, ev.hostId, ev.title, ev.activity, ev.placeKind, ev.placeKind === 'party' ? null : ev.roomId, ev.type, next, ev.repeat, ev.isPrivate ? 1 : 0, ev.adult ? 1 : 0, now)
		.run();
	await env.DB.prepare('INSERT OR IGNORE INTO event_rsvps (event_id, user_id, created_at) VALUES (?, ?, ?)').bind(id, ev.hostId, now).run();
}

export async function eventsTick(env, token = env.BOT_TOKEN, now = Date.now()) {
	// 15 minutes before: the party room is made, and people going are reminded.
	const { results: soon } = await env.DB.prepare("SELECT * FROM events WHERE status = 'scheduled' AND reminded = 0 AND starts_at <= ? LIMIT 20").bind(now + REMIND_BEFORE_MS).all();
	for (const r of soon || []) {
		const ev = rowToEvent(r);
		await env.DB.prepare('UPDATE events SET reminded = 1 WHERE id = ?').bind(ev.id).run();
		if (ev.placeKind === 'party' && !ev.roomId) ev.roomId = await makePartyRoom(env, ev, now).catch((e) => (console.error('[EVENT-PARTY]', e), null));
		if (ev.startsAt > now) await tell(env, ev, await goingIds(env, ev.id), 'ev_msg_soon', token, { mins: Math.max(1, Math.round((ev.startsAt - now) / 60000)) });
	}

	// Starting now.
	const { results: due } = await env.DB.prepare("SELECT * FROM events WHERE status = 'scheduled' AND starts_at <= ? LIMIT 20").bind(now).all();
	for (const r of due || []) {
		const ev = rowToEvent(r);
		if (ev.placeKind === 'party' && !ev.roomId) ev.roomId = await makePartyRoom(env, ev, now).catch(() => null);
		await env.DB.prepare("UPDATE events SET status = 'live', reminded = 1 WHERE id = ?").bind(ev.id).run();
		if (ev.placeKind === 'party' && ev.roomId) {
			// Open the party now (core/groups.js would only tell its own RSVP list).
			const meta = await getRoom(env, ev.roomId).catch(() => null);
			if (meta && meta.status === 'scheduled') {
				meta.status = 'live';
				meta.lastActivityTs = now;
				await saveRoom(env, ev.roomId, meta);
			}
		}
		await tell(env, ev, await goingIds(env, ev.id), 'ev_msg_starting', token);
		await announceInRoom(env, ev, token).catch((e) => console.error('[EVENT-ANNOUNCE]', e));
		await scheduleNext(env, ev, now).catch((e) => console.error('[EVENT-REPEAT]', e));
	}

	await tonightTick(env, token, now).catch((e) => console.error('[EVENTS-TONIGHT]', e));

	// Prizes nobody was given a day after the event go back to the host.
	const { results: unclaimed } = await env.DB.prepare("SELECT id FROM events WHERE prize_status = 'held' AND status IN ('done', 'cancelled', 'expired', 'rejected') AND starts_at < ? LIMIT 20")
		.bind(now - LIVE_FOR_MS - PRIZE_GRACE_MS)
		.all();
	for (const r of unclaimed || []) await refundPrize(env, r.id, token);

	// Over after a few hours; plans nobody reviewed in time lapse.
	await env.DB.prepare("UPDATE events SET status = 'done' WHERE status = 'live' AND starts_at < ?").bind(now - LIVE_FOR_MS).run();
	const { results: lapsed } = await env.DB.prepare("SELECT * FROM events WHERE status = 'pending' AND starts_at <= ? LIMIT 20").bind(now).all();
	for (const r of lapsed || []) {
		const ev = rowToEvent(r);
		await env.DB.prepare("UPDATE events SET status = 'expired' WHERE id = ?").bind(ev.id).run();
		const host = await getUser(env, ev.hostId).catch(() => null);
		if (host) await sendMessageHTML(ev.hostId, t(langOf(host), 'ev_msg_expired', { title: esc(ev.title) }), token).catch(() => {});
	}
}

// ============================================================
// Featured events and prizes (paid with coins: core/wallet.js)
// ============================================================

export const PRIZE_AMOUNTS = [100, 250, 500, 1000];
export const PRIZE_GRACE_MS = 24 * 3600 * 1000;

/** The host pays to put the event on top of What's on, and it's announced in the big rooms now. */
export async function featureEvent(env, user, id, token = env.BOT_TOKEN, now = Date.now()) {
	const lang = langOf(user);
	const ev = await getEvent(env, id);
	if (!ev || !['scheduled', 'live'].includes(ev.status)) return fail('gone', t(lang, 'ev_err_gone'));
	if (ev.hostId !== user.id) return fail('host_only', t(lang, 'ev_err_host_only'));
	if (ev.isPrivate) return fail('private', t(lang, 'ev_err_feature_private'));
	if (ev.featured) return fail('done', t(lang, 'ev_err_featured_already'));
	const { FEATURE_EVENT_PRICE } = await import('./shop.js');
	const { debit, sync } = await import('./wallet.js');
	const claim = await env.DB.prepare('UPDATE events SET featured = 1 WHERE id = ? AND featured = 0').bind(ev.id).run();
	if (!claim.meta?.changes) return fail('done', t(lang, 'ev_err_featured_already'));
	if ((await debit(env, user.id, FEATURE_EVENT_PRICE, 'shop_feature_event', ev.id)) === null) {
		await env.DB.prepare('UPDATE events SET featured = 0 WHERE id = ?').bind(ev.id).run();
		return fail('coins', t(lang, 'err_low_coins', { amount: FEATURE_EVENT_PRICE }));
	}
	await trackEconomy(env, FEATURE_EVENT_PRICE, 'sink').catch(() => {});
	await sync(env, user);
	await announceFeatured(env, { ...ev, featured: true }, token).catch((e) => console.error('[EVENT-FEATURE]', e));
	return { ok: true };
}

async function announceFeatured(env, ev, token) {
	for (const room of ['global_sfw_lounge', 'global_nsfw_den', 'lobby_teens_sfw']) {
		const { results } = await env.DB.prepare('SELECT user_id FROM room_members WHERE room_id = ? AND user_id NOT IN (SELECT user_id FROM bots)').bind(room).all();
		for (const m of results || []) {
			if (m.user_id === ev.hostId) continue;
			const u = await getUser(env, m.user_id).catch(() => null);
			if (!u || !(await canSee(env, ev, u))) continue;
			const l = langOf(u);
			await sendMessageHTML(
				u.id,
				t(l, 'ev_featured_announce', {
					emoji: ACTIVITIES[ev.activity]?.emoji || '📅',
					title: esc(ev.title),
					when: ev.status === 'live' ? t(l, 'ev_rel_now') : whenLabel(ev.startsAt, u, l),
					place: esc(await placeName(env, ev, l)),
					prize: ev.prize ? t(l, 'ev_prize_line', { amount: ev.prize }) : '',
				}),
				token,
				{
					disable_notification: true,
					reply_markup: { inline_keyboard: [[{ text: t(l, 'btn_ev_going'), callback_data: `ev_going_${ev.id}` }, { text: t(l, 'btn_ev_open'), callback_data: `ev_view_${ev.id}` }]] },
					_meta: { kind: 'system', room_event: 'event_featured', room_id: room },
				},
			).catch(() => {});
		}
	}
}

/** The host puts coins up as a prize; PureTalk holds them until the host gives them to someone who came. */
export async function addPrize(env, user, id, amount) {
	const lang = langOf(user);
	const ev = await getEvent(env, id);
	if (!ev || !['scheduled', 'live'].includes(ev.status)) return fail('gone', t(lang, 'ev_err_gone'));
	if (ev.hostId !== user.id) return fail('host_only', t(lang, 'ev_err_host_only'));
	if (!PRIZE_AMOUNTS.includes(Number(amount))) return fail('amount', '❌');
	if (ev.prizeStatus && ev.prizeStatus !== 'held') return fail('done', t(lang, 'ev_err_prize_done'));
	const { debit, sync } = await import('./wallet.js');
	if ((await debit(env, user.id, Number(amount), 'event_prize_hold', ev.id)) === null) return fail('coins', t(lang, 'err_low_coins', { amount }));
	await env.DB.prepare("UPDATE events SET prize = prize + ?, prize_status = 'held' WHERE id = ?").bind(Number(amount), ev.id).run();
	await sync(env, user);
	return { ok: true, prize: ev.prize + Number(amount) };
}

/** The host gives the held prize to one of the people going (by their place in the list). */
export async function givePrize(env, user, id, index, token = env.BOT_TOKEN) {
	const lang = langOf(user);
	const ev = await getEvent(env, id);
	if (!ev) return fail('gone', t(lang, 'ev_err_gone'));
	if (ev.hostId !== user.id) return fail('host_only', t(lang, 'ev_err_host_only'));
	if (!['live', 'done'].includes(ev.status)) return fail('not_yet', t(lang, 'ev_err_prize_not_yet'));
	const winners = (await goingIds(env, ev.id)).filter((u) => u !== ev.hostId);
	const winner = winners[Number(index)];
	if (!winner) return fail('who', t(lang, 'ev_err_prize_who'));
	// Claim first, so the prize can only be given once.
	const claim = await env.DB.prepare("UPDATE events SET prize_status = 'given', prize_winner = ? WHERE id = ? AND prize_status = 'held'").bind(winner, ev.id).run();
	if (!claim.meta?.changes) return fail('done', t(lang, 'ev_err_prize_done'));
	const { credit } = await import('./wallet.js');
	await credit(env, winner, ev.prize, 'event_prize_won', ev.id);
	const winnerName = await nameOf(env, winner, lang);
	for (const uid of await goingIds(env, ev.id)) {
		const u = await getUser(env, uid).catch(() => null);
		if (!u) continue;
		const l = langOf(u);
		const key = uid === winner ? 'ev_prize_you_won' : 'ev_prize_given';
		await sendMessageHTML(uid, t(l, key, { title: esc(ev.title), amount: ev.prize, name: esc(await nameOf(env, winner, l)) }), token).catch(() => {});
	}
	return { ok: true, winner: winnerName, amount: ev.prize };
}

async function refundPrize(env, id, token = env.BOT_TOKEN) {
	const ev = await getEvent(env, id);
	if (!ev || ev.prizeStatus !== 'held' || !ev.prize) return;
	const claim = await env.DB.prepare("UPDATE events SET prize_status = 'refunded' WHERE id = ? AND prize_status = 'held'").bind(id).run();
	if (!claim.meta?.changes) return;
	const { credit } = await import('./wallet.js');
	await credit(env, ev.hostId, ev.prize, 'event_prize_refund', ev.id);
	const host = await getUser(env, ev.hostId).catch(() => null);
	if (host) await sendMessageHTML(ev.hostId, t(langOf(host), 'ev_prize_refunded', { title: esc(ev.title), amount: ev.prize }), token).catch(() => {});
}

// ============================================================
// Going: into the room, and the game's lobby
// ============================================================

/**
 * What "Join" does: the action that puts this person in the room, then (for a
 * game, once they're in) the one that opens the game's lobby or sits them at it.
 */
export async function goActions(env, ev) {
	const join = joinAction(ev);
	if (!join) return [];
	const room = ev.roomId;
	if (ev.activity === 'werewolf') {
		const { getWwGame } = await import('../games/werewolf.js');
		const g = await getWwGame(env.DB, room).catch(() => null);
		return [join, g && g.status === 'lobby' ? `ww_join_${room}` : g && g.status !== 'ended' ? null : `ww_init_${ev.type === 'nsfw' ? 'nsfw' : 'sfw'}_${room}`].filter(Boolean);
	}
	if (ev.activity === 'poker') {
		const { getPokerTable } = await import('../lib/db/poker.js');
		const table = await getPokerTable(env.DB, room).catch(() => null);
		return [join, table ? `poker_join_${room}` : `poker_init_${room}`];
	}
	if (ev.activity === 'masquerade') {
		const { getMasqGame } = await import('../lib/db/masquerade.js');
		const g = await getMasqGame(env.DB, room).catch(() => null);
		return [join, g && g.status === 'lobby' ? `masq_join_${room}` : g && g.status !== 'ended' ? null : `masq_init_${room}`].filter(Boolean);
	}
	return [join];
}

/** Runs "Join" for this person. transport: how they're talking to us ('telegram' or 'web'). */
export async function goToEvent(env, user, id, ctx, transport) {
	const lang = langOf(user);
	const ev = await getEvent(env, id);
	if (!ev || !(await canSee(env, ev, user)) || !['scheduled', 'live'].includes(ev.status)) return fail('gone', t(lang, 'ev_err_gone'));
	if (ev.status !== 'live' || !ev.roomId) return fail('not_yet', t(lang, 'ev_err_not_yet', { when: whenLabel(ev.startsAt, user, lang) }));
	const [join, game] = await goActions(env, ev);
	const { dispatchCallback } = await import('../handlers/api/dispatch.js');
	const fresh = await getUser(env, user.id);
	if (fresh.groupId !== ev.roomId) await dispatchCallback(env, user.id, join, ctx, { transport });
	await env.DB.prepare('INSERT OR IGNORE INTO event_rsvps (event_id, user_id, created_at) VALUES (?, ?, ?)').bind(ev.id, user.id, Date.now()).run();
	const after = await getUser(env, user.id);
	if (game && after.groupId === ev.roomId) await dispatchCallback(env, user.id, game, ctx, { transport });
	return { ok: true, joined: after.groupId === ev.roomId, event: ev };
}
