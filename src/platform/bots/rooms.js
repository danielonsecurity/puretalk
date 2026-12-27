// src/platform/bots/rooms.js
//
// Bots can sit in several rooms at once (people stay one room at a time). The
// rooms a bot is in are its room_members rows; users.group_id is just its first
// room. A bot joins or leaves one room without leaving the others, and says
// which room each message is for (send frame { room }); what it receives
// carries the room (meta.room_id, meta.room_type).
//
//   action bot_join_<room id>    join (permanent lobbies and live parties)
//   action bot_leave_<room id>   leave that room only

import { getUser, saveUser, getRoom, saveRoom, getRoomRoster, joinRoom, leaveRoom } from '../../lib/db.js';
import { botCanAccess, getBot } from './index.js';

export async function isBot(env, userId) {
	return !!(await getBot(env, userId));
}

/** The rooms a bot is in. */
export async function botRooms(env, botId) {
	const { results } = await env.DB.prepare('SELECT room_id FROM room_members WHERE user_id = ? ORDER BY joined_at').bind(String(botId)).all();
	return (results || []).map((r) => r.room_id);
}

export async function isInRoom(env, userId, roomId) {
	return !!(await env.DB.prepare('SELECT 1 FROM room_members WHERE user_id = ? AND room_id = ?').bind(String(userId), String(roomId)).first());
}

/**
 * Joins `roomId` in addition to the bot's other rooms. Returns { ok } or { ok: false, error }.
 * home: this is the room the bot itself asked for (its program's room): it becomes the bot's
 * current room, where messages without a room go. Rooms others put it in (a Telegram group's
 * admins) don't move it.
 */
export async function botJoin(env, botId, roomId, { home = false } = {}) {
	botId = String(botId);
	if (!(await isBot(env, botId))) return { ok: false, error: 'not_a_bot' };
	const user = await getUser(env, botId);
	if (!user) return { ok: false, error: 'no_user' };
	// A jailed bot stays in its jail room like anyone else. (Letting it join here would only last
	// until its next message, when enforceJail moves it back and drops all its rooms.) Once it
	// is released its state changes and it rejoins its rooms itself.
	const { getJailSentence } = await import('../../lib/db.js');
	if (await getJailSentence(env, botId)) return { ok: false, error: 'jailed' };
	if (await isInRoom(env, botId, roomId)) {
		if (home && user.groupId !== roomId) {
			user.groupId = roomId;
			user.state = 'in_group';
			await saveUser(env, botId, user);
		}
		return { ok: true, already: true };
	}

	const { PERMANENT_LOBBIES } = await import('../../config/lobbies.js');
	const lobby = PERMANENT_LOBBIES.find((l) => l.id === roomId);
	let meta = await getRoom(env, roomId);
	if (lobby) {
		if (!(await botCanAccess(env, lobby, user)) && !(await goesEverywhere(env, botId, roomId))) return { ok: false, error: 'no_access' };
		if (!meta) {
			meta = { topic: lobby.name_key, type: lobby.type, isLobby: true, createdAt: Date.now(), lastActivityTs: Date.now() };
			await saveRoom(env, roomId, meta);
		}
	} else if (meta?.isTgGroup) {
		const { checkJoin } = await import('../telegram-groups/index.js');
		const ok = await checkJoin(env, user, roomId);
		if (!ok.ok) return { ok: false, error: 'not_allowed', message: ok.message };
	} else if (!meta?.isParty || meta.status === 'scheduled') {
		return { ok: false, error: 'not_joinable' }; // lobbies, live parties and Telegram groups' rooms
	}
	// (A Telegram group's room has its own rules, checked above: its admins chose the bot.)
	if (!meta?.isTgGroup && (meta.type || lobby?.type) === 'nsfw' && !user.profile?.nsfwEnabled) return { ok: false, error: 'nsfw_off' };
	if ((meta.blacklisted || []).includes(botId)) return { ok: false, error: 'banned' };

	const roster = await joinRoom(env, roomId, botId, user.profile?.botLang || 'en', { keepOthers: true });
	if (!user.groupId || home) {
		user.groupId = roomId;
		user.state = 'in_group';
		await saveUser(env, botId, user);
	}
	// The room sees it arrive, like anyone else.
	const { announceJoinToGroup } = await import('../../core/groups.js');
	await announceJoinToGroup(env, roomId, user, roster || (await getRoomRoster(env, roomId)), meta, env.BOT_TOKEN, botId).catch(() => {});
	// Its own room: it gets the room's welcome card, like a person joining (bots read it as their start).
	if (home) {
		const { announceJoin } = await import('../../ui/chat.js');
		await announceJoin(botId, user, roster || (await getRoomRoster(env, roomId)), meta, env.BOT_TOKEN).catch(() => {});
	}
	return { ok: true };
}

// ---------------------------------------------------------------------------
// Bots in every room (/boteverywhere, bots.everywhere)
// ---------------------------------------------------------------------------

/** The jails are never "every room": a bot goes there only when jailed. */
export const JAIL_ROOMS = new Set(['sfw_jail', 'nsfw_jail']);

/** May this bot enter `roomId` past its entry rule (interests, region, gender, teens)? */
export async function goesEverywhere(env, botId, roomId) {
	if (JAIL_ROOMS.has(roomId)) return false;
	return !!(await getBot(env, botId))?.everywhere;
}

/**
 * Cron: bots an admin put in every room join each permanent room and each connected
 * Telegram group they aren't in yet, while their program runs (so one taken out for being
 * gone isn't put straight back). Not the jails; NSFW rooms only with NSFW on; groups only
 * where bots are on and the group hasn't removed (banned) it. Live parties are other people's
 * events: not those. Returns how many rooms were joined.
 */
export async function placeEverywhereBots(env, { botId = null, now = Date.now() } = {}) {
	const { BEAT_WRITE_MS } = await import('./index.js');
	const { results: bots } = await env.DB.prepare(
		"SELECT user_id FROM bots WHERE everywhere = 1 AND kind = 'external' AND last_seen > ? AND (? IS NULL OR user_id = ?)",
	)
		.bind(now - 3 * BEAT_WRITE_MS, botId, botId)
		.all();
	if (!bots?.length) return 0;
	const { PERMANENT_LOBBIES } = await import('../../config/lobbies.js');
	let joined = 0;
	for (const { user_id } of bots) {
		const user = await getUser(env, user_id);
		if (!user) continue;
		const have = new Set(await botRooms(env, user_id));
		const { results: groups } = await env.DB.prepare(
			`SELECT g.room_id FROM tg_groups g WHERE g.status = 'active' AND g.bots_allowed = 1
			   AND NOT EXISTS (SELECT 1 FROM tg_group_bans x WHERE x.room_id = g.room_id AND x.user_id = ?)`,
		)
			.bind(user_id)
			.all();
		const want = [
			...PERMANENT_LOBBIES.filter((l) => !JAIL_ROOMS.has(l.id) && (l.type !== 'nsfw' || user.profile?.nsfwEnabled)).map((l) => l.id),
			...(groups || []).map((g) => g.room_id),
		];
		for (const roomId of want) {
			if (have.has(roomId)) continue;
			const res = await botJoin(env, user_id, roomId).catch(() => ({ ok: false }));
			if (res.ok && !res.already) joined++;
		}
	}
	return joined;
}

/**
 * Cron: a bot a group's admins switched on is in that group's room while its program runs,
 * whatever rooms the program itself asks for. So one that was away comes back by itself.
 */
export async function placeGroupBots(env, now = Date.now()) {
	const { BEAT_WRITE_MS } = await import('./index.js');
	const { results } = await env.DB.prepare(
		`SELECT gb.bot_id, gb.room_id FROM tg_group_bots gb
		 JOIN bots b ON b.user_id = gb.bot_id AND b.kind = 'external' AND b.last_seen > ?
		 JOIN tg_groups g ON g.room_id = gb.room_id AND g.status = 'active' AND g.bots_allowed = 1
		 WHERE NOT EXISTS (SELECT 1 FROM room_members rm WHERE rm.room_id = gb.room_id AND rm.user_id = gb.bot_id)
		   AND NOT EXISTS (SELECT 1 FROM tg_group_bans x WHERE x.room_id = gb.room_id AND x.user_id = gb.bot_id)
		 LIMIT 50`,
	)
		.bind(now - 3 * BEAT_WRITE_MS)
		.all();
	let joined = 0;
	for (const r of results || []) if ((await botJoin(env, r.bot_id, r.room_id).catch(() => null))?.ok) joined++;
	return joined;
}

/**
 * A bot no longer in every room leaves the rooms whose rules don't let it in (the ones it
 * was only in because of that); it stays where it is allowed anyway.
 */
export async function withdrawFromEverywhere(env, botId) {
	const { PERMANENT_LOBBIES } = await import('../../config/lobbies.js');
	const user = await getUser(env, botId);
	let left = 0;
	for (const roomId of await botRooms(env, botId)) {
		const lobby = PERMANENT_LOBBIES.find((l) => l.id === roomId);
		if (user && !JAIL_ROOMS.has(roomId) && !(await botCanAccess(env, lobby, user))) {
			await botLeave(env, botId, roomId);
			left++;
		}
	}
	const { withdrawBot } = await import('../telegram-groups/index.js');
	return left + (await withdrawBot(env, botId));
}

/** Leaves one room; the bot stays in its others. */
export async function botLeave(env, botId, roomId) {
	botId = String(botId);
	if (!(await isBot(env, botId))) return { ok: false, error: 'not_a_bot' };
	await leaveRoom(env, roomId, botId);
	const user = await getUser(env, botId);
	if (user?.groupId === roomId) {
		const rest = await botRooms(env, botId);
		user.groupId = rest[0] || null;
		user.state = rest[0] ? 'in_group' : 'idle';
		await saveUser(env, botId, user);
	}
	return { ok: true };
}
