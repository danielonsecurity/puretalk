// src/platform/email.js
//
// Outgoing email (account verification). Pick one with EMAIL_PROVIDER:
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

/** @returns {Promise<{ ok: boolean, error?: string }>} */
export async function sendEmail(env, { to, subject, text }) {
	const provider = emailProvider(env);
	try {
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
export async function sendVerificationEmail(env, { userId, email, nickname }) {
	const token = crypto.randomUUID();
	await env.DB.prepare('INSERT OR REPLACE INTO email_verifications (user_id, token, expires_at) VALUES (?, ?, ?)')
		.bind(userId, token, Date.now() + 24 * 60 * 60 * 1000)
		.run();
	const base = (env.PUBLIC_BASE_URL || 'https://puretalk.chat').replace(/\/$/, '');
	const r = await sendEmail(env, {
		to: email,
		subject: `Verify your ${(await import('../config/brand.js')).brandName()} account`,
		text: `Hello ${nickname},\n\nPlease verify your email address by opening this link:\n\n${base}/api/auth/verify?token=${token}\n\nThe link expires in 24 hours. If you didn't sign up, ignore this email.`,
	});
	if (!r.ok) console.error('[EMAIL-VERIFY-FAIL]', r.error);
	return r;
}
