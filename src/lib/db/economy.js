// src/lib/db/economy.js

export async function trackEconomy(env, amount, type = 'faucet') {
	try {
		const date = new Date().toISOString().split('T')[0];

		// 1. Record the granular transaction log in D1
		await env.DB.prepare(
			`INSERT INTO economy_logs (date, type, amount)
			 VALUES (?, ?, ?)
			 ON CONFLICT(date, type) DO UPDATE SET amount = amount + excluded.amount`,
		)
			.bind(date, type, amount)
			.run();

		// 2. 🎯 AUTOMATED DUAL-LOGGING: Automatically mirror granular logs into top-level faucet/sink counts
		const isFaucet =
			type === 'faucet' ||
			type.startsWith('econ_gen_') ||
			type.startsWith('payout_') ||
			type.includes('win_reward') ||
			type.includes('win_payout');
		const isSink =
			type === 'sink' || type.startsWith('econ_spend_') || type.includes('wager') || type.includes('buyin') || type.includes('fee');

		if (isFaucet && type !== 'faucet') {
			await env.DB.prepare(
				`INSERT INTO economy_logs (date, type, amount)
				 VALUES (?, 'faucet', ?)
				 ON CONFLICT(date, type) DO UPDATE SET amount = amount + excluded.amount`,
			)
				.bind(date, amount)
				.run();
		}

		if (isSink && type !== 'sink') {
			await env.DB.prepare(
				`INSERT INTO economy_logs (date, type, amount)
				 VALUES (?, 'sink', ?)
				 ON CONFLICT(date, type) DO UPDATE SET amount = amount + excluded.amount`,
			)
				.bind(date, amount)
				.run();
		}
	} catch (e) {
		console.error('trackEconomy failed:', e);
	}
}

let econTablesInitialized = false;

export async function ensureEconTables(db) {
	if (econTablesInitialized) return;
	try {
		await db
			.prepare(
				`
			CREATE TABLE IF NOT EXISTS user_transactions (
				user_id TEXT,
				amount INTEGER,
				type TEXT,
				target_id TEXT,
				created_at INTEGER
			)
		`,
			)
			.run();
		// Tables made by an older version lack it, and then nothing was noted.
		await db.prepare('ALTER TABLE user_transactions ADD COLUMN target_id TEXT').run().catch(() => {});
		econTablesInitialized = true;
	} catch (e) {
		console.error('[ECON-TABLE-INIT-FAIL]', e);
	}
}

export async function logTransaction(env, userId, amount, type, targetId = null) {
	await ensureEconTables(env.DB);
	try {
		await env.DB.prepare(
			`INSERT INTO user_transactions (user_id, amount, type, target_id, created_at)
			 VALUES (?, ?, ?, ?, ?)`,
		)
			.bind(userId.toString(), amount, type, targetId ? targetId.toString() : null, Date.now())
			.run();
	} catch (e) {
		console.error('logTransaction failed:', e);
	}
}

export function getDynamicAllowedLoss(userCoins, isPremium = false) {
	// FIXED: Premium users have unlimited daily loss limits
	if (isPremium) return Infinity;

	const headroom = userCoins - 100;
	if (headroom <= 0) return 0;

	const dynamicLimit = Math.max(100, Math.floor(userCoins * 0.3));
	return Math.min(dynamicLimit, headroom);
}

export async function getDailyNetLoss(db, userId) {
	const date = new Date().toISOString().split('T')[0];
	const key = `bj_net_loss:${date}:${userId}`;
	const row = await db.prepare('SELECT expires_at FROM cooldowns WHERE key = ?').bind(key).first();
	return row ? row.expires_at : 0;
}

export async function updateDailyNetLoss(db, userId, change) {
	const date = new Date().toISOString().split('T')[0];
	const key = `bj_net_loss:${date}:${userId}`;
	const current = await getDailyNetLoss(db, userId);
	const next = current + change;
	await db.prepare('INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES (?, ?)').bind(key, next).run();
	return next;
}
