// src/lib/db/betting.js

let bettingTablesInitialized = false;

async function ensureBettingTables(db) {
	if (bettingTablesInitialized) return;
	try {
		await db.batch([
			db.prepare(`
				CREATE TABLE IF NOT EXISTS bet_events (
					id TEXT PRIMARY KEY,
					room_id TEXT,
					creator_id TEXT,
					title TEXT,
					options TEXT,
					status TEXT,
					winning_option_index INTEGER,
					total_pool INTEGER,
					created_at INTEGER
				)
			`),
			db.prepare(`
				CREATE TABLE IF NOT EXISTS user_bets (
					event_id TEXT,
					user_id TEXT,
					option_index INTEGER,
					amount INTEGER,
					created_at INTEGER,
					PRIMARY KEY(event_id, user_id)
				)
			`),
		]);
		bettingTablesInitialized = true;
	} catch (e) {
		console.error('[BETTING-TABLES-INIT-FAIL]', e);
	}
}

export async function getActiveBetEvent(db, roomId) {
	await ensureBettingTables(db);
	try {
		const row = await db
			.prepare("SELECT * FROM bet_events WHERE room_id = ? AND status != 'resolved' AND status != 'cancelled'")
			.bind(roomId)
			.first();
		if (!row) return null;

		return {
			id: row.id,
			roomId: row.room_id,
			creatorId: row.creator_id,
			title: row.title,
			options: JSON.parse(row.options || '[]'),
			status: row.status,
			winningOptionIndex: row.winning_option_index,
			totalPool: row.total_pool || 0,
			createdAt: row.created_at,
		};
	} catch (e) {
		console.error('getActiveBetEvent failed:', e);
		return null;
	}
}

export async function createBetEvent(db, event) {
	await ensureBettingTables(db);
	try {
		await db
			.prepare(
				`INSERT INTO bet_events (id, room_id, creator_id, title, options, status, total_pool, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(
				event.id,
				event.roomId,
				event.creatorId,
				event.title,
				JSON.stringify(event.options),
				event.status,
				event.totalPool,
				event.createdAt,
			)
			.run();
	} catch (e) {
		console.error('createBetEvent failed:', e);
	}
}

export async function getUserBetsForEvent(db, eventId) {
	await ensureBettingTables(db);
	try {
		const { results } = await db.prepare('SELECT * FROM user_bets WHERE event_id = ?').bind(eventId).all();
		return results || [];
	} catch (e) {
		console.error('getUserBetsForEvent failed:', e);
		return [];
	}
}

export async function getSpecificUserBet(db, eventId, userId) {
	await ensureBettingTables(db);
	try {
		return await db.prepare('SELECT * FROM user_bets WHERE event_id = ? AND user_id = ?').bind(eventId, userId.toString()).first();
	} catch (e) {
		return null;
	}
}

export async function recordUserBet(db, eventId, userId, optionIndex, amount) {
	await ensureBettingTables(db);
	try {
		await db
			.prepare(
				`INSERT INTO user_bets (event_id, user_id, option_index, amount, created_at)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(event_id, user_id) DO UPDATE SET amount = amount + excluded.amount`,
			)
			.bind(eventId, userId.toString(), optionIndex, amount, Date.now())
			.run();

		await db.prepare('UPDATE bet_events SET total_pool = total_pool + ? WHERE id = ?').bind(amount, eventId).run();
	} catch (e) {
		console.error('recordUserBet failed:', e);
	}
}

export async function updateBetEventStatus(db, eventId, status, winningIdx = null) {
	await ensureBettingTables(db);
	try {
		await db.prepare('UPDATE bet_events SET status = ?, winning_option_index = ? WHERE id = ?').bind(status, winningIdx, eventId).run();
	} catch (e) {
		console.error('updateBetEventStatus failed:', e);
	}
}

export async function deleteBetEventRecords(db, eventId) {
	await ensureBettingTables(db);
	try {
		await db.batch([
			db.prepare('DELETE FROM bet_events WHERE id = ?').bind(eventId),
			db.prepare('DELETE FROM user_bets WHERE event_id = ?').bind(eventId),
		]);
	} catch (e) {
		console.error('deleteBetEventRecords failed:', e);
	}
}
