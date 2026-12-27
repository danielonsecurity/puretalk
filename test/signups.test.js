// Who may make an account (config/signups.js): a new server's setup link, invite-only
// servers, and servers that never connect to private addresses.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { createHarness } from './harness.js';
import { hashCode } from '../src/config/signups.js';

let h;
afterEach(async () => {
	await h?.close();
	h = null;
});

let ip = 0;
async function call(path, body, session) {
	const worker = (await import('../src/index.js')).default;
	const res = await worker.fetch(
		new Request(`https://puretalk.test${path}`, {
			method: body === undefined ? 'GET' : 'POST',
			headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': `10.8.0.${++ip}`, ...(session ? { Authorization: `Bearer ${session}` } : {}) },
			body: body === undefined ? undefined : JSON.stringify(body),
		}),
		h.env,
		h.ctx,
	);
	await h.settle();
	return { status: res.status, data: await res.json().catch(() => null) };
}
const register = (name, invite, session) => call('/api/auth/register', { email: `${name}@example.test`, password: 'correct-horse-9', username: name, invite }, session);
const users = async () => (await h.db.prepare("SELECT COUNT(*) n FROM users WHERE id NOT IN (SELECT user_id FROM bots)").first()).n;
const isAdmin = async (id) => (await h.db.prepare('SELECT is_admin FROM users WHERE id = ?').bind(id).first())?.is_admin === 1;

describe('a new server with SETUP_LINK=required', () => {
	const link = async (code, expires = Date.now() + 60000) =>
		h.db.prepare("INSERT OR REPLACE INTO kv_store (key, value, updated_at) VALUES ('setup_link', ?, 1)").bind(JSON.stringify({ hash: await hashCode(code), expires_at: expires })).run();
	beforeEach(async () => {
		h = await createHarness({ BOT_TOKEN: '', ADMIN_ID: '', EMAIL_VERIFICATION: 'off', SETUP_LINK: 'required', PUBLIC_BASE_URL: 'https://chat.example.test' });
		h.env.SIGNUPS = '';
	});

	it('takes nobody without the link: not the first, no guests, not with a wrong or old code', async () => {
		const before = await users();
		expect((await call('/api/config')).data.signups).toBe('setup');
		expect((await register('stranger')).status).toBe(403); // no link made yet
		await link('good-code');
		for (const code of [undefined, '', 'wrong', { a: 1 }, 'x'.repeat(5000)]) expect((await register('stranger', code)).data.error).toBe('not_open_yet');
		expect((await call('/api/auth/guest', { age: 30, invite: 'good-code' })).status).toBe(403);
		await link('good-code', Date.now() - 1);
		expect((await register('late', 'good-code')).data.error).toBe('setup_link_expired');
		expect(await users()).toBe(before);
	});

	it('makes the link’s holder admin, once; then the server is open', async () => {
		await link('good-code');
		const owner = await register('owner', 'good-code');
		expect(await isAdmin(owner.data.user_id)).toBe(true);
		expect(await h.db.prepare("SELECT 1 FROM kv_store WHERE key = 'setup_link'").first()).toBeFalsy();
		expect((await call('/api/config')).data.signups).toBe('open');
		const next = await register('next', 'good-code');
		expect(next.status).toBe(201);
		expect(await isAdmin(next.data.user_id)).toBe(false);
		// Hosted servers start invite-only (SIGNUPS=invite) until the owner decides.
		h.env.SIGNUPS = 'invite';
		expect((await register('third')).status).toBe(403);
		const v = (await call('/api/admin/setup', undefined, owner.data.session_id)).data;
		expect((await register('third', v.invite.web.split('=')[1])).status).toBe(201);
		await call('/api/admin/setup', { signups: 'open' }, owner.data.session_id);
		expect((await register('fourth')).status).toBe(201);
	});
});

describe('an invite-only server', () => {
	let admin, code;
	beforeEach(async () => {
		h = await createHarness({ ADMIN_ID: '', EMAIL_VERIFICATION: 'off' });
		admin = (await register('owner')).data.session_id;
		const v = (await call('/api/admin/setup', { signups: 'invite' }, admin)).data;
		expect(v.settings.signups).toBe('invite');
		code = v.invite.web.split('#invite=')[1];
		expect(code).toMatch(/^[a-f0-9]{32}$/);
		expect(v.invite.telegram).toContain(`start=invite_${code}`);
	});

	it('takes people with the link, on the web and as guests; a new link ends the old one', async () => {
		expect((await call('/api/config')).data).toMatchObject({ signups: 'invite' });
		expect(JSON.stringify((await call('/api/config')).data)).not.toContain(code);
		expect((await register('stranger')).data.error).toBe('invite_only');
		expect((await call('/api/auth/guest', { age: 30 })).status).toBe(403);
		const guest = await call('/api/auth/guest', { age: 30, invite: code });
		expect(guest.status).toBe(201);
		expect((await register('fromguest', undefined, guest.data.session_id)).status).toBe(201); // in already
		expect((await register('friend', code)).status).toBe(201);
		expect((await call('/api/admin/setup/invite', {}, guest.data.session_id)).status).toBe(403);
		const next = (await call('/api/admin/setup/invite', {}, admin)).data.invite.web.split('#invite=')[1];
		expect(next).not.toBe(code);
		expect((await register('late', code)).status).toBe(403);
		expect((await register('later', next)).status).toBe(201);
	});

	it('works in Telegram: strangers are told, the link lets them in, members and linking still work', async () => {
		const send = async (id, text) => {
			const { processUpdate } = await import('../src/handlers/update.js');
			await processUpdate({ update_id: ++ip, message: { message_id: ip, from: { id, first_name: 'X' }, chat: { id, type: 'private' }, date: 1, text } }, h.env, h.ctx);
			await h.settle();
		};
		const has = (id) => h.db.prepare('SELECT 1 FROM identities WHERE telegram_id = ?').bind(String(id)).first();
		await send(7001, '/start');
		await send(7001, 'hello');
		await send(7001, '/start invite_00');
		expect(await has(7001)).toBeFalsy();
		expect(h.telegram.calls.some((c) => /invite-only/.test(c.body.text || ''))).toBe(true);
		await send(7001, `/start invite_${code}`);
		expect(await has(7001)).toBeTruthy();
		// The admin links their own Telegram from the web.
		const start = await call('/api/auth/telegram/start', { link: true }, admin);
		await send(7002, `/start tglogin_${start.data.code}`);
		expect((await call('/api/auth/telegram/poll', { code: start.data.code })).data.status).toBe('linked');
		// Nor is a Telegram group: a stranger can't connect theirs, and members of a real one
		// chat there, but don't get into the bot or the web without the link.
		const { processUpdate } = await import('../src/handlers/update.js');
		const group = async (from, chat, extra) => {
			await processUpdate({ update_id: ++ip, ...extra({ id: from, first_name: 'G', language_code: 'en' }, { id: chat, type: 'supergroup', title: 'Mine' }) }, h.env, h.ctx);
			await h.settle();
		};
		const press = (id, chat) => group(id, chat, (from, c) => ({ callback_query: { id: `c${++ip}`, from, data: 'tgg_connect', message: { message_id: 1, chat: c } } }));
		const connected = () => h.db.prepare('SELECT COUNT(*) n FROM tg_groups').first();
		h.telegram.setAdmins(-1007, [7010]);
		await press(7010, -1007);
		expect((await connected()).n).toBe(0);
		expect(await has(7010)).toBeFalsy();
		h.telegram.setAdmins(-1008, [7001]);
		await press(7001, -1008);
		expect((await connected()).n).toBe(1);
		await group(7011, -1008, (from, chat) => ({ message: { message_id: ++ip, date: 1, from, chat, text: 'hi all' } }));
		const light = () => h.db.prepare('SELECT u.group_only FROM users u JOIN identities i ON i.id = u.id WHERE i.telegram_id = ?').bind('7011').first();
		expect((await light()).group_only).toBe(1);
		await send(7011, '/start');
		expect((await light()).group_only).toBe(1);
		await send(7011, `/start invite_${code}`);
		expect((await light()).group_only).toBe(0);
		// Logging in isn't a way around it.
		const login = await call('/api/auth/telegram/start', {});
		await send(7003, `/start tglogin_${login.data.code}`);
		expect(await has(7003)).toBeFalsy();
	});
});

describe('hosting a server for someone', () => {
	const root = new URL('..', import.meta.url).pathname;
	const node = (args, env, opts = {}) => spawnSync(process.execPath, ['--experimental-sqlite', '--no-warnings', ...args], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, ...env }, ...opts });

	it('puretalk-admin setup-link prints a link that works, and none once there is an admin', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'puretalk-host-'));
		const env = { DATABASE_PATH: join(dir, 'db'), MEDIA_DIR: join(dir, 'm'), PORT: '28791', HOST: '127.0.0.1', PUBLIC_BASE_URL: 'http://127.0.0.1:28791', TELEGRAM_MODE: 'off', EMAIL_VERIFICATION: 'off', FEDERATION_SEEDS: '', RUN_CRON_ON_START: '0', SETUP_LINK: 'required', OUTGOING_PUBLIC_ONLY: '1' };
		const srv = spawn(process.execPath, ['--experimental-sqlite', '--no-warnings', 'src/platform/node/server.js'], { cwd: root, env: { PATH: process.env.PATH, ...env } });
		let log = '';
		srv.stdout.on('data', (d) => (log += d));
		// Something inside that the hosted server must not reach.
		let hits = 0;
		const inside = http.createServer((_, res) => (hits++, res.end('{}'))).listen(28792, '0.0.0.0');
		try {
			for (let i = 0; i < 150 && !log.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));
			const out = node(['src/platform/node/admin.js', 'setup-link'], env);
			const code = /#setup=([a-f0-9]{32})$/.exec(out.stdout.trim())[1];
			const post = (p, body, t) => fetch(`http://127.0.0.1:28791${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: `Bearer ${t}` } : {}) }, body: JSON.stringify(body) });
			const who = { email: 'o@example.test', password: 'correct-horse-9', username: 'owner' };
			expect((await post('/api/auth/register', who)).status).toBe(403);
			const t = (await (await post('/api/auth/register', { ...who, invite: code })).json()).session_id;
			expect(node(['src/platform/node/admin.js', 'setup-link'], env).status).toBe(1);
			for (const url of ['127.0.0.1:28792', 'http://localhost:28792', 'http://[::1]:28792', 'http://[::ffff:127.0.0.1]:28792', '0.0.0.0:28792']) {
				const res = await post('/api/admin/peers', { url }, t);
				expect(res.status, url).toBeGreaterThanOrEqual(400);
			}
			expect(hits).toBe(0);
		} finally {
			inside.close();
			srv.kill();
			await new Promise((r) => srv.on('exit', r));
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30000);

	it('the guard: private addresses and names for them are refused, sockets included; public ones go through', () => {
		const out = node(['--input-type=module', '-e', `
			import { onlyPublicConnections, isPrivateAddress } from './src/platform/node/public-only.js';
			import WebSocket from 'ws';
			import net from 'node:net';
			const srv = net.createServer(() => console.log('REACHED')).listen(28793, '0.0.0.0');
			await new Promise((r) => srv.on('listening', r));
			onlyPublicConnections();
			const code = (e) => e?.cause?.code || e?.code || e?.message;
			for (const u of ['http://127.0.0.1:28793', 'http://localhost:28793', 'http://2130706433:28793', 'http://[::ffff:7f00:1]:28793', 'https://localhost:28793']) console.log(await fetch(u).then(() => 'open', code));
			for (const u of ['ws://localhost:28793', 'wss://127.0.0.1:28793']) console.log(await new Promise((r) => new WebSocket(u).on('error', (e) => r(code(e))).on('open', () => r('open'))));
			console.log(['10.1.2.3', '172.18.0.2', '100.64.1.1', '169.254.169.254', 'fd00::1', '::1', '::ffff:10.0.0.1'].every(isPrivateAddress), ['1.1.1.1', '172.32.0.1', '2606:4700::1111'].some(isPrivateAddress));
			process.exit(0);`], {}, { timeout: 15000 });
		expect(out.stdout.trim().split('\n'), out.stderr).toEqual([...Array(7).fill('EPRIVATE'), 'true false']);
	});
});
