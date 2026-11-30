// src/lib/db/clubs.js

import { upsert } from './upsert.js';

export async function getClub(db, clubId) {
	try {
		const row = await db.prepare('SELECT * FROM clubs WHERE id = ?').bind(clubId).first();
		if (!row) return null;
		return {
			id: row.id,
			ownerId: row.owner_id,
			title: row.title,
			balance: row.balance || 0,
			priceDay: row.price_day || 5,
			priceWeek: row.price_week || 25,
			priceMonth: row.price_month || 75,
			priceLifetime: row.price_lifetime || 500,
			createdAt: row.created_at,
		};
	} catch (e) {
		console.error('getClub failed:', e);
		return null;
	}
}

export async function saveClub(db, club) {
	try {
		const flat = {
			id: club.id,
			owner_id: club.ownerId,
			title: club.title,
			balance: club.balance,
			price_day: club.priceDay,
			price_week: club.priceWeek,
			price_month: club.priceMonth,
			price_lifetime: club.priceLifetime,
			created_at: club.createdAt || Date.now(),
		};
		await upsert(db, 'clubs', 'id', flat);
	} catch (e) {
		console.error('saveClub failed:', e);
	}
}

export async function getClubEmployees(db, clubId) {
	try {
		const { results } = await db.prepare('SELECT * FROM club_employees WHERE club_id = ?').bind(clubId).all();
		return results || [];
	} catch (e) {
		return [];
	}
}

export async function getClubMembership(db, clubId, userId) {
	try {
		return await db
			.prepare('SELECT expires_at FROM club_memberships WHERE club_id = ? AND user_id = ?')
			.bind(clubId, userId.toString())
			.first();
	} catch (e) {
		return null;
	}
}

export async function getClubMsgCount(db, clubId, userId) {
	try {
		const row = await db
			.prepare('SELECT msg_count FROM club_messages_count WHERE club_id = ? AND user_id = ?')
			.bind(clubId, userId.toString())
			.first();
		return row ? row.msg_count : 0;
	} catch (e) {
		return 0;
	}
}

export async function incrementClubMsgCount(db, clubId, userId) {
	try {
		await db
			.prepare(
				`INSERT INTO club_messages_count (club_id, user_id, msg_count)
			 VALUES (?, ?, 1)
			 ON CONFLICT(club_id, user_id) DO UPDATE SET msg_count = msg_count + 1`,
			)
			.bind(clubId, userId.toString())
			.run();
	} catch (e) {
		console.error('incrementClubMsgCount failed:', e);
	}
}
