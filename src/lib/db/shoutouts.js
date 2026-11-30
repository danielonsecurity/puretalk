// src/lib/db/shoutouts.js
//
// Rows of the shoutouts table. The rules (who sees what, prices, review) live
// in src/core/shoutouts.js.

export function rowToShoutout(r) {
	return {
		id: r.id,
		uid: r.uid,
		tid: r.tid,
		text: r.text,
		ts: r.created_at,
		type: r.type,
		tier: r.tier,
		name: r.name,
		expiresAt: r.expires_at,
		bountyReward: r.bounty_reward || 0,
		status: r.status,
		action: r.action || 'chat',
		roomId: r.room_id || null,
		adult: r.adult === undefined || r.adult === null ? true : !!r.adult,
		approvedAt: r.approved_at || null,
		announcedAt: r.announced_at || null,
		views: r.views || 0,
		replies: r.replies || 0,
	};
}

/** 18+ (true), 13 to 17 (false), or unknown (null). */
export function isAdultUser(user) {
	const age = parseInt(user?.profile?.age, 10);
	if (isNaN(age)) return null;
	return age >= 18;
}

/**
 * Live shoutouts this user may see: adults see adults' posts and teens see
 * teens', and 18+ posts need NSFW turned on (and allowed on this server).
 */
export async function getLiveShoutouts(env, user) {
	try {
		const now = Date.now();
		const { results } = await env.DB.prepare(
			`SELECT * FROM shoutouts
			 WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?)
			 ORDER BY tier = 'billboard' DESC, COALESCE(approved_at, created_at) DESC`,
		)
			.bind(now)
			.all();

		const { nsfwAllowed } = await import('../../config/instance.js');
		const adult = isAdultUser(user);
		const seesNsfw = adult === true && user?.profile?.nsfwEnabled === true && nsfwAllowed();
		return (results || []).map(rowToShoutout).filter((s) => {
			if (user && s.adult !== (adult === true)) return false;
			return s.type !== 'nsfw' || seesNsfw;
		});
	} catch (e) {
		console.error('getLiveShoutouts failed:', e);
		return [];
	}
}

export async function getShoutoutById(env, id) {
	const r = await env.DB.prepare('SELECT * FROM shoutouts WHERE id = ?').bind(String(id)).first();
	return r ? rowToShoutout(r) : null;
}

export async function getPendingShoutouts(env) {
	try {
		const { results } = await env.DB.prepare("SELECT * FROM shoutouts WHERE status = 'pending' ORDER BY created_at ASC").all();
		return (results || []).map(rowToShoutout);
	} catch (e) {
		console.error('getPendingShoutouts failed:', e);
		return [];
	}
}

/** A user's own shoutouts, live or waiting for review. */
export async function getShoutoutsOf(env, userId) {
	const { results } = await env.DB.prepare('SELECT * FROM shoutouts WHERE tid = ? ORDER BY created_at DESC').bind(String(userId)).all();
	const now = Date.now();
	return (results || []).map(rowToShoutout).filter((s) => s.status === 'pending' || !s.expiresAt || s.expiresAt > now);
}

export async function saveShoutout(env, s) {
	await env.DB.prepare(
		`INSERT OR REPLACE INTO shoutouts
		 (id, uid, tid, text, type, tier, name, created_at, expires_at, bounty_reward, status, action, room_id, adult, approved_at, announced_at, views, replies)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	)
		.bind(
			s.id,
			s.uid,
			String(s.tid),
			s.text,
			s.type,
			s.tier,
			s.name,
			s.ts,
			s.expiresAt ?? null,
			s.bountyReward || 0,
			s.status,
			s.action || 'chat',
			s.roomId || null,
			s.adult === false ? 0 : 1,
			s.approvedAt ?? null,
			s.announcedAt ?? null,
			s.views || 0,
			s.replies || 0,
		)
		.run();
}

export async function bumpShoutout(env, id, field, by = 1) {
	if (field !== 'views' && field !== 'replies') return;
	await env.DB.prepare(`UPDATE shoutouts SET ${field} = ${field} + ? WHERE id = ?`).bind(by, String(id)).run();
}

export async function deleteShoutout(env, id) {
	try {
		await env.DB.prepare('DELETE FROM shoutouts WHERE id = ?').bind(id).run();
	} catch (e) {
		console.error('deleteShoutout failed:', e);
	}
}
