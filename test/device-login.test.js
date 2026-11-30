// Device login: a CLI gets a session for an account approved in the browser.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness({ WEBAPP_URL: 'https://app.example' });
});
afterEach(async () => {
	await h.close();
});

async function call(path, body, token) {
	const worker = (await import('../src/index.js')).default;
	const res = await worker.fetch(
		new Request(`https://puretalk.test${path}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
			body: JSON.stringify(body || {}),
		}),
		h.env,
		h.ctx,
	);
	return { status: res.status, body: await res.json() };
}

describe('device login', () => {
	it('issues a session only after the account approves the code', async () => {
		const start = await call('/api/auth/device/start', { client_name: 'PureTalk CLI on laptop' });
		expect(start.body.user_code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
		expect(start.body.verify_url).toBe(`https://app.example/link?code=${start.body.user_code}`);
		expect((await call('/api/auth/device/poll', { device_code: start.body.device_code })).body.status).toBe('pending');

		expect((await call('/api/auth/device/approve', { user_code: start.body.user_code })).status).toBe(401);
		const me = await h.webUser();
		const ok = await call('/api/auth/device/approve', { user_code: start.body.user_code.toLowerCase() }, me.session);
		expect(ok.body).toMatchObject({ ok: true, client_name: 'PureTalk CLI on laptop' });
		expect((await call('/api/auth/device/approve', { user_code: start.body.user_code }, me.session)).status).toBe(409);

		const done = await call('/api/auth/device/poll', { device_code: start.body.device_code });
		expect(done.body).toMatchObject({ status: 'approved', user_id: me.id });
		const { sessionUserId } = await import('../src/index.js');
		expect(await sessionUserId(h.env, done.body.session_id)).toBe(me.id);
		// One use only.
		expect((await call('/api/auth/device/poll', { device_code: start.body.device_code })).status).toBe(410);
	});

	it('rejects wrong and expired codes', async () => {
		const me = await h.webUser();
		expect((await call('/api/auth/device/approve', { user_code: 'ZZZZ-9999' }, me.session)).status).toBe(404);
		const start = await call('/api/auth/device/start', {});
		await h.db.prepare('UPDATE device_logins SET expires_at = 1').run();
		expect((await call('/api/auth/device/approve', { user_code: start.body.user_code }, me.session)).status).toBe(404);
		expect((await call('/api/auth/device/poll', { device_code: start.body.device_code })).status).toBe(410);
	});
});
