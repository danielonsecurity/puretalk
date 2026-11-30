// src/lib/db/rooms.js
import { upsert } from '../db.js';
import { getUser } from '../../core/user.js';

export async function getRoom(env, roomId) {
	try {
		const row = await env.DB.prepare('SELECT * FROM rooms WHERE id = ?').bind(roomId).first();
		if (!row) return null;
		return {
			createdAt: row.created_at,
			hostId: row.host_id,
			type: row.type,
			topic: row.topic,
			status: row.status,
			isLobby: !!row.is_lobby,
			isParty: !!row.is_party,
			isPrivate: !!row.is_private,
			limitOverride: row.limit_override,
			startTime: row.start_time,
			lastActivityTs: row.last_activity_ts,
			lastIcebreakerTs: row.last_icebreaker_ts,
			lastVictimId: row.last_victim_id,
			// A Telegram group's room (platform/telegram-groups); its settings live in tg_groups.
			isTgGroup: String(roomId).startsWith('tg_'),
		};
	} catch (e) {
		console.error(`getRoom failed for ${roomId}:`, e);
		return null;
	}
}

export async function saveRoom(env, roomId, meta) {
	try {
		const flatRoom = {
			id: roomId,
			host_id: meta.hostId,
			type: meta.type || 'sfw',
			topic: meta.topic,
			status: meta.status || 'live',
			is_lobby: meta.isLobby ? 1 : 0,
			is_party: meta.isParty ? 1 : 0,
			is_private: meta.isPrivate ? 1 : 0,
			limit_override: meta.limitOverride,
			start_time: meta.startTime,
			last_activity_ts: meta.lastActivityTs || Date.now(),
			last_icebreaker_ts: meta.lastIcebreakerTs || 0,
			last_victim_id: meta.lastVictimId || null,
			created_at: meta.createdAt || Date.now(),
		};

		await upsert(env.DB, 'rooms', 'id', flatRoom);
	} catch (e) {
		console.error(`saveRoom failed for ${roomId}:`, e);
	}
}

export async function getRoomRoster(env, roomId) {
	try {
		const { results } = await env.DB.prepare(
			`
			SELECT rm.user_id, u.bot_lang
			FROM room_members rm
			LEFT JOIN users u ON rm.user_id = u.id
			WHERE rm.room_id = ?
			ORDER BY rm.joined_at ASC
		`,
		)
			.bind(roomId)
			.all();

		return (results || []).map((r) => `${r.user_id}|${r.bot_lang || 'en'}`);
	} catch (e) {
		console.error(`getRoomRoster failed for ${roomId}:`, e);
		return [];
	}
}

/**
 * 🎯 SYSTEM UNIFICATION: Resolves input ID to pure System UUID before joining rosters [1]
 */
/** keepOthers: a bot joining one more room (people are in one room at a time). */
export async function joinRoom(env, roomId, userId, lang = 'en', { keepOthers = false } = {}) {
	try {
		const { resolveIdentity } = await import('./users.js');
		const uuid = await resolveIdentity(env, userId);
		if (!uuid) return [];

		const randomSalt = Math.floor(Math.random() * 1000000);

		// 🛡️ DOUBLE-TAP PROTECTION: Check if they are already actively in this exact room [3]
		const roster = await getRoomRoster(env, roomId);
		const alreadyIn = roster.some((entry) => entry.split('|')[0] === uuid);
		if (alreadyIn) {
			return roster; // Return existing roster silently - no duplicate writes or alerts
		}

		// Delete any existing room memberships for this user UUID
		if (!keepOthers) await env.DB.prepare('DELETE FROM room_members WHERE user_id = ?').bind(uuid).run();

		// Insert user cleanly into the new room using UUID [1]
		await env.DB.prepare(
			`INSERT OR IGNORE INTO room_members (room_id, user_id, joined_at)
			 VALUES (?, ?, ?)`,
		)
			.bind(roomId, uuid, Date.now())
			.run();

		await env.DB.prepare('UPDATE users SET ghost_salt = ? WHERE id = ?').bind(randomSalt, uuid).run();

		return await getRoomRoster(env, roomId);
	} catch (e) {
		console.error(`joinRoom failed for ${roomId}:${userId}:`, e);
		return [];
	}
}

/**
 * 🎯 SYSTEM UNIFICATION: Resolves input ID to pure System UUID before leaving rosters [1]
 */
export async function leaveRoom(env, roomId, userId) {
	try {
		const { resolveIdentity } = await import('./users.js');
		const uuid = await resolveIdentity(env, userId);
		if (!uuid) return;

		await env.DB.prepare('DELETE FROM room_members WHERE room_id = ? AND user_id = ?').bind(roomId, uuid).run();
	} catch (e) {
		console.error(`leaveRoom failed for ${roomId}:${userId}:`, e);
	}
}

function hashString(str) {
	let hash = 0;
	for (let i = 0; i < str.length; i++) {
		const char = str.charCodeAt(i);
		hash = (hash << 5) - hash + char;
		hash |= 0;
	}
	return Math.abs(hash);
}

/**
 * Generates an observer-dependent, persistent-yet-random ghost number between 1 and 9
 */
export function getObserverGhostIndex(roomId, senderId, recipientId, ghostSalt = 0) {
	const currentHour = Math.floor(Date.now() / 3600000);
	const input = `${roomId}:${senderId}:${recipientId}:${currentHour}:${ghostSalt}`;
	const hash = hashString(input);
	return (hash % 9000) + 1000;
}

/**
 * High-Performance SQL count that returns the room roster size excluding active ghosts
 */
export async function getFilteredRoomCount(env, roomId) {
	try {
		const now = Date.now();
		const row = await env.DB.prepare(
			`
			SELECT COUNT(*) as count
			FROM room_members rm
			JOIN users u ON rm.user_id = u.id
			WHERE rm.room_id = ?
			  AND NOT (u.ghost_enabled = 1 AND (u.is_premium = 1 OR (u.ghost_until > 0 AND u.ghost_until > ?)))
		`,
		)
			.bind(roomId, now)
			.first();

		return row ? row.count : 0;
	} catch (e) {
		console.error(`getFilteredRoomCount failed for ${roomId}:`, e);
		return 0;
	}
}
