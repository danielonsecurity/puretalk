// src/lib/db/messages.js

export async function saveMsgMap(env, roomId, userId, msgId, globalId) {
	try {
		await env.DB.prepare(
			`
			INSERT INTO message_maps (room_id, user_id, msg_id, global_id)
			VALUES (?, ?, ?, ?)
			ON CONFLICT(room_id, user_id, msg_id) DO UPDATE SET global_id = excluded.global_id
		`,
		)
			.bind(roomId, userId.toString(), msgId, globalId)
			.run();
	} catch (e) {
		console.error('saveMsgMap failed:', e);
	}
}

export async function saveMsgLink(env, roomId, globalId, userId, localId) {
	try {
		await env.DB.prepare(
			`
			INSERT INTO message_links (room_id, global_id, user_id, local_id)
			VALUES (?, ?, ?, ?)
			ON CONFLICT(room_id, global_id, user_id) DO UPDATE SET local_id = excluded.local_id
		`,
		)
			.bind(roomId, globalId, userId.toString(), localId)
			.run();
	} catch (e) {
		console.error('saveMsgLink failed:', e);
	}
}

export async function getMsgLink(env, roomId, globalId, userId) {
	try {
		const row = await env.DB.prepare('SELECT local_id FROM message_links WHERE room_id = ? AND global_id = ? AND user_id = ?')
			.bind(roomId, globalId, userId.toString())
			.first();
		return row ? row.local_id.toString() : null;
	} catch (e) {
		console.error('getMsgLink failed:', e);
		return null;
	}
}

export async function getMsgMap(env, roomId, userId, msgId) {
	try {
		const row = await env.DB.prepare('SELECT global_id FROM message_maps WHERE room_id = ? AND user_id = ? AND msg_id = ?')
			.bind(roomId, userId.toString(), msgId)
			.first();
		return row ? row.global_id : null;
	} catch (e) {
		console.error('getMsgMap failed:', e);
		return null;
	}
}
