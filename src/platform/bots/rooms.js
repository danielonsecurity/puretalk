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
import { getBot } from './index.js';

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
		if (lobby.canAccess && !lobby.canAccess(user)) return { ok: false, error: 'no_access' };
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
