// src/lib/db/bans.js

// Relational Ban Check: High-performance direct index lookup
export async function isUserBanned(env, userId) {
	try {
		const { resolveIdentity } = await import('./users.js');
		const uuid = await resolveIdentity(env, userId);
		if (!uuid) return false;

		const row = await env.DB.prepare('SELECT 1 FROM banned_users WHERE user_id = ?').bind(uuid.toString()).first();
		return !!row;
	} catch (e) {
		console.error(`isUserBanned check failed for ${userId}:`, e);
		return false;
	}
}
export async function isUserBlockedBy(env, viewerId, targetId) {
	try {
		const { resolveIdentity } = await import('./users.js');
		const vUuid = await resolveIdentity(env, viewerId);
		const tUuid = await resolveIdentity(env, targetId);
		if (!vUuid || !tUuid) return false;

		const row = await env.DB.prepare('SELECT 1 FROM blocks WHERE user_id = ? AND blocked_id = ? LIMIT 1')
			.bind(vUuid.toString(), tUuid.toString())
			.first();
		return !!row;
	} catch (e) {
		return false;
	}
}

// Relational Ban Writer
export async function banUser(env, userId, reason, bannedBy = null) {
	try {
		const { resolveIdentity } = await import('./users.js');
		const uuid = await resolveIdentity(env, userId);
		if (!uuid) return;

		await env.DB.prepare(
			`
			INSERT INTO banned_users (user_id, reason, banned_by, banned_at)
			VALUES (?, ?, ?, ?)
			ON CONFLICT(user_id) DO UPDATE SET reason = excluded.reason, banned_by = excluded.banned_by, banned_at = excluded.banned_at
		`,
		)
			.bind(uuid.toString(), reason, bannedBy, Date.now())
			.run();
	} catch (e) {
		console.error(`banUser failed for ${userId}:`, e);
	}
}

// Relational Ban Remover
export async function unbanUser(env, userId) {
	try {
		const { resolveIdentity } = await import('./users.js');
		const uuid = await resolveIdentity(env, userId);
		if (!uuid) return;

		await env.DB.prepare('DELETE FROM banned_users WHERE user_id = ?').bind(uuid.toString()).run();
	} catch (e) {
		console.error(`unbanUser failed for ${userId}:`, e);
	}
}

// Relational Ban Directory Query (For Dashboard view)
export async function getBannedUsers(env, limit = 20) {
	try {
		const { results } = await env.DB.prepare(
			`
			SELECT user_id, reason, banned_by, banned_at
			FROM banned_users
			ORDER BY banned_at DESC
			LIMIT ?
		`,
		)
			.bind(limit)
			.all();
		return results || [];
	} catch (e) {
		console.error('getBannedUsers query failed:', e);
		return [];
	}
}

// 🎯 UNIVERSAL CONFLICT SOLVER: Resolves identities to UUIDs before checking blocks
export async function hasBlockConflict(env, userA, userB) {
	try {
		const { resolveIdentity } = await import('./users.js');
		const uuidA = await resolveIdentity(env, userA);
		const uuidB = await resolveIdentity(env, userB);
		if (!uuidA || !uuidB) return false;

		const row = await env.DB.prepare(
			'SELECT 1 FROM blocks WHERE (user_id = ? AND blocked_id = ?) OR (user_id = ? AND blocked_id = ?) LIMIT 1',
		)
			.bind(uuidA.toString(), uuidB.toString(), uuidB.toString(), uuidA.toString())
			.first();
		return !!row;
	} catch (e) {
		return false;
	}
}
