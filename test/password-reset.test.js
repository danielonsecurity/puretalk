// Setting a new password with a link (core/password-reset.js), and what limits outgoing mail.
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHarness } from './harness.js';

let h, mails;
const realFetch = globalThis.fetch;
afterEach(async () => {
	globalThis.fetch = realFetch;
	await h?.close();
	h = null;
});

async function server(env = {}) {
	h = await createHarness({ RESEND_API_KEY: 're_x', EMAIL_FROM: 'a@example.test', PUBLIC_BASE_URL: 'https://chat.example.test', WEBAPP_URL: 'https://app.example.test', ...env });
	mails = [];
	const before = globalThis.fetch;
	globalThis.fetch = async (input, init) => {
		if ((typeof input === 'string' ? input : input.url) !== 'https://api.resend.com/emails') return before(input, init);
		mails.push(JSON.parse(init.body));
		return Response.json({ id: 'x' });
	};
}
let n = 0;
async function call(path, body, { session, ip = `10.9.0.${++n}` } = {}) {
	const worker = (await import('../src/index.js')).default;
	const res = await worker.fetch(
		new Request(`https://chat.example.test${path}`, {
			method: body === undefined ? 'GET' : 'POST',
			headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip, ...(session ? { Authorization: `Bearer ${session}` } : {}) },
			body: body === undefined ? undefined : JSON.stringify(body),
		}),
		h.env,
		h.ctx,
	);
	await h.settle();
	return { status: res.status, data: await res.json().catch(() => null) };
}
const register = (name, opts) => call('/api/auth/register', { email: `${name}@example.test`, password: 'old-password', username: name }, opts);
const login = (name, password) => call('/api/auth/login', { email: `${name}@example.test`, password });
const forgot = (name, opts) => call('/api/auth/forgot-password', { email: `${name}@example.test` }, opts);
const codeIn = (text) => /https:\/\/app\.example\.test\/#reset=([a-f0-9]{32})\b/.exec(text)?.[1];
const reset = (code, password = 'new-password') => call('/api/auth/reset-password', { code, password });

describe('forgot password by email', () => {
	it('sets a new password once, verifies the address, and ends every login and connection', async () => {
		await server();
		const ana = (await register('ana')).data;
		const socket = { got: [], closed: false, send: (s) => socket.got.push(JSON.parse(s).type), close: () => (socket.closed = true) };
		h.hub.add(ana.user_id, socket);
		expect((await call('/api/config')).data.password_reset).toBe('email');
		expect((await forgot('ana')).status).toBe(200);
		const code = codeIn(mails.at(-1).text);
		expect(code).toBeTruthy();
		expect(mails.at(-1).to).toEqual(['ana@example.test']);
		expect(JSON.stringify((await h.db.prepare('SELECT * FROM password_resets').all()).results)).not.toContain(code);

		expect((await reset(code, 'short')).data.error).toBe('bad_password'); // and the link still works
		const done = await reset(code);
		expect(done.status).toBe(200);
		expect((await call('/api/auth/me', undefined, { session: ana.session_id })).status).toBe(401);
		expect((await call('/api/auth/me', undefined, { session: done.data.session_id })).status).toBe(200);
		expect(socket.got).toContain('session_terminated');
		expect(socket.closed).toBe(true);
		expect((await login('ana', 'old-password')).status).toBe(401);
		expect((await login('ana', 'new-password')).data.account_status).toBe('registered');
		expect((await reset(code)).data.error).toBe('bad_link');
	});

	it('answers the same for an unknown address, and refuses wrong and expired codes', async () => {
		await server();
		await register('ana');
		const [known, unknown] = [await forgot('ana'), await forgot('nobody')];
		expect(unknown).toEqual(known);
		expect(mails.filter((m) => /reset=/.test(m.text))).toHaveLength(1);
		const code = codeIn(mails.at(-1).text);
		await h.db.prepare('UPDATE password_resets SET expires_at = ?').bind(Date.now() - 1).run();
		for (const c of [code, 'f'.repeat(32), '', null, { a: 1 }, `${code}\n`]) expect((await reset(c)).data.error).toBe('bad_link');
		for (const email of [null, { a: 1 }, 'x'.repeat(9999)]) expect((await call('/api/auth/forgot-password', { email })).status).toBe(200);
		expect((await login('ana', 'old-password')).status).toBe(200);
	});

	it('uses a link once even when it is opened twice at the same time', async () => {
		await server();
		await register('ana');
		await forgot('ana');
		const code = codeIn(mails.at(-1).text);
		const all = await Promise.all([1, 2, 3].map((i) => reset(code, `new-password-${i}`)));
		expect(all.filter((r) => r.status === 200)).toHaveLength(1);
	});
});

describe('a link from the admin', () => {
	it('is for admins only, not for another admin or accounts without a password, and leaves no code behind', async () => {
		await server({ RESEND_API_KEY: '', EMAIL_VERIFICATION: 'off' });
		const u = {};
		for (const name of ['boss', 'mod', 'ana', 'other']) u[name] = (await register(name)).data;
		await h.db.prepare('UPDATE users SET is_admin = 1 WHERE id IN (?, ?)').bind(u.boss.user_id, u.other.user_id).run();
		await h.db.prepare('UPDATE users SET is_mod = 1, is_admin = 0 WHERE id = ?').bind(u.mod.user_id).run();
		const link = (who, by) => call(`/api/admin/users/${who.user_id}/reset_password`, {}, { session: by.session_id });
		expect((await call('/api/config')).data.password_reset).toBe('admin');
		expect((await forgot('ana')).data.error).toBe('no_email');

		expect((await link(u.ana, u.mod)).status).toBe(403);
		expect((await link(u.ana, u.ana)).status).toBe(403);
		expect((await link(u.other, u.boss)).status).toBe(403);
		const guest = await h.webUser({ age: 30 });
		expect((await link({ user_id: guest.id }, u.boss)).data.error).toBe('no_email_login');

		const code = codeIn((await link(u.ana, u.boss)).data.link);
		const audit = JSON.stringify((await h.db.prepare('SELECT * FROM admin_audit').all()).results);
		expect(audit).toContain('reset_password');
		expect(audit).not.toContain(code);
		expect((await reset(code)).status).toBe(200);
		expect((await login('ana', 'new-password')).status).toBe(200);
	});

	it('can be made on the command line, for an admin who is locked out', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'pt-reset-'));
		try {
			const path = join(dir, 'x.db');
			const { D1Sqlite } = await import('../src/platform/node/d1-sqlite.js');
			const { migrate } = await import('../src/platform/node/migrate.js');
			const d1 = new D1Sqlite(path);
			migrate(d1, process.cwd());
			const db = d1._raw;
			db.exec("INSERT INTO users (id, bot_id, email, is_admin, nickname, created_at) VALUES ('u1', 'b1', 'me@example.test', 1, 'Me', 1), ('u2', 'b2', NULL, 0, 'Guest', 1)");
			const run = (...a) => spawnSync(process.execPath, ['--experimental-sqlite', 'src/platform/node/admin.js', ...a], { env: { ...process.env, DATABASE_PATH: path, WEBAPP_URL: 'https://app.example.test' }, encoding: 'utf8' });
			const code = codeIn(run('reset-link', 'me@example.test').stdout);
			const { hashCode } = await import('../src/config/signups.js');
			expect(db.prepare('SELECT user_id, code_hash FROM password_resets').get()).toMatchObject({ user_id: 'u1', code_hash: await hashCode(code) });
			expect(run('reset-link', 'u2').status).toBe(1);
			expect(run('mod', 'u2').stdout).toMatch(/^mod/);
			db.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('guessing passwords', () => {
	const guess = (name, password, ip) => call('/api/auth/login', { email: `${name}@example.test`, password }, { ip });

	it('stops after 10 tries, also many at once, but not for others; a reset still works', async () => {
		await server();
		await register('ana');
		const burst = await Promise.all(Array.from({ length: 30 }, (_, i) => guess('ana', `wrong-${i}`, '10.66.0.1')));
		expect(burst.filter((r) => r.status === 401)).toHaveLength(10);
		expect((await guess('ana', 'old-password', '10.66.0.1')).status).toBe(429);
		expect((await guess('nobody', 'x', '10.66.0.1')).status).toBe(401);
		expect((await guess('ana', 'old-password', '10.66.0.2')).status).toBe(200);
		await forgot('ana');
		expect((await reset(codeIn(mails.at(-1).text))).status).toBe(200);
		await h.db.prepare('UPDATE rate_counts SET expires_at = 1').run(); // later
		expect((await guess('ana', 'new-password', '10.66.0.1')).status).toBe(200);
	});

	it('limits one sender over many accounts and many senders on one account; right passwords are free', async () => {
		await server();
		await register('ana');
		for (let i = 0; i < 12; i++) expect((await guess('ana', 'old-password', '10.67.0.1')).status).toBe(200);
		expect((await h.db.prepare("SELECT SUM(n) n FROM rate_counts WHERE key LIKE 'login%'").first()).n || 0).toBe(0);
		const many = [];
		for (let i = 0; i < 55; i++) many.push((await guess(`n${i}`, 'x', '10.67.0.1')).status);
		expect(many.filter((s) => s === 401)).toHaveLength(50);
		let last;
		for (let i = 0; i < 101; i++) last = await guess('nobody', 'x', `10.68.0.${i}`);
		expect(last.status).toBe(429);
		for (const [email, password] of [[{ a: 1 }, 'x'], ['a@b.test', { a: 1 }], ['x'.repeat(999), 'x'], ['a@b.test', 'x'.repeat(9999)]]) expect((await call('/api/auth/login', { email, password })).status).toBe(401);
	});

	it('knows who is asking: not what a visitor writes in X-Forwarded-For, and a whole IPv6 /64 as one', async () => {
		const src = (await import('node:fs')).readFileSync('src/platform/node/server.js', 'utf8');
		const clientIp = new Function(`${/function clientIp[\s\S]*?\n}/.exec(src)[0]}; return clientIp`)(); // importing it would start a server
		const from = (fwd, TRUST_PROXY) => clientIp({ headers: { 'x-forwarded-for': fwd }, socket: { remoteAddress: '172.18.0.2' } }, { TRUST_PROXY });
		expect(from('6.6.6.6, 203.0.113.9', '1')).toBe('203.0.113.9');
		expect(from('6.6.6.6, 203.0.113.9', 'true')).toBe('203.0.113.9');
		expect(from('6.6.6.6, 203.0.113.9, 104.16.0.1', '2')).toBe('203.0.113.9');
		expect(from('203.0.113.9', '2')).toBe('203.0.113.9');
		expect(from('6.6.6.6', '')).toBe('172.18.0.2');
		const { sender } = await import('../src/lib/limits.js');
		expect(sender('2001:db8:0:1::5')).toBe(sender('2001:0db8:0000:0001:ffff:1:2:3'));
		expect(sender('2001:db8::1')).toBe('2001:db8:0:0::/64');
		expect(sender('::ffff:203.0.113.9')).toBe('203.0.113.9');
		expect(sender('127.0.0.1')).toBe(null);
	});
});

describe('outgoing mail', () => {
	it('refuses addresses that would add recipients or commands', async () => {
		await server();
		const { sendSmtp } = await import('../src/platform/node/smtp.js');
		for (const email of ['a@b.test>\r\nRCPT TO:<c@d.test', 'a@b.test, c@d.test', 'a@b.test\n', 'A <a@b.test>', 'a@b', 'a b@c.test', ['a@b.test'], { a: 1 }]) {
			expect((await call('/api/auth/register', { email, password: 'old-password', username: 'x' })).status).toBe(400);
			if (typeof email === 'string' && email !== 'a@b') await expect(sendSmtp({ SMTP_HOST: '127.0.0.1', SMTP_PORT: '1' }, { from: 'x@y.test', to: email, subject: '', text: '' })).rejects.toThrow('not an email address');
		}
		expect(mails).toHaveLength(0);
	});

	it('contains nothing the sender wrote', async () => {
		await server();
		await call('/api/auth/register', { email: 'victim@example.test', password: 'old-password', username: 'WIN evil.example' });
		expect(mails).toHaveLength(1);
		expect(JSON.stringify(mails)).not.toContain('evil.example');
	});

	it('is limited per recipient, per IP and in all; a refused request leaves the earlier link working', async () => {
		await server({ EMAIL_DAILY_LIMIT: '12' });
		await register('ana');
		for (let i = 0; i < 8; i++) await forgot('ana');
		expect(mails).toHaveLength(5); // the verification mail and 4 links
		expect((await reset(codeIn(mails.at(-1).text))).status).toBe(200);
		for (let i = 0; i < 5; i++) await register(`ip${i}`, { ip: '10.77.0.1' });
		expect(mails).toHaveLength(10);
		for (let i = 0; i < 5; i++) await register(`more${i}`);
		expect(mails).toHaveLength(12);
		await h.db.prepare('UPDATE rate_counts SET expires_at = 1').run(); // a day later
		for (let i = 0; i < 12; i++) await register(`one${i}`, { ip: '10.77.0.2' });
		expect(mails).toHaveLength(22);
		expect(JSON.stringify((await h.db.prepare('SELECT key FROM rate_counts').all()).results)).not.toMatch(/example|10\.77/);
	});
});
