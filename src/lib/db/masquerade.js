// src/lib/db/masquerade.js

let masqTablesInitialized = false;

async function ensureMasqTables(db) {
	if (masqTablesInitialized) return;
	try {
		await db.batch([
			db.prepare(`
				CREATE TABLE IF NOT EXISTS masquerade_games (
					room_id TEXT PRIMARY KEY,
					host_id TEXT,
					status TEXT,
					created_at INTEGER,
					last_action_ts INTEGER,
					current_target_id TEXT,
					round INTEGER,
					pot INTEGER,
					lobby_message_ids TEXT
				)
			`),
			db.prepare(`
				CREATE TABLE IF NOT EXISTS masquerade_players (
					room_id TEXT,
					user_id TEXT,
					name TEXT,
					mock_user_id TEXT,
					real_profile_json TEXT,
					PRIMARY KEY(room_id, user_id)
				)
			`),
			db.prepare(`
				CREATE TABLE IF NOT EXISTS masquerade_votes (
					room_id TEXT,
					voter_id TEXT,
					target_mask_id TEXT,
					guessed_user_id TEXT,
					PRIMARY KEY(room_id, voter_id, target_mask_id)
				)
			`),
		]);

		// Self-healing columns for existing installations
		try {
			await db.prepare('ALTER TABLE masquerade_games ADD COLUMN current_target_id TEXT').run();
		} catch (e) {}
		try {
			await db.prepare('ALTER TABLE masquerade_games ADD COLUMN round INTEGER').run();
		} catch (e) {}
		try {
			await db.prepare('ALTER TABLE masquerade_games ADD COLUMN pot INTEGER').run();
		} catch (e) {}
		try {
			await db.prepare('ALTER TABLE masquerade_games ADD COLUMN lobby_message_ids TEXT').run();
		} catch (e) {}

		masqTablesInitialized = true;
	} catch (e) {
		console.error('[MASQ-TABLES-INIT-FAIL]', e);
	}
}

export async function getMasqGame(db, roomId) {
	await ensureMasqTables(db);
	try {
		const row = await db.prepare('SELECT * FROM masquerade_games WHERE room_id = ?').bind(roomId).first();
		if (!row) return null;

		const playerRows = await db.prepare('SELECT * FROM masquerade_players WHERE room_id = ?').bind(roomId).all();
		const players = {};
		for (const r of playerRows.results || []) {
			const profile = JSON.parse(r.real_profile_json || '{}');
			players[r.user_id] = {
				name: r.name,
				mockUserId: r.mock_user_id,
				realProfile: profile,
				eliminated: !!profile.eliminated,
			};
		}

		// Parse the plural JSON object cleanly with a fallback for legacy formats
		let lobbyMessageIds = {};
		if (row.lobby_message_ids) {
			try {
				lobbyMessageIds = JSON.parse(row.lobby_message_ids);
			} catch (err) {
				lobbyMessageIds = { [row.host_id]: row.lobby_message_ids };
			}
		}

		return {
			roomId: row.room_id,
			hostId: row.host_id,
			status: row.status,
			createdAt: row.created_at,
			lastActionTs: row.last_action_ts,
			currentTargetId: row.current_target_id || null,
			round: row.round || 1,
			pot: row.pot || 0,
			lobbyMessageIds, // Mapped as an object: { userId: msgId }
			players,
		};
	} catch (e) {
		console.error('getMasqGame failed:', e);
		return null;
	}
}

export async function saveMasqGame(db, game) {
	await ensureMasqTables(db);
	try {
		const batch = [
			db
				.prepare(
					`
				INSERT OR REPLACE INTO masquerade_games (room_id, host_id, status, created_at, last_action_ts, current_target_id, round, pot, lobby_message_ids)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			`,
				)
				.bind(
					game.roomId,
					game.hostId,
					game.status,
					game.createdAt || Date.now(),
					game.lastActionTs || Date.now(),
					game.currentTargetId || null,
					game.round || 1,
					game.pot || 0,
					JSON.stringify(game.lobbyMessageIds || {}), // Safely serialized
				),
		];

		const activeUserIds = Object.keys(game.players);
		if (activeUserIds.length > 0) {
			const placeholders = activeUserIds.map(() => '?').join(', ');
			batch.push(
				db
					.prepare(`DELETE FROM masquerade_players WHERE room_id = ? AND user_id NOT IN (${placeholders})`)
					.bind(game.roomId, ...activeUserIds),
			);

			for (const [uid, p] of Object.entries(game.players)) {
				const profile = p.realProfile || {};
				profile.eliminated = !!p.eliminated;

				batch.push(
					db
						.prepare(
							`
						INSERT OR REPLACE INTO masquerade_players (room_id, user_id, name, mock_user_id, real_profile_json)
						VALUES (?, ?, ?, ?, ?)
					`,
						)
						.bind(game.roomId, uid, p.name, p.mockUserId || null, JSON.stringify(profile)),
				);
			}
		} else {
			batch.push(db.prepare('DELETE FROM masquerade_players WHERE room_id = ?').bind(game.roomId));
		}

		await db.batch(batch);
	} catch (e) {
		console.error('saveMasqGame failed:', e);
	}
}

export async function deleteMasqGame(db, roomId) {
	await ensureMasqTables(db);
	try {
		await db.batch([
			db.prepare('DELETE FROM masquerade_games WHERE room_id = ?').bind(roomId),
			db.prepare('DELETE FROM masquerade_players WHERE room_id = ?').bind(roomId),
			db.prepare('DELETE FROM masquerade_votes WHERE room_id = ?').bind(roomId),
		]);
	} catch (e) {
		console.error('deleteMasqGame failed:', e);
	}
}

export async function recordMasqVote(db, roomId, voterId, targetMaskId, guessedUserId) {
	await ensureMasqTables(db);
	try {
		await db
			.prepare(
				`
			INSERT OR REPLACE INTO masquerade_votes (room_id, voter_id, target_mask_id, guessed_user_id)
			VALUES (?, ?, ?, ?)
		`,
			)
			.bind(roomId, voterId.toString(), targetMaskId.toString(), guessedUserId.toString())
			.run();
		return true;
	} catch (e) {
		console.error('recordMasqVote failed:', e);
		return false;
	}
}

export async function getMasqVotes(db, roomId, targetMaskId = null) {
	await ensureMasqTables(db);
	try {
		let sql = 'SELECT voter_id, target_mask_id, guessed_user_id FROM masquerade_votes WHERE room_id = ?';
		const params = [roomId];

		// 🛡️ Filter strictly by the current round's target to prevent collusions
		if (targetMaskId) {
			sql += ' AND target_mask_id = ?';
			params.push(targetMaskId.toString());
		}

		const { results } = await db
			.prepare(sql)
			.bind(...params)
			.all();
		return results || [];
	} catch (e) {
		console.error('getMasqVotes failed:', e);
		return [];
	}
}
