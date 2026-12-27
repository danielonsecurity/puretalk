// src/handlers/api/auth_handlers.js
import { brandName } from '../../config/brand.js';
import { saveUser, getUser, resolveIdentity } from '../../lib/db.js';
import { freshUser } from '../../core/user.js';
import { hashPassword, verifyPassword, verifyTelegramHash, verifyGoogleIdToken } from './crypto.js';
import { mediaPublicUrl, createUploadUrl, MAX_UPLOAD_BYTES } from '../../platform/storage.js';
import { getCorsHeaders, getSessionUser } from './permissions.js';
import { esc } from '../../lib/utils.js';
import { countUp, sender, loginAttempt } from '../../lib/limits.js';
import { hashCode } from '../../config/signups.js';
import { t } from '../../config/locales.js';

export async function handleGuestAuth(request, env) {
	const who = sender(request.headers.get('CF-Connecting-IP'));
	if (who && !(await countUp(env, `guest-ip:${await hashCode(who)}`, 30, 10 * 60 * 1000))) {
		return new Response(
			JSON.stringify({
				error: 'Too Many Requests',
				message: 'Identity generation limit reached. Please try again in a few minutes.',
			}),
			{ status: 429, headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) } },
		);
	}

	const body = await request.json().catch(() => ({}));
	const { refuseSignup } = await import('../../config/signups.js');
	const refused = await refuseSignup(env, body.invite, { guest: true });
	if (refused) return refused;
	const age = body.age;
	const nsfwEnabled = body.nsfwEnabled;

	const userId = crypto.randomUUID();
	const sessionId = crypto.randomUUID();

	const user = freshUser();
	user.id = userId;
	user.account_status = 'guest';
	user.wallet.coins = 0;
	user.wallet.welcomeClaimed = false;

	// 🎯 FIXED: Mark guest onboarding as complete immediately inside DB
	user.profile.setupCompleted = true;

	// Apply onboarding parameters dynamically
	if (age && !isNaN(Number(age))) {
		user.profile.age = String(age);
		const { nsfwAllowed } = await import('../../config/instance.js');
		if (Number(age) >= 18 && nsfwEnabled !== undefined) {
			const on = !!nsfwEnabled && nsfwAllowed();
			user.profile.nsfwEnabled = on;
			user.profile.ageMin = on ? 18 : 13;
		}
	}

	let isUnique = false;
	let username = '';
	while (!isUnique) {
		username = `Guest_${Math.floor(100000 + Math.random() * 900000)}`;
		const row = await env.DB.prepare('SELECT 1 FROM users WHERE nickname = ?').bind(username).first();
		if (!row) isUnique = true;
	}
	user.profile.nickname = username;

	await saveUser(env, userId, user);

	const expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
	await env.DB.prepare('INSERT INTO user_sessions (session_id, user_id, expires_at) VALUES (?, ?, ?)')
		.bind(sessionId, userId, expiresAt)
		.run();

	return new Response(
		JSON.stringify({
			message: 'Guest account created successfully',
			user_id: userId,
			session_id: sessionId,
			username: username,
			account_status: 'guest',
			nsfw_enabled: user.profile.nsfwEnabled,
		}),
		{ status: 201, headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) } },
	);
}

export async function handleRegister(request, env) {
	try {
		const body = await request.json().catch(() => ({}));
		const { email, password, username } = body;

		if (!email || !password || !username) {
			return new Response(JSON.stringify({ error: 'Bad Request', message: 'All fields are required.' }), {
				status: 400,
				headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
			});
		}

		const { validEmail } = await import('../../platform/email.js');
		if (!validEmail(email) || typeof password !== 'string' || typeof username !== 'string') {
			return new Response(JSON.stringify({ error: 'Bad Request', message: 'Enter a valid email address.' }), {
				status: 400,
				headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
			});
		}

		const existingEmail = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email.toLowerCase()).first();
		if (existingEmail) {
			return new Response(JSON.stringify({ error: 'Conflict', message: 'Email already registered.' }), {
				status: 409,
				headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
			});
		}

		// A guest here is in already; a new server's first account needs its setup link either way.
		const { refuseSignup, signupMode } = await import('../../config/signups.js');
		if (!(await getSessionUser(request, env)) || (await signupMode(env)) === 'setup') {
			const refused = await refuseSignup(env, body.invite);
			if (refused) return refused;
		}

		const passwordHash = await hashPassword(password);
		const cleanNick = username
			.replace(/<[^>]*>?/gm, '')
			.trim()
			.substring(0, 20);
		const existingNick = await env.DB.prepare('SELECT 1 FROM users WHERE nickname = ?').bind(cleanNick).first();
		const finalNick = existingNick ? `${cleanNick}_${Math.floor(1000 + Math.random() * 9000)}` : cleanNick;

		const user = await getSessionUser(request, env);

		let userId;
		if (user && user.account_status === 'guest') {
			userId = user.id;
			await env.DB.prepare("UPDATE users SET email = ?, password_hash = ?, nickname = ?, account_status = 'unverified' WHERE id = ?")
				.bind(email.toLowerCase(), passwordHash, finalNick, userId)
				.run();

			user.profile.nickname = finalNick;
			user.account_status = 'unverified';
			await saveUser(env, userId, user);
		} else {
			userId = crypto.randomUUID();
			const userObj = freshUser();
			userObj.id = userId;
			userObj.profile.nickname = finalNick;
			userObj.account_status = 'unverified';

			await saveUser(env, userId, userObj);
			await env.DB.prepare("UPDATE users SET email = ?, password_hash = ?, account_status = 'unverified' WHERE id = ?")
				.bind(email.toLowerCase(), passwordHash, userId)
				.run();
		}

		// A brand-new instance: its first account becomes the admin.
		await (await import('../../config/instance.js')).claimFirstAdmin(env, userId);

		// Verification by email, unless the instance turned it off (EMAIL_VERIFICATION=off).
		const mail = await import('../../platform/email.js');
		let accountStatus = 'unverified';
		let mailSent = false;
		if (!mail.verificationRequired(env)) {
			accountStatus = 'registered';
			await env.DB.prepare("UPDATE users SET account_status = 'registered' WHERE id = ?").bind(userId).run();
		} else {
			mailSent = (await mail.sendVerificationEmail(env, { userId, email: email.toLowerCase(), ip: request.headers.get('CF-Connecting-IP') })).ok;
		}

		const sessionId = crypto.randomUUID();
		const sessionExpiresAt = Date.now() + 14 * 24 * 60 * 60 * 1000;

		await env.DB.prepare('INSERT INTO user_sessions (session_id, user_id, expires_at) VALUES (?, ?, ?)')
			.bind(sessionId, userId, sessionExpiresAt)
			.run();

		return new Response(
			JSON.stringify({
				message:
					accountStatus === 'registered'
						? 'Registration complete.'
						: mailSent
							? 'Registration complete. Verification mail sent.'
							: 'Registration complete, but the verification mail could not be sent. Ask the instance admin.',
				user_id: userId,
				session_id: sessionId,
				username: finalNick,
				account_status: accountStatus,
				verification_mail_sent: mailSent,
			}),
			{ status: 201, headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) } },
		);
	} catch (err) {
		return new Response(JSON.stringify({ error: 'Internal Server Error', message: err.message }), {
			status: 500,
			headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
		});
	}
}

export async function createSession(env, userId, request) {
	const sessionId = crypto.randomUUID();
	const expiresAt = Date.now() + 14 * 24 * 60 * 60 * 1000; // 14 Days

	await env.DB.prepare('INSERT INTO user_sessions (session_id, user_id, expires_at) VALUES (?, ?, ?)')
		.bind(sessionId, userId, expiresAt)
		.run();

	return sessionId;
}

export async function handleLogin(request, env) {
	try {
		const body = await request.json().catch(() => ({}));
		const { email, password } = body;

		if (!email || !password) {
			return new Response(JSON.stringify({ error: 'Bad Request', message: 'Missing fields.' }), {
				status: 400,
				headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
			});
		}

		if (typeof email !== 'string' || email.length > 254 || typeof password !== 'string' || password.length > 1000) {
			return Response.json({ error: 'Unauthorized', message: 'Invalid email or password.' }, { status: 401, headers: getCorsHeaders(request) });
		}
		const { loginAttempt } = await import('../../lib/limits.js');
		const attempt = await loginAttempt(env, email.toLowerCase(), request.headers.get('CF-Connecting-IP'));
		if (!attempt.ok) {
			return Response.json(
				{ error: 'Too Many Requests', message: 'Too many attempts. Wait a while, or set a new password with "Forgot password?".' },
				{ status: 429, headers: getCorsHeaders(request) },
			);
		}

		const row = await env.DB.prepare('SELECT id, password_hash, nickname, account_status FROM users WHERE email = ?')
			.bind(email.toLowerCase())
			.first();

		if (!row || !row.password_hash) {
			return new Response(JSON.stringify({ error: 'Unauthorized', message: 'Invalid email or password.' }), {
				status: 401,
				headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
			});
		}

		const isMatch = await verifyPassword(password, row.password_hash);
		if (!isMatch) {
			return new Response(JSON.stringify({ error: 'Unauthorized', message: 'Invalid email or password.' }), {
				status: 401,
				headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
			});
		}

		await attempt.worked();
		const sessionId = await createSession(env, row.id, request);

		return new Response(
			JSON.stringify({
				message: 'Login successful',
				user_id: row.id,
				session_id: sessionId,
				username: row.nickname,
				account_status: row.account_status,
			}),
			{ status: 200, headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) } },
		);
	} catch (err) {
		return new Response(JSON.stringify({ error: 'Internal Server Error', message: err.message }), {
			status: 500,
			headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
		});
	}
}

export async function handleVerify(request, env) {
	try {
		const url = new URL(request.url);
		const token = url.searchParams.get('token');

		if (!token) {
			return new Response('Verification token missing.', { status: 400 });
		}

		const record = await env.DB.prepare('SELECT user_id, expires_at FROM email_verifications WHERE token = ?').bind(token).first();

		if (!record) {
			return new Response('Invalid or expired verification link.', { status: 400 });
		}

		if (record.expires_at < Date.now()) {
			await env.DB.prepare('DELETE FROM email_verifications WHERE token = ?').bind(token).run();
			return new Response('Verification link expired.', { status: 400 });
		}

		const userId = record.user_id;

		await env.DB.prepare("UPDATE users SET account_status = 'registered' WHERE id = ?").bind(userId).run();

		await env.DB.prepare('DELETE FROM email_verifications WHERE user_id = ?').bind(userId).run();

		const user = await getUser(env, userId);
		if (user) {
			user.account_status = 'registered';
			await saveUser(env, userId, user);
		}

		const html = `
			<!DOCTYPE html>
			<html lang="en">
			<head>
				<meta charset="UTF-8">
				<meta name="viewport" content="width=device-width, initial-scale=1.0">
				<title>Verification Complete - ${esc(brandName())}</title>
				<style>
					body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; background-color: #f8fafc; }
					.card { text-align: center; background: white; padding: 40px; border-radius: 24px; box-shadow: 0 10px 25px rgba(0,0,0,0.05); border: 1px solid #e2e8f0; max-width: 400px; }
					h1 { color: #1e293b; margin-bottom: 8px; }
					p { color: #64748b; font-size: 14px; line-height: 1.6; margin-bottom: 24px; }
					.btn { background-color: #6366f1; color: white; padding: 12px 24px; border-radius: 12px; text-decoration: none; font-weight: bold; display: inline-block; transition: background 0.2s; }
					.btn:hover { background-color: #4f46e5; }
				</style>
			</head>
			<body>
				<div class="card">
					<div style="font-size: 48px; margin-bottom: 16px;">🎉</div>
					<h1>Email Verified!</h1>
					<p>Your account on ${esc(brandName())} has been successfully activated. You can now return to the app and enjoy all features.</p>
					<a href="${esc(env.WEBAPP_URL || 'https://app.puretalk.chat')}" class="btn">Open ${esc(brandName())}</a>
				</div>
			</body>
			</html>
		`;

		return new Response(html, { headers: { 'Content-Type': 'text/html' } });
	} catch (err) {
		return new Response('Verification failed.', { status: 500 });
	}
}

export async function handleTelegramAuth(request, env) {
	try {
		// (invite isn't Telegram's, so it isn't in what it signed)
		const { invite, ...payload } = await request.json().catch(() => ({}));
		const isValid = await verifyTelegramHash(payload, env.BOT_TOKEN);
		if (!isValid) {
			return new Response(JSON.stringify({ error: 'Unauthorized', message: 'Telegram verification failed.' }), {
				status: 401,
				headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
			});
		}

		const tgId = payload.id.toString();
		const tgUsername = payload.username || `TG_${payload.first_name || 'User'}`;

		// 🎯 FIXED: Query existing account mapping through transparent resolver to prevent UNIQUE conflicts
		let finalId = await resolveIdentity(env, tgId);
		if (finalId && (await getUser(env, finalId))?.groupOnly) {
			const refused = await (await import('../../config/signups.js')).refuseSignup(env, invite);
			if (refused) return refused;
		}

		if (!finalId) {
			const activeUser = await getSessionUser(request, env);
			const { refuseSignup, signupMode } = await import('../../config/signups.js');
			if (!activeUser || (await signupMode(env)) === 'setup') {
				const refused = await refuseSignup(env, invite);
				if (refused) return refused;
			}
			finalId = activeUser ? activeUser.id : crypto.randomUUID();

			// Bind mapping row
			await env.DB.prepare('INSERT INTO identities (id, telegram_id, created_at) VALUES (?, ?, ?)').bind(finalId, tgId, Date.now()).run();

			if (!activeUser) {
				const userObj = freshUser();
				userObj.id = finalId;
				userObj.profile.nickname = tgUsername;
				userObj.account_status = 'registered';
				await saveUser(env, finalId, userObj);
			} else {
				await env.DB.prepare("UPDATE users SET nickname = ?, account_status = 'registered' WHERE id = ?").bind(tgUsername, finalId).run();
				activeUser.profile.nickname = tgUsername;
				activeUser.account_status = 'registered';
				await saveUser(env, finalId, activeUser);
			}
			await (await import('../../config/instance.js')).claimFirstAdmin(env, finalId);
		}

		const sessionId = await createSession(env, finalId, request);

		return new Response(
			JSON.stringify({
				message: 'Telegram authentication successful',
				user_id: finalId,
				session_id: sessionId,
				username: tgUsername,
				account_status: 'registered',
			}),
			{ status: 200, headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) } },
		);
	} catch (err) {
		console.error('[TELEGRAM-AUTH-FAIL]', err);
		return new Response(JSON.stringify({ error: 'Internal Server Error', message: err.message }), {
			status: 500,
			headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
		});
	}
}

export async function handleGoogleAuth(request, env) {
	try {
		const { idToken, invite } = await request.json().catch(() => ({}));
		if (!idToken) {
			return new Response(JSON.stringify({ error: 'Bad Request', message: 'Missing ID Token.' }), {
				status: 400,
				headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
			});
		}

		const clientId = env.GOOGLE_CLIENT_ID;
		const decoded = await verifyGoogleIdToken(idToken, clientId);

		if (!decoded) {
			return new Response(JSON.stringify({ error: 'Unauthorized', message: 'Invalid Google identity token.' }), {
				status: 401,
				headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
			});
		}

		const googleId = decoded.sub;
		const googleName = decoded.name || 'Google User';

		let systemUserId = await env.DB.prepare('SELECT id FROM identities WHERE web_id = ?').bind(googleId).first();

		let finalId;
		if (systemUserId) {
			finalId = systemUserId.id;
		} else {
			const activeUser = await getSessionUser(request, env);
			const { refuseSignup, signupMode } = await import('../../config/signups.js');
			if (!activeUser || (await signupMode(env)) === 'setup') {
				const refused = await refuseSignup(env, invite);
				if (refused) return refused;
			}
			finalId = activeUser ? activeUser.id : crypto.randomUUID();

			await env.DB.prepare('INSERT INTO identities (id, web_id, created_at) VALUES (?, ?, ?)').bind(finalId, googleId, Date.now()).run();

			if (!activeUser) {
				const userObj = freshUser();
				userObj.id = finalId;
				userObj.profile.nickname = googleName;
				userObj.account_status = 'registered';
				await saveUser(env, finalId, userObj);
			} else {
				await env.DB.prepare("UPDATE users SET nickname = ?, account_status = 'registered' WHERE id = ?").bind(googleName, finalId).run();
				activeUser.profile.nickname = googleName;
				activeUser.account_status = 'registered';
				await saveUser(env, finalId, activeUser);
			}
			await (await import('../../config/instance.js')).claimFirstAdmin(env, finalId);
		}

		const sessionId = await createSession(env, finalId, request);

		return new Response(
			JSON.stringify({
				message: 'Google Sign-In successful',
				user_id: finalId,
				session_id: sessionId,
				username: googleName,
				account_status: 'registered',
			}),
			{ status: 200, headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) } },
		);
	} catch (err) {
		return new Response(JSON.stringify({ error: 'Internal Server Error', message: err.message }), {
			status: 500,
			headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
		});
	}
}

async function createSingleSession(env, userId, request) {
	// 1. Kick existing real-time WebSocket/Durable Object streams
	try {
		const { deliverToWeb } = await import('../../platform/realtime.js');
		await deliverToWeb(env, userId, [{ type: 'session_terminated', reason: 'concurrency_gate' }]);
	} catch (wsErr) {
		console.error('[CONCURRENCY-KICK-FAIL]', wsErr);
	}

	// 2. Wipe any old session mappings from D1
	await env.DB.prepare('DELETE FROM user_sessions WHERE user_id = ?').bind(userId).run();

	// 3. Generate a fresh, single session ID
	const sessionId = crypto.randomUUID();
	const expiresAt = Date.now() + 14 * 24 * 60 * 60 * 1000; // 14 Days

	await env.DB.prepare('INSERT INTO user_sessions (session_id, user_id, expires_at) VALUES (?, ?, ?)')
		.bind(sessionId, userId, expiresAt)
		.run();

	return sessionId;
}

// Media a web user may upload. The extension is derived from the type, never from the file name.
const UPLOAD_TYPES = {
	'image/jpeg': ['jpg', 'photo'],
	'image/png': ['png', 'photo'],
	'image/webp': ['webp', 'photo'],
	'image/gif': ['gif', 'animation'],
	'video/mp4': ['mp4', 'video'],
	'video/webm': ['webm', 'video'],
	'video/quicktime': ['mov', 'video'],
};


/**
 * Direct upload (multipart "file"). Stores the file and returns its URL; the client
 * then sends it as a chat message over the socket like any other message.
 */
export async function handleMediaUpload(request, env) {
	try {
		const user = await getSessionUser(request, env);
		if (!user) return new Response('Unauthorized', { status: 401 });
		if (user.account_status !== 'registered') return new Response('Verification required', { status: 403 });

		const formData = await request.formData();
		const file = formData.get('file');
		if (!file || typeof file === 'string') return new Response('Missing file', { status: 400 });

		const type = UPLOAD_TYPES[file.type];
		if (!type) return new Response('Unsupported media type', { status: 415 });
		if (file.size > MAX_UPLOAD_BYTES) return new Response('File too large', { status: 413 });

		const key = `${crypto.randomUUID()}.${type[0]}`;
		if (!env.MEDIA_BUCKET) return new Response('Media storage is not configured', { status: 501 });
		await env.MEDIA_BUCKET.put(key, new Uint8Array(await file.arrayBuffer()), { httpMetadata: { contentType: file.type } });

		return new Response(JSON.stringify({ success: true, url: mediaPublicUrl(env, key), kind: type[1] }), {
			status: 200,
			headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
		});
	} catch (err) {
		console.error('[MEDIA-UPLOAD-FAIL]', err);
		return new Response('Upload processing failed', { status: 500 });
	}
}

export async function handlePresign(request, env) {
	try {
		const user = await getSessionUser(request, env);
		if (!user) return new Response('Unauthorized', { status: 401 });

		if (user.account_status !== 'registered') return new Response('Verification required', { status: 403 });

		const url = new URL(request.url);
		const contentType = url.searchParams.get('contentType');
		const size = Number(url.searchParams.get('size') || 0);
		const type = UPLOAD_TYPES[contentType];

		if (!type) return new Response('Unsupported media type', { status: 415 });
		if (size > MAX_UPLOAD_BYTES) return new Response('File too large', { status: 413 });

		const key = `${crypto.randomUUID()}.${type[0]}`;

		const uploadUrl = await createUploadUrl(env, key, contentType, request.url);
		if (!uploadUrl) return new Response('Media storage is not configured', { status: 501 });

		return new Response(
			JSON.stringify({
				uploadUrl,
				mediaUrl: mediaPublicUrl(env, key),
				kind: type[1],
				key,
			}),
			{
				status: 200,
				headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
			},
		);
	} catch (err) {
		console.error('[PRESIGN-FAIL]', err);
		return new Response('Failed to generate presigned URL', { status: 500 });
	}
}

/** POST /api/auth/resend-verification: mails a fresh link to the signed-in, unverified user. */
export async function handleResendVerification(request, env) {
	const json = (data, status = 200) =>
		new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) } });
	const user = await getSessionUser(request, env);
	if (!user) return json({ error: 'Unauthorized' }, 401);
	if (user.account_status !== 'unverified') return json({ error: 'Nothing to verify' }, 400);
	const row = await env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(user.id).first();
	if (!row?.email) return json({ error: 'No email on this account' }, 400);
	const recent = await env.DB.prepare('SELECT 1 FROM cooldowns WHERE key = ? AND expires_at > ?').bind(`verify_mail:${user.id}`, Date.now()).first();
	if (recent) return json({ error: 'Please wait a minute before asking again' }, 429);
	await env.DB.prepare('INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES (?, ?)').bind(`verify_mail:${user.id}`, Date.now() + 60000).run();
	const mail = await import('../../platform/email.js');
	const r = await mail.sendVerificationEmail(env, { userId: user.id, email: row.email, ip: request.headers.get('CF-Connecting-IP') });
	return r.ok ? json({ message: 'Verification mail sent.' }) : json({ error: 'The verification mail could not be sent. Ask the instance admin.' }, 502);
}

/** POST /api/auth/delete-account { confirm: 'DELETE', password? }: the password if the account has one. */
export async function handleDeleteAccount(request, env) {
	const headers = getCorsHeaders(request);
	const user = await getSessionUser(request, env);
	if (!user) return Response.json({ error: 'unauthorized' }, { status: 401, headers });
	const { confirm, password } = await request.json().catch(() => ({}));
	const { deletionProblem, deleteAccount } = await import('../../core/delete-account.js');
	const problem = await deletionProblem(env, user.id);
	if (problem) return Response.json({ error: problem, message: t(user.profile?.botLang || 'en', `del_err_${problem}`) }, { status: 409, headers });
	if (confirm !== 'DELETE') return Response.json({ error: 'not_confirmed' }, { status: 400, headers });
	const row = await env.DB.prepare('SELECT email, password_hash FROM users WHERE id = ?').bind(user.id).first();
	if (row.password_hash) {
		if (!password) return Response.json({ error: 'password_needed' }, { status: 403, headers });
		const attempt = await loginAttempt(env, String(row.email).toLowerCase(), request.headers.get('CF-Connecting-IP'));
		if (!attempt.ok) return Response.json({ error: 'too_many', message: 'Too many tries. Please wait 15 minutes.' }, { status: 429, headers });
		if (!(await verifyPassword(String(password), row.password_hash))) return Response.json({ error: 'wrong_password', message: 'That password is not right.' }, { status: 403, headers });
		await attempt.worked();
	}
	await deleteAccount(env, user.id);
	return Response.json({ ok: true }, { headers });
}

/** POST /api/auth/forgot-password { email }: mails a link. The answer never tells whether the account exists. */
export async function handleForgotPassword(request, env, ctx) {
	const { email } = await request.json().catch(() => ({}));
	const { mailResetLink, resetMode } = await import('../../core/password-reset.js');
	const headers = getCorsHeaders(request);
	if (resetMode(env) !== 'email') return Response.json({ error: 'no_email', message: 'This server sends no email. Ask its admin for a link to set a new password.' }, { status: 400, headers });
	// In the background, so the time it takes doesn't tell either.
	const work = mailResetLink(env, email, request.headers.get('CF-Connecting-IP')).catch((e) => console.error('[RESET-MAIL-FAIL]', e?.message || e));
	if (ctx?.waitUntil) ctx.waitUntil(work);
	else await work;
	return Response.json({ ok: true, message: 'If this address has an account, a link is on its way. It works for an hour.' }, { headers });
}

/** POST /api/auth/reset-password { code, password }: sets it, logs everyone out and this browser in. */
export async function handleResetPassword(request, env) {
	const { code, password } = await request.json().catch(() => ({}));
	const { resetPassword } = await import('../../core/password-reset.js');
	const headers = getCorsHeaders(request);
	const r = await resetPassword(env, code, password);
	if (r.error) return Response.json(r, { status: 400, headers });
	return Response.json({ ok: true, user_id: r.userId, session_id: await createSession(env, r.userId, request) }, { headers });
}

/**
 * POST /api/auth/logout: ends this web session. When it was the account's
 * last one, messages go back to Telegram (for accounts that have it).
 */
export async function handleLogout(request, env) {
	const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
	const row = token ? await env.DB.prepare('SELECT user_id FROM user_sessions WHERE session_id = ?').bind(token).first() : null;
	if (row) {
		await env.DB.prepare('DELETE FROM user_sessions WHERE session_id = ?').bind(token).run();
		const left = await env.DB.prepare("SELECT 1 FROM user_sessions WHERE user_id = ? AND expires_at > ? AND session_id NOT LIKE 'bot_%' AND session_id NOT LIKE 'fed_%'")
			.bind(row.user_id, Date.now())
			.first();
		if (!left) {
			await env.DB.prepare('UPDATE users SET active_transport = NULL WHERE id = ?').bind(row.user_id).run();
			const { forgetRecipient } = await import('../../platform/recipients.js');
			forgetRecipient(row.user_id);
			const tg = await env.DB.prepare('SELECT telegram_id FROM identities WHERE id = ?').bind(row.user_id).first().catch(() => null);
			if (tg?.telegram_id) forgetRecipient(tg.telegram_id);
		}
	}
	return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) } });
}
