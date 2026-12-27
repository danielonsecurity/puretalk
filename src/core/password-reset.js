// src/core/password-reset.js
//
// Setting a new password with a link that works once: mailed to the account's address
// ("Forgot password?"), or made by an admin (admin panel, `puretalk-admin reset-link`)
// for servers without email. The code comes after a # in the link, so it never reaches
// server logs, and only its hash is stored.

import { hashCode, newCode } from '../config/signups.js';
import { hashPassword } from '../handlers/api/crypto.js';
import { emailProvider, instanceHost, sendEmail } from '../platform/email.js';

const HOUR_MS = 3600_000;
export const EMAIL_LINK_MS = HOUR_MS;
export const ADMIN_LINK_MS = 24 * HOUR_MS;
export const MIN_PASSWORD = 8;
const MAX_PASSWORD = 200;

/** 'email': people can ask for a link themselves. 'admin': their admin makes one. */
export const resetMode = (env) => (emailProvider(env) === 'off' ? 'admin' : 'email');

const linkFor = (env, code) => `${String(env.WEBAPP_URL || env.PUBLIC_BASE_URL || 'https://app.puretalk.chat').replace(/\/$/, '')}/#reset=${code}`;

async function store(env, userId, code, { byEmail, ms }) {
	const now = Date.now();
	await env.DB.prepare('INSERT OR REPLACE INTO password_resets (user_id, code_hash, by_email, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
		.bind(userId, await hashCode(code), byEmail ? 1 : 0, now + ms, now)
		.run();
}

/** A link for the admin to pass on. A new one replaces the old. */
export async function adminResetLink(env, userId) {
	const code = newCode();
	await store(env, userId, code, { byEmail: false, ms: ADMIN_LINK_MS });
	return linkFor(env, code);
}

/** Mails a link if the address has an account. Callers never tell whether it did. */
export async function mailResetLink(env, email, ip) {
	if (resetMode(env) !== 'email' || typeof email !== 'string' || email.length > 254) return;
	const row = await env.DB.prepare('SELECT id, email FROM users WHERE email = ?').bind(email.trim().toLowerCase()).first();
	if (!row) return;
	const code = newCode();
	const host = instanceHost(env);
	const r = await sendEmail(env, {
		to: row.email,
		ip,
		subject: `New password for ${host}`,
		text: `Hello,\n\nSomeone asked for a new password for your account on ${host}. To choose one, open this link:\n\n${linkFor(env, code)}\n\nIt works once, for an hour. If it wasn't you, ignore this email: your password stays the same.`,
	});
	// Stored only once it's on its way: a refused request must not end an earlier link.
	if (r.ok) await store(env, row.id, code, { byEmail: true, ms: EMAIL_LINK_MS });
	else console.error('[RESET-MAIL-FAIL]', r.error);
}

/** @returns {Promise<{ userId: string } | { error: string, message: string }>} */
export async function resetPassword(env, code, password) {
	if (typeof password !== 'string' || password.length < MIN_PASSWORD || password.length > MAX_PASSWORD) {
		return { error: 'bad_password', message: `Choose a password of at least ${MIN_PASSWORD} characters.` };
	}
	const bad = { error: 'bad_link', message: 'This link has expired or was used already. Ask for a new one.' };
	if (typeof code !== 'string' || !/^[a-f0-9]{32}$/.test(code)) return bad;
	// Deleting it is what makes it work once, also for two requests at the same time.
	const link = await env.DB.prepare('DELETE FROM password_resets WHERE code_hash = ? AND expires_at > ? RETURNING user_id, by_email').bind(await hashCode(code), Date.now()).first();
	if (!link) return bad;
	const userId = link.user_id;
	await env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(await hashPassword(password), userId).run();
	if (link.by_email) {
		// They opened a link sent to the address, which is what verifying it takes.
		await env.DB.prepare("UPDATE users SET account_status = 'registered' WHERE id = ? AND account_status = 'unverified'").bind(userId).run();
		await env.DB.prepare('DELETE FROM email_verifications WHERE user_id = ?').bind(userId).run();
	}
	// Whoever was logged in is out: every session, and the connections already open.
	await env.DB.prepare('DELETE FROM user_sessions WHERE user_id = ?').bind(userId).run();
	const { deliverToWeb } = await import('../platform/realtime.js');
	await deliverToWeb(env, userId, [{ type: 'session_terminated', reason: 'password_changed' }]);
	return { userId };
}
