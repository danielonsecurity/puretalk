// src/handlers/api/device.js
//
// Device login, for the CLI and scripts: an account that signs in with
// Telegram (or Google) has no password to type into a terminal, so the CLI
// shows a short code and the user approves it in their logged-in browser.
//
//   POST /api/auth/device/start   { client_name }  -> { device_code, user_code, verify_url, interval, expires_in }
//   POST /api/auth/device/approve { user_code }    (browser session)  -> { ok, client_name }
//   POST /api/auth/device/poll    { device_code }  -> { status: 'pending' } | { status: 'approved', session_id, user_id }

const TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ23456789'; // no vowels or look-alikes

const json = (data, status = 200) => Response.json(data, { status });

function userCode() {
	const bytes = crypto.getRandomValues(new Uint8Array(8));
	const c = [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join('');
	return `${c.slice(0, 4)}-${c.slice(4)}`;
}

export async function handleDeviceAuth(request, env, path) {
	if (request.method !== 'POST') return json({ error: 'not_found' }, 404);
	const body = await request.json().catch(() => ({}));
	const now = Date.now();
	await env.DB.prepare('DELETE FROM device_logins WHERE expires_at < ?').bind(now).run().catch(() => {});

	if (path === '/api/auth/device/start') {
		const deviceCode = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
		const code = userCode();
		const name = String(body.client_name || 'PureTalk CLI').replace(/[<>]/g, '').slice(0, 60);
		await env.DB.prepare('INSERT INTO device_logins (device_code, user_code, client_name, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
			.bind(deviceCode, code, name, now, now + TTL_MS)
			.run();
		const base = (env.WEBAPP_URL || 'https://app.puretalk.chat').replace(/\/$/, '');
		return json({ device_code: deviceCode, user_code: code, verify_url: `${base}/link?code=${code}`, interval: 3, expires_in: TTL_MS / 1000 });
	}

	if (path === '/api/auth/device/approve') {
		const { sessionUserId } = await import('../../index.js');
		const userId = await sessionUserId(env, (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, ''));
		if (!userId) return json({ error: 'unauthorized' }, 401);
		const code = String(body.user_code || '').toUpperCase().trim();
		const row = await env.DB.prepare('SELECT client_name, user_id FROM device_logins WHERE user_code = ? AND expires_at > ?').bind(code, now).first();
		if (!row) return json({ error: 'unknown_or_expired_code' }, 404);
		if (row.user_id) return json({ error: 'already_used' }, 409);
		await env.DB.prepare('UPDATE device_logins SET user_id = ? WHERE user_code = ?').bind(userId, code).run();
		return json({ ok: true, client_name: row.client_name });
	}

	if (path === '/api/auth/device/poll') {
		const row = await env.DB.prepare('SELECT user_id, client_name FROM device_logins WHERE device_code = ? AND expires_at > ?')
			.bind(String(body.device_code || ''), now)
			.first();
		if (!row) return json({ status: 'expired' }, 410);
		if (!row.user_id) return json({ status: 'pending' });
		const session = `cli_${crypto.randomUUID().replace(/-/g, '')}`;
		await env.DB.prepare('INSERT INTO user_sessions (session_id, user_id, expires_at, ip_address, user_agent) VALUES (?, ?, ?, ?, ?)')
			.bind(session, row.user_id, now + SESSION_TTL_MS, 'device-login', row.client_name)
			.run();
		await env.DB.prepare('DELETE FROM device_logins WHERE device_code = ?').bind(String(body.device_code)).run();
		return json({ status: 'approved', session_id: session, user_id: row.user_id });
	}
	return json({ error: 'not_found' }, 404);
}
