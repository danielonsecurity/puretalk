// src/lib/db/poker.js

let pokerTablesInitialized = false;

async function ensurePokerTables(db) {
	if (pokerTablesInitialized) return;
	try {
		await db.batch([
			db.prepare(`
				CREATE TABLE IF NOT EXISTS poker_tables (
					room_id TEXT PRIMARY KEY,
					host_id TEXT,
					status TEXT,
					pot INTEGER,
					current_bet INTEGER,
					turn_user_id TEXT,
					deck TEXT,
					community_cards TEXT,
					dealer_idx INTEGER,
					small_blind INTEGER,
					big_blind INTEGER,
					last_action_ts INTEGER
				)
			`),
			db.prepare(`
				CREATE TABLE IF NOT EXISTS poker_players (
					room_id TEXT,
					user_id TEXT,
					name TEXT,
					stack INTEGER,
					bet INTEGER,
					status TEXT,
					seat_idx INTEGER,
					cards TEXT,
					PRIMARY KEY(room_id, user_id)
				)
			`),
		]);
		pokerTablesInitialized = true;
	} catch (e) {
		console.error('[POKER-TABLES-INIT-FAIL]', e);
	}
}

export async function getPokerTable(db, roomId) {
	await ensurePokerTables(db);
	try {
		const tableRow = await db.prepare('SELECT * FROM poker_tables WHERE room_id = ?').bind(roomId).first();
		if (!tableRow) return null;

		const playerRows = await db.prepare('SELECT * FROM poker_players WHERE room_id = ? ORDER BY seat_idx ASC').bind(roomId).all();

		const players = {};
		const seats = [];

		for (const r of playerRows.results || []) {
			players[r.user_id] = {
				name: r.name,
				stack: r.stack,
				bet: r.bet,
				status: r.status,
				seatIdx: r.seat_idx,
				cards: JSON.parse(r.cards || '[]'),
				committed: r.committed || 0,
				acted: !!r.acted,
				left: !!r.left_table,
			};
			seats[r.seat_idx] = r.user_id;
		}

		return {
			roomId: tableRow.room_id,
			hostId: tableRow.host_id,
			status: tableRow.status,
			pot: tableRow.pot,
			currentBet: tableRow.current_bet,
			turnUserId: tableRow.turn_user_id,
			deck: JSON.parse(tableRow.deck || '[]'),
			communityCards: JSON.parse(tableRow.community_cards || '[]'),
			dealerIdx: tableRow.dealer_idx,
			smallBlind: tableRow.small_blind,
			bigBlind: tableRow.big_blind,
			lastActionTs: tableRow.last_action_ts,
			minRaise: tableRow.min_raise || tableRow.big_blind,
			messageIds: JSON.parse(tableRow.message_ids || '{}'),
			handNo: tableRow.hand_no || 0,
			players,
			seats,
		};
	} catch (e) {
		console.error('getPokerTable failed:', e);
		return null;
	}
}

export async function savePokerTable(db, table) {
	await ensurePokerTables(db);
	try {
		const batch = [
			db
				.prepare(
					`
				INSERT OR REPLACE INTO poker_tables (
					room_id, host_id, status, pot, current_bet, turn_user_id, deck, community_cards, dealer_idx, small_blind, big_blind, last_action_ts,
					min_raise, message_ids, hand_no
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`,
				)
				.bind(
					table.roomId,
					table.hostId,
					table.status,
					table.pot,
					table.currentBet,
					table.turnUserId,
					JSON.stringify(table.deck),
					JSON.stringify(table.communityCards),
					table.dealerIdx,
					table.smallBlind,
					table.bigBlind,
					table.lastActionTs,
					table.minRaise || table.bigBlind,
					JSON.stringify(table.messageIds || {}),
					table.handNo || 0,
				),
		];

		const activeUserIds = Object.keys(table.players);
		if (activeUserIds.length > 0) {
			const placeholders = activeUserIds.map(() => '?').join(', ');
			batch.push(
				db.prepare(`DELETE FROM poker_players WHERE room_id = ? AND user_id NOT IN (${placeholders})`).bind(table.roomId, ...activeUserIds),
			);

			for (const [uid, p] of Object.entries(table.players)) {
				batch.push(
					db
						.prepare(
							`
						INSERT OR REPLACE INTO poker_players (
							room_id, user_id, name, stack, bet, status, seat_idx, cards, committed, acted, left_table
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					`,
						)
						.bind(
							table.roomId,
							uid,
							p.name,
							p.stack,
							p.bet,
							p.status,
							p.seatIdx,
							JSON.stringify(p.cards),
							p.committed || 0,
							p.acted ? 1 : 0,
							p.left ? 1 : 0,
						),
				);
			}
		} else {
			batch.push(db.prepare('DELETE FROM poker_players WHERE room_id = ?').bind(table.roomId));
		}

		await db.batch(batch);
	} catch (e) {
		console.error('savePokerTable failed:', e);
	}
}

export async function deletePokerTable(db, roomId) {
	await ensurePokerTables(db);
	try {
		await db.batch([
			db.prepare('DELETE FROM poker_tables WHERE room_id = ?').bind(roomId),
			db.prepare('DELETE FROM poker_players WHERE room_id = ?').bind(roomId),
		]);
	} catch (e) {
		console.error('deletePokerTable failed:', e);
	}
}
