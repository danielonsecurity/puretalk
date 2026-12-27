// src/platform/email.js
//
// Outgoing email (account verification, new passwords). Pick one with EMAIL_PROVIDER:
//
//   resend   RESEND_API_KEY (+ EMAIL_FROM on a domain verified with Resend)
//   smtp     SMTP_HOST, SMTP_PORT (587/465), SMTP_USER, SMTP_PASS, SMTP_SECURE
//            (Node servers; any mail account or relay)
//   off      no email at all
//
// Without EMAIL_PROVIDER: resend if RESEND_API_KEY is set, else smtp if
// SMTP_HOST is set, else off.
//
// EMAIL_VERIFICATION=off skips verification entirely: new accounts are
// verified at once (sensible for private or invite-only instances).
//
// Anyone can type in someone else's address, so mails are limited per recipient and per
// sender, EMAIL_DAILY_LIMIT caps the server's total, and they contain nothing a user wrote.

import { hashCode } from '../config/signups.js';

const DAY_MS = 86400_000;
const PER_RECIPIENT = 5; // a day
const PER_IP = 10; // an hour

let smtpDriver = null;
/** The Node server registers its SMTP client here (Workers can't open raw SMTP connections). */
export function setSmtpDriver(fn) {
	smtpDriver = fn;
}

export function emailProvider(env) {
	const p = (env.EMAIL_PROVIDER || '').toLowerCase();
	if (p) return p;
	if (env.RESEND_API_KEY) return 'resend';
	if (env.SMTP_HOST) return 'smtp';
	return 'off';
}

export function verificationRequired(env) {
	return String(env.EMAIL_VERIFICATION || 'on').toLowerCase() !== 'off';
}

export function emailFrom(env) {
	return env.EMAIL_FROM || 'PureTalk <noreply@puretalk.chat>'; // set EMAIL_FROM on your own server
}

/** One plain address: no list, no line breaks (which would reach the SMTP connection). */
export const validEmail = (v) => typeof v === 'string' && v.length <= 254 && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/i.test(v);

/** The address people know this server by. Mails name it, not the brand, which an admin can set to anything. */
export function instanceHost(env) {
	try {
		return new URL(env.PUBLIC_BASE_URL || 'https://puretalk.chat').host;
	} catch {
		return 'puretalk.chat';
	}
}

/** Counts one more mail; false if that is too many. (withinLimits() clears the old counts.) */
async function count(env, key, max, ms) {
	const row = await env.DB.prepare(
		'INSERT INTO mail_counts (key, n, expires_at) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET n = n + 1 RETURNING n',
	)
		.bind(key, Date.now() + ms)
		.first();
	return row.n <= max;
}

async function withinLimits(env, to, ip) {
	await env.DB.prepare('DELETE FROM mail_counts WHERE expires_at <= ?').bind(Date.now()).run();
	if (ip && ip !== '127.0.0.1' && !(await count(env, `ip:${await hashCode(ip)}`, PER_IP, DAY_MS / 24))) return false;
	if (!(await count(env, `to:${await hashCode(to.toLowerCase())}`, PER_RECIPIENT, DAY_MS))) return false;
	const total = Number(env.EMAIL_DAILY_LIMIT);
	return !(total > 0) || (await count(env, 'all', total, DAY_MS));
}

/** ip: whose request this mail comes from. @returns {Promise<{ ok: boolean, error?: string }>} */
export async function sendEmail(env, { to, subject, text, ip }) {
	const provider = emailProvider(env);
	try {
		if (provider === 'off') return { ok: false, error: 'email is off' };
		if (!validEmail(to)) return { ok: false, error: 'not an email address' };
		if (!(await withinLimits(env, to, ip))) return { ok: false, error: 'too many mails, try later' };
		if (provider === 'resend') {
			if (!env.RESEND_API_KEY) return { ok: false, error: 'RESEND_API_KEY missing' };
			const res = await fetch('https://api.resend.com/emails', {
				method: 'POST',
				headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
				body: JSON.stringify({ from: emailFrom(env), to: [to], subject, text }),
			});
			if (!res.ok) return { ok: false, error: `resend ${res.status}: ${JSON.stringify(await res.json().catch(() => ({})))}` };
			return { ok: true };
		}
		if (provider === 'smtp') {
			if (!smtpDriver) return { ok: false, error: 'SMTP is only available on the Node server' };
			await smtpDriver(env, { from: emailFrom(env), to, subject, text });
			return { ok: true };
		}
		return { ok: false, error: 'email is off' };
	} catch (e) {
		return { ok: false, error: e?.message || String(e) };
	}
}

/** Creates a verification token and mails the link. */
export async function sendVerificationEmail(env, { userId, email, ip }) {
	const token = crypto.randomUUID();
	await env.DB.prepare('INSERT OR REPLACE INTO email_verifications (user_id, token, expires_at) VALUES (?, ?, ?)')
		.bind(userId, token, Date.now() + 24 * 60 * 60 * 1000)
		.run();
	const base = (env.PUBLIC_BASE_URL || 'https://puretalk.chat').replace(/\/$/, '');
	const r = await sendEmail(env, {
		to: email,
		ip,
		subject: `Verify your account on ${instanceHost(env)}`,
		text: `Hello,\n\nPlease verify your email address by opening this link:\n\n${base}/api/auth/verify?token=${token}\n\nThe link expires in 24 hours. If you didn't sign up, ignore this email.`,
	});
	if (!r.ok) console.error('[EMAIL-VERIFY-FAIL]', r.error);
	return r;
}
