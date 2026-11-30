// Replace the entire contents of src/lib/db/party_mod.js with this:

let partyModTablesInitialized = false;

async function ensurePartyModTables(db) {
	if (partyModTablesInitialized) return;
	try {
		await db.batch([
			db.prepare(`
				CREATE TABLE IF NOT EXISTS party_bans (
					room_id TEXT,
					user_id TEXT,
					banned_at INTEGER,
					PRIMARY KEY(room_id, user_id)
				)
			`),
			db.prepare(`
				CREATE TABLE IF NOT EXISTS party_mutes (
					room_id TEXT,
					user_id TEXT,
					muted_at INTEGER,
					PRIMARY KEY(room_id, user_id)
				)
			`),
			db.prepare(`
				CREATE TABLE IF NOT EXISTS party_rsvps (
					room_id TEXT,
					user_id TEXT,
					joined_at INTEGER,
					PRIMARY KEY(room_id, user_id)
				)
			`),
		]);
		partyModTablesInitialized = true;
	} catch (e) {
		console.error('[PARTY-MOD-TABLES-INIT-FAIL]', e);
	}
}

export async function isPartyBanned(env, roomId, userId) {
	await ensurePartyModTables(env.DB);
	try {
		const row = await env.DB.prepare('SELECT 1 FROM party_bans WHERE room_id = ? AND user_id = ?').bind(roomId, userId.toString()).first();
		return !!row;
	} catch (e) {
		return false;
	}
}

export async function banFromParty(env, roomId, userId) {
	await ensurePartyModTables(env.DB);
	try {
		await env.DB.prepare('INSERT OR IGNORE INTO party_bans (room_id, user_id, banned_at) VALUES (?, ?, ?)')
			.bind(roomId, userId.toString(), Date.now())
			.run();
	} catch (e) {}
}

export async function unbanFromParty(env, roomId, userId) {
	await ensurePartyModTables(env.DB);
	try {
		await env.DB.prepare('DELETE FROM party_bans WHERE room_id = ? AND user_id = ?').bind(roomId, userId.toString()).run();
	} catch (e) {}
}

export async function isPartyMuted(env, roomId, userId) {
	await ensurePartyModTables(env.DB);
	try {
		const row = await env.DB.prepare('SELECT 1 FROM party_mutes WHERE room_id = ? AND user_id = ?').bind(roomId, userId.toString()).first();
		return !!row;
	} catch (e) {
		return false;
	}
}

export async function muteInParty(env, roomId, userId) {
	await ensurePartyModTables(env.DB);
	try {
		await env.DB.prepare('INSERT OR IGNORE INTO party_mutes (room_id, user_id, muted_at) VALUES (?, ?, ?)')
			.bind(roomId, userId.toString(), Date.now())
			.run();
	} catch (e) {}
}

export async function unmuteInParty(env, roomId, userId) {
	await ensurePartyModTables(env.DB);
	try {
		await env.DB.prepare('DELETE FROM party_mutes WHERE room_id = ? AND user_id = ?').bind(roomId, userId.toString()).run();
	} catch (e) {}
}

export async function addPartyRsvp(env, roomId, userId) {
	await ensurePartyModTables(env.DB);
	try {
		await env.DB.prepare('INSERT OR IGNORE INTO party_rsvps (room_id, user_id, joined_at) VALUES (?, ?, ?)')
			.bind(roomId, userId.toString(), Date.now())
			.run();
	} catch (e) {
		console.error('addPartyRsvp failed:', e);
	}
}

export async function getPartyRsvpRoster(env, roomId) {
	await ensurePartyModTables(env.DB);
	try {
		const { results } = await env.DB.prepare(
			`SELECT pr.user_id, u.bot_lang
			 FROM party_rsvps pr
			 LEFT JOIN users u ON pr.user_id = u.id
			 WHERE pr.room_id = ?
			 ORDER BY pr.joined_at ASC`,
		)
			.bind(roomId)
			.all();
		return (results || []).map((r) => `${r.user_id}|${r.bot_lang || 'en'}`);
	} catch (e) {
		console.error('getPartyRsvpRoster failed:', e);
		return [];
	}
}
