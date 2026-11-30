// src/core/clubs.js

import {
	getClub,
	saveClub,
	getClubEmployees,
	getClubMsgCount,
	getUser,
	saveUser,
	logTransaction,
	trackEconomy,
	getRoomRoster,
} from '../lib/db.js';
import { sendMessageHTML } from '../lib/telegram.js';
import { esc } from '../lib/utils.js';

const MIN_PAYROLL_MESSAGES = 15; // Requires 15 active chat messages in the room to qualify [1]

export async function processClubPayroll(env, clubId, employeeId, token) {
	const club = await getClub(env.DB, clubId);
	if (!club) return { success: false, err: 'Club not found.' };

	const empRow = await env.DB.prepare('SELECT * FROM club_employees WHERE club_id = ? AND user_id = ?')
		.bind(clubId, employeeId.toString())
		.first();

	if (!empRow) return { success: false, err: 'Employee not found.' };

	// Verify Decent Job Quota
	const msgCount = await getClubMsgCount(env.DB, clubId, employeeId);
	if (msgCount < MIN_PAYROLL_MESSAGES) {
		return { success: false, err: `Decent job check failed! Only sent ${msgCount}/${MIN_PAYROLL_MESSAGES} messages.` };
	}

	const salary = empRow.salary;
	if (club.balance < salary) {
		return { success: false, err: 'Insufficient company vault funds to process salary!' };
	}

	let employee = await getUser(env, employeeId);
	if (!employee) return { success: false, err: 'Failed to load employee profile.' };

	// Transaction: Vault to Wallet
	club.balance -= salary;
	employee.wallet.coins = (employee.wallet.coins || 0) + salary;

	await saveClub(env.DB, club);
	await saveUser(env, employeeId, employee);

	// Log transaction and reset weekly message quota
	await logTransaction(env, employeeId, salary, `club_salary_${clubId}`, club.roomId);
	await env.DB.prepare('UPDATE club_messages_count SET msg_count = 0 WHERE club_id = ? AND user_id = ?')
		.bind(clubId, employeeId.toString())
		.run();
	await env.DB.prepare('UPDATE club_employees SET last_paid_at = ? WHERE club_id = ? AND user_id = ?')
		.bind(Date.now(), clubId, employeeId.toString())
		.run();

	const alertMsg = `💰 <b>Salary Received!</b>\n\nYou have been paid your weekly salary of <b>+${salary} 🪙</b> by <b>${esc(club.title)}</b>! Your message count has been reset.`;
	await sendMessageHTML(employeeId, alertMsg, token).catch(() => {});

	return { success: true, salary };
}

// ============================================================
// Clubs: rules shared by Telegram and the web
// ============================================================
//
// - Anyone verified whose account is a week old can open one for CREATE_COST.
// - Entry tickets (owner's prices); everyone gets one free visit per club first.
// - What people pay inside goes 80% to the club's treasury (20% leaves the
//   economy); the owner withdraws it to their wallet.
// - Every Monday the 5 most active clubs of last week get WEEKLY_PRIZES into
//   their treasury. Active = different people (not the owner, staff or bots)
//   who wrote at least ACTIVE_MIN_MESSAGES there that week.


export const CREATE_COST = 200;
export const MIN_ACCOUNT_AGE_MS = 7 * 24 * 3600 * 1000;
export const TRIAL_MS = 30 * 60 * 1000;
export const OWNER_SHARE = 0.8;
export const WEEKLY_PRIZES = [1000, 600, 400, 250, 150];
export const ACTIVE_MIN_MESSAGES = 3;
export const MIN_SCORE_FOR_PRIZE = 3;
const DAY = 24 * 3600 * 1000;

/** Monday-based week number (weeks since 1970). */
export const weekOf = (ms = Date.now()) => Math.floor((ms / DAY + 3) / 7);
export const weekStart = (week) => (week * 7 - 3) * DAY;

/** The owner, by account (older clubs stored a Telegram id; both are accepted). */
export function isClubOwner(club, user, chatId = null) {
	if (!club || !user) return false;
	const o = String(club.ownerId);
	return o === String(user.id) || (chatId !== null && o === String(chatId)) || (user.telegramId && o === String(user.telegramId));
}

export async function isClubEmployee(env, clubId, userId) {
	return !!(await env.DB.prepare('SELECT 1 FROM club_employees WHERE club_id = ? AND user_id = ?').bind(clubId, String(userId)).first());
}

/** Can open a club? { ok } or { ok: false, message }. */
export function canCreateClub(user, now = Date.now()) {
	if (!user?.profile?.setupCompleted || user.groupOnly) return { ok: false, message: '❌ Finish your profile first.' };
	if ((user.account_status || 'registered') !== 'registered') return { ok: false, message: '❌ Verify your account (email) first.' };
	if (user.createdAt && now - user.createdAt < MIN_ACCOUNT_AGE_MS) {
		const days = Math.ceil((MIN_ACCOUNT_AGE_MS - (now - user.createdAt)) / DAY);
		return { ok: false, message: `❌ Your account needs to be a week old to open a club (${days} more day${days === 1 ? '' : 's'}).` };
	}
	if ((user.wallet?.coins || 0) < CREATE_COST) return { ok: false, message: `❌ Opening a club costs ${CREATE_COST} 🪙.` };
	return { ok: true };
}

/** Does this person have a way in (owner, employee, premium, ticket, or a running free visit)? */
export async function hasEntry(env, club, user, chatId = null, now = Date.now()) {
	if (isClubOwner(club, user, chatId) || user.wallet?.isPremium || user.isAdmin || user.isMod) return true;
	if (await isClubEmployee(env, club.id, user.id)) return true;
	const row = await env.DB.prepare('SELECT expires_at FROM club_memberships WHERE club_id = ? AND user_id = ?').bind(club.id, user.id).first();
	return !!row && (row.expires_at === 0 || row.expires_at > now);
}

export async function trialUsed(env, clubId, userId) {
	return !!(await env.DB.prepare('SELECT 1 FROM club_trials WHERE club_id = ? AND user_id = ?').bind(clubId, String(userId)).first());
}

/** The free first visit: a 30-minute pass, once per club. */
export async function startTrial(env, club, user, now = Date.now()) {
	if (await trialUsed(env, club.id, user.id)) return { ok: false, message: '❌ You already had your free visit here. Get a ticket to come back.' };
	await env.DB.prepare('INSERT INTO club_trials (club_id, user_id, created_at) VALUES (?, ?, ?)').bind(club.id, user.id, now).run();
	await env.DB.prepare(
		`INSERT INTO club_memberships (club_id, user_id, expires_at) VALUES (?, ?, ?)
		 ON CONFLICT(club_id, user_id) DO UPDATE SET expires_at = MAX(club_memberships.expires_at, excluded.expires_at)`,
	)
		.bind(club.id, user.id, now + TRIAL_MS)
		.run();
	return { ok: true };
}

/** Someone paid `amount` inside the club: 80% to the treasury, the rest leaves the economy. */
export async function clubIncome(env, club, amount) {
	const share = Math.floor(amount * OWNER_SHARE);
	await env.DB.prepare('UPDATE clubs SET balance = balance + ? WHERE id = ?').bind(share, club.id).run();
	club.balance = (club.balance || 0) + share;
	return share;
}

/** The owner takes coins from the treasury into their wallet. */
export async function withdraw(env, user, clubId, amount, chatId = null) {
	const club = await getClub(env.DB, clubId);
	if (!club) return { ok: false, message: '❌ Club not found.' };
	if (!isClubOwner(club, user, chatId)) return { ok: false, message: '❌ Only the owner can withdraw.' };
	amount = Math.floor(Number(amount));
	if (!amount || amount <= 0) return { ok: false, message: '❌ Enter a positive number.' };
	const res = await env.DB.prepare('UPDATE clubs SET balance = balance - ? WHERE id = ? AND balance >= ?').bind(amount, clubId, amount).run();
	if (!res.meta?.changes) return { ok: false, message: `❌ The treasury has only ${club.balance} 🪙.` };
	const fresh = await getUser(env, user.id);
	fresh.wallet.coins = (fresh.wallet.coins || 0) + amount;
	await saveUser(env, user.id, fresh);
	user.wallet.coins = fresh.wallet.coins;
	await logTransaction(env, user.id, amount, `club_withdraw_${clubId}`);
	return { ok: true, amount, balance: club.balance - amount };
}

/** A message in a club room (handlers/relay.js): for payroll and the weekly ranking. */
export async function noteClubMessage(env, clubId, userId, now = Date.now()) {
	await env.DB.batch([
		env.DB.prepare(
			`INSERT INTO club_messages_count (club_id, user_id, msg_count) VALUES (?, ?, 1)
			 ON CONFLICT(club_id, user_id) DO UPDATE SET msg_count = msg_count + 1`,
		).bind(clubId, String(userId)),
		env.DB.prepare(
			`INSERT INTO club_activity (club_id, user_id, week, messages) VALUES (?, ?, ?, 1)
			 ON CONFLICT(club_id, user_id, week) DO UPDATE SET messages = messages + 1`,
		).bind(clubId, String(userId), weekOf(now)),
	]);
}

/** Clubs ranked by active people in `week`: [{ clubId, title, score, messages }]. */
export async function clubRanking(env, week = weekOf()) {
	const { results } = await env.DB.prepare(
		`SELECT a.club_id, c.title, COUNT(*) score, SUM(a.messages) messages
		 FROM club_activity a JOIN clubs c ON c.id = a.club_id
		 WHERE a.week = ? AND a.messages >= ? AND a.user_id != c.owner_id
		   AND a.user_id NOT IN (SELECT user_id FROM bots)
		   AND a.user_id NOT IN (SELECT user_id FROM club_employees WHERE club_id = a.club_id)
		   AND a.user_id NOT IN (SELECT id FROM users WHERE is_admin = 1 OR is_mod = 1)
		 GROUP BY a.club_id ORDER BY score DESC, messages DESC LIMIT 10`,
	)
		.bind(week, ACTIVE_MIN_MESSAGES)
		.all();
	return (results || []).map((r) => ({ clubId: r.club_id, title: r.title, score: r.score, messages: r.messages }));
}

/** Mondays: last week's top clubs get their prizes (once per week). */
export async function clubRewardsTick(env, token, now = Date.now()) {
	const last = weekOf(now) - 1;
	if (await env.DB.prepare('SELECT 1 FROM club_rewards WHERE week = ? LIMIT 1').bind(last).first()) return [];
	const done = await env.DB.prepare('SELECT 1 FROM cooldowns WHERE key = ?').bind(`club_rewards:${last}`).first();
	if (done) return [];
	await env.DB.prepare('INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES (?, ?)').bind(`club_rewards:${last}`, now + 30 * DAY).run();
	const ranked = (await clubRanking(env, last)).filter((r) => r.score >= MIN_SCORE_FOR_PRIZE).slice(0, WEEKLY_PRIZES.length);
	const paid = [];
	for (const [i, r] of ranked.entries()) {
		const amount = WEEKLY_PRIZES[i];
		await env.DB.prepare('INSERT OR IGNORE INTO club_rewards (week, club_id, rank, score, amount, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind(last, r.clubId, i + 1, r.score, amount, now).run();
		await env.DB.prepare('UPDATE clubs SET balance = balance + ? WHERE id = ?').bind(amount, r.clubId).run();
		await trackEconomy(env, amount, 'faucet').catch(() => {});
		paid.push({ ...r, rank: i + 1, amount });
	}
	if (!paid.length) return paid;
	const medal = (n) => ['🥇', '🥈', '🥉', '4.', '5.'][n - 1];
	const board = paid.map((p) => `${medal(p.rank)} <b>${esc(p.title)}</b>: ${p.score} active people → +${p.amount} 🪙`).join('\n');
	const txt = `🏆 <b>Club of the week</b>\n\n${board}\n\nPrizes went to the clubs' treasuries. Open a club or make yours busier for next Monday: Hub → All rooms → 🏢 Clubs.`;
	for (const p of paid) {
		const club = await getClub(env.DB, p.clubId);
		if (club) await sendMessageHTML(club.ownerId, `🏆 <b>${esc(p.title)}</b> came ${medal(p.rank)} this week with ${p.score} active people: <b>+${p.amount} 🪙</b> in its treasury.\n\n${board}`, token).catch(() => {});
		const { results: members } = await env.DB.prepare('SELECT user_id FROM room_members WHERE room_id = ?').bind(p.clubId).all();
		for (const m of members || []) if (m.user_id !== club?.ownerId) await sendMessageHTML(m.user_id, txt, token, { disable_notification: true, _meta: { kind: 'system', room_event: 'club_rewards', room_id: p.clubId } }).catch(() => {});
	}
	for (const room of ['global_sfw_lounge', 'global_nsfw_den']) {
		const { results: members } = await env.DB.prepare('SELECT user_id FROM room_members WHERE room_id = ?').bind(room).all();
		for (const m of members || []) await sendMessageHTML(m.user_id, txt, token, { disable_notification: true, _meta: { kind: 'system', room_event: 'club_rewards', room_id: room } }).catch(() => {});
	}
	return paid;
}

