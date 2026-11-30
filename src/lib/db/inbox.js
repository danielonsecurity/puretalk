// src/lib/db/inbox.js

/**
 * 🎯 GLOBAL RESOLUTION: Fetch messages for the target's system UUID [1]
 */
export async function getInboxMessages(env, userId, limit = 10) {
	try {
		const { resolveIdentity } = await import('./users.js');
		const userUuid = await resolveIdentity(env, userId);
		if (!userUuid) return [];

		const { results } = await env.DB.prepare(
			`SELECT from_id, text, created_at, type, bounty_id
			 FROM inbox_messages
			 WHERE user_id = ?
			 ORDER BY created_at DESC
			 LIMIT ?`,
		)
			.bind(userUuid, limit)
			.all();

		return results.map((r) => ({
			from: r.from_id, // Already System UUIDs or legacy TG IDs
			text: r.text,
			ts: r.created_at,
			type: r.type,
			bountyId: r.bounty_id,
		}));
	} catch (e) {
		console.error(`getInboxMessages failed for ${userId}:`, e);
		return [];
	}
}

/**
 * 🎯 GLOBAL RESOLUTION: Saves the inbox record using pure UUIDs [1]
 */
export async function addInboxMessage(env, userId, fromId, text, type, bountyId = null) {
	try {
		const { resolveIdentity } = await import('./users.js');
		const userUuid = await resolveIdentity(env, userId);
		const fromUuid = await resolveIdentity(env, fromId);

		if (!userUuid || !fromUuid) return;

		await env.DB.prepare(
			`INSERT INTO inbox_messages (user_id, from_id, text, type, created_at, bounty_id)
			 VALUES (?, ?, ?, ?, ?, ?)`,
		)
			.bind(userUuid, fromUuid, text, type, Date.now(), bountyId)
			.run();
	} catch (e) {
		console.error(`addInboxMessage failed for ${userId}:`, e);
	}
}

/**
 * 🎯 GLOBAL RESOLUTION: Deletes the inbox record using both UUID and legacy ID fallbacks [1]
 */
export async function deleteInboxMessage(env, userId, fromId, type = null, bountyId = null) {
	try {
		const { resolveIdentity } = await import('./users.js');
		const userUuid = await resolveIdentity(env, userId);
		const fromUuid = await resolveIdentity(env, fromId);

		if (!userUuid) return;

		// 🎯 DUAL-COMPATIBILITY: Safely deletes both legacy Telegram IDs and newly received UUIDs [1]
		let sql = 'DELETE FROM inbox_messages WHERE user_id = ? AND (from_id = ? OR from_id = ?)';
		const params = [userUuid, fromUuid || fromId, fromId];

		if (type) {
			sql += ' AND type = ?';
			params.push(type);
		}
		if (bountyId) {
			sql += ' AND bounty_id = ?';
			params.push(bountyId);
		}

		await env.DB.prepare(sql)
			.bind(...params)
			.run();
	} catch (e) {
		console.error(`deleteInboxMessage failed for ${userId}:`, e);
	}
}
