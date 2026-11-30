// The self-hosted Node server end to end: real HTTP, real WebSockets, a SQLite
// file created from scratch by the migration runner, and local media storage.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { buildEnv, startServer } from '../src/platform/node/server.js';

let dir, env, app, base;

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), 'puretalk-node-'));
	env = buildEnv({
		DATABASE_PATH: join(dir, 'db.sqlite'),
		MEDIA_DIR: join(dir, 'media'),
		BOT_TOKEN: '1:node-test',
		TELEGRAM_MODE: 'off',
		ADMIN_ID: '1',
		FEDERATION_SEEDS: '', // never introduce a test server to the real puretalk.chat
		RUN_CRON_ON_START: '0',
	});
	app = await startServer({ env, port: 0, host: '127.0.0.1' });
	base = `http://127.0.0.1:${app.port}`;
	env.PUBLIC_BASE_URL = base;
});

afterAll(async () => {
	await app?.close();
	env?.DB.close();
	rmSync(dir, { recursive: true, force: true });
});

async function guest() {
	const res = await fetch(`${base}/api/auth/guest`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ age: 25 }),
	});
	expect(res.ok).toBe(true);
	return res.json();
}

function connect(token) {
	const ws = new WebSocket(`${base.replace('http', 'ws')}/api/ws?token=${token}`);
	const events = [];
	const waiters = [];
	ws.on('message', (raw) => {
		const ev = JSON.parse(raw.toString());
		events.push(ev);
		for (const w of [...waiters]) if (w.match(ev)) waiters.splice(waiters.indexOf(w), 1) && w.resolve(ev);
	});
	return {
		ws,
		events,
		opened: new Promise((r, j) => (ws.once('open', r), ws.once('error', j))),
		send: (f) => ws.send(JSON.stringify(f)),
		next(match, ms = 5000) {
			const found = events.find(match);
			if (found) return Promise.resolve(found);
			return new Promise((resolve, reject) => {
				waiters.push({ match, resolve });
				setTimeout(() => reject(new Error('timed out waiting for event')), ms);
			});
		},
	};
}

describe('node server', () => {
	it('creates and migrates a fresh database', async () => {
		const { results } = await env.DB.prepare('SELECT name FROM d1_migrations ORDER BY name').all();
		const names = results.map((r) => r.name);
		expect(names).toContain('0001_init_schema.sql');
		expect(names).toContain('0020_rate_limits.sql');
	});

	it('rejects sockets without a valid session', async () => {
		const ws = new WebSocket(`${base.replace('http', 'ws')}/api/ws?token=nope`);
		const code = await new Promise((r) => ws.on('unexpected-response', (_req, res) => r(res.statusCode)).on('error', () => {}));
		expect(code).toBe(401);
	});

	it('serves a web user end to end over a real WebSocket', async () => {
		const auth = await guest();
		const c = connect(auth.session_id);
		await c.opened;
		const state = await c.next((e) => e.type === 'state');
		expect(state.state).toBeTruthy();

		c.send({ type: 'send', client_id: 'x1', text: '/start' });
		const reply = await c.next((e) => e.type === 'message' && e.message.direction === 'out');
		expect(reply.message.text.length).toBeGreaterThan(0);

		c.send({ type: 'ping' });
		await c.next((e) => e.type === 'pong');
		c.ws.close();
	});

	it('uploads media to local storage with a signed URL and serves it back', async () => {
		const auth = await guest();
		await env.DB.prepare("UPDATE users SET account_status = 'registered' WHERE id = ?").bind(auth.user_id).run();
		const pre = await fetch(`${base}/api/media/presign?contentType=image/png&size=4`, {
			headers: { Authorization: `Bearer ${auth.session_id}` },
		}).then((r) => r.json());
		expect(pre.uploadUrl.startsWith(`${base}/api/media/put/`)).toBe(true);
		expect(pre.mediaUrl.startsWith(`${base}/api/media/files/`)).toBe(true);

		const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
		const put = await fetch(pre.uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'image/png' }, body: bytes });
		expect(put.status).toBe(200);
		// The signature is bound to the key and type, and a key can't be overwritten.
		expect((await fetch(pre.uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'image/png' }, body: bytes })).status).toBe(409);
		expect((await fetch(pre.uploadUrl.replace(/s=[^&]+/, 's=forged'), { method: 'PUT', headers: { 'Content-Type': 'image/png' }, body: bytes })).status).toBe(403);
		expect((await fetch(pre.uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'text/html' }, body: bytes })).status).toBe(400);

		const got = await fetch(pre.mediaUrl);
		expect(got.status).toBe(200);
		expect(got.headers.get('content-type')).toBe('image/png');
		expect(new Uint8Array(await got.arrayBuffer())).toEqual(bytes);
	});

	it('ignores a client-supplied CF-Connecting-IP', async () => {
		// Guest sign-ups are rate limited per IP; a spoofed header must not dodge that.
		const ips = new Set();
		for (let i = 0; i < 3; i++) {
			await fetch(`${base}/api/auth/guest`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': `6.6.6.${i}` },
				body: JSON.stringify({ age: 25 }),
			});
		}
		const { results } = await env.DB.prepare('SELECT DISTINCT ip_address AS ip FROM user_sessions').all().catch(() => ({ results: [] }));
		expect(results.length).toBeGreaterThan(0);
		for (const r of results) ips.add(r.ip);
		expect([...ips].some((ip) => ip?.startsWith('6.6.6.'))).toBe(false);
	});
});
