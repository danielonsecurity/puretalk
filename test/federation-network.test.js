// Federation network: servers find each other through their peers, private
// servers only talk to servers their admin chose, and nobody can speak for
// another server's name. Real server processes on 127.0.0.1 ports, so every
// server here is an "IP address without a domain".
import { freePort } from './free-port.js';
import { describe, it, expect, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHarness } from './harness.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const servers = [];

async function waitFor(fn, ms = 15000, describe = () => '') {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		const v = await fn();
		if (v) return v;
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error(`timed out: ${describe()}`);
}

async function startServer(extra = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'pt-net-'));
	const port = await freePort();
	const url = `http://127.0.0.1:${port}`;
	const proc = spawn(process.execPath, ['--experimental-sqlite', '--no-warnings', 'src/platform/node/server.js'], {
		cwd: root,
		env: {
			PATH: process.env.PATH,
			PORT: String(port),
			HOST: '127.0.0.1',
			DATABASE_PATH: join(dir, 'db.sqlite'),
			MEDIA_DIR: join(dir, 'media'),
			PUBLIC_BASE_URL: url,
			TELEGRAM_MODE: 'off',
			BOT_MELISSA: 'off',
			RUN_CRON_ON_START: '0',
			MEDIA_SIGNING_KEY: 'test',
			EMAIL_VERIFICATION: 'off',
			FEDERATION_SEEDS: '',
			...extra,
		},
	});
	const log = [];
	proc.stdout.on('data', (d) => log.push(String(d)));
	proc.stderr.on('data', (d) => log.push(String(d)));
	await waitFor(() => log.join('').includes('listening'), 15000, () => log.join(''));
	const s = { url, name: `127.0.0.1:${port}`, proc, dir, log };
	servers.push(s);
	// The first account of a new server is its admin.
	const reg = await (
		await fetch(`${url}/api/auth/register`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ email: `admin@${port}.test`, password: 'correct-horse-9', username: `admin${port}` }),
		})
	).json();
	s.admin = async (method, path, body) => {
		const res = await fetch(`${url}/api/admin${path}`, {
			method,
			headers: { Authorization: `Bearer ${reg.session_id}`, 'Content-Type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		return { status: res.status, data: await res.json().catch(() => null) };
	};
	s.peers = async () => (await s.admin('GET', '/peers')).data;
	s.sync = () => s.admin('POST', '/federation/sync', {});
	return s;
}

afterAll(() => {
	for (const s of servers) {
		s.proc.kill();
		rmSync(s.dir, { recursive: true, force: true });
	}
});

const peer = (list, name) => list.peers.find((p) => p.name === name);

describe('an open network', () => {
	it('grows: two servers seeded with the same hub learn each other (A–B, B–C ⇒ A–C)', async () => {
		const b = await startServer();
		const a = await startServer({ FEDERATION_SEEDS: b.url });
		const c = await startServer({ FEDERATION_SEEDS: b.url });

		await a.sync(); // A introduces itself to B
		await c.sync(); // C introduces itself to B
		expect(peer(await b.peers(), a.name)).toMatchObject({ status: 'approved', source: 'inbound', verified: 1 });
		expect(peer(await a.peers(), b.name)).toMatchObject({ status: 'approved', remote_status: 'approved', source: 'seed' });

		await a.sync(); // A asks B for its peers and meets C
		// Whoever got there first introduced itself (C met A through B too), so it's discovered or inbound.
		const fromA = peer(await a.peers(), c.name);
		expect(fromA).toMatchObject({ status: 'approved', remote_status: 'approved', url: c.url });
		expect(['discovered', 'inbound']).toContain(fromA.source);
		expect(peer(await c.peers(), a.name)).toMatchObject({ status: 'approved' });
		expect((await a.peers()).active).toBe(2);
	}, 60000);
});

describe('a private network', () => {
	it('only federates with servers its admin chose, and is never passed on', async () => {
		const hub = await startServer();
		const d = await startServer({ FEDERATION_MODE: 'private' });
		const a = await startServer({ FEDERATION_SEEDS: hub.url });
		await a.sync();

		// A adds D by its address: D's admin has to approve A first.
		const added = await a.admin('POST', '/peers', { url: d.name }); // "127.0.0.1:port", no scheme
		expect(added.status).toBe(200);
		expect(added.data.peer).toMatchObject({ name: d.name, remote_status: 'pending' });
		expect(peer(await d.peers(), a.name)).toMatchObject({ status: 'pending' });
		expect((await d.peers()).mode).toBe('private');

		expect((await d.admin('POST', `/peers/${encodeURIComponent(a.name)}`, { status: 'approved' })).status).toBe(200);
		await a.admin('POST', '/peers', { url: d.url }); // try again
		expect(peer(await a.peers(), d.name)).toMatchObject({ remote_status: 'approved', remote_mode: 'private' });

		// The hub learns A's peers, but not the private server.
		await hub.sync();
		expect(peer(await hub.peers(), d.name)).toBeUndefined();
		// And D doesn't pick up A's network.
		await d.sync();
		expect((await d.peers()).peers.map((p) => p.name)).toEqual([a.name]);
	}, 60000);
});

describe('identity', () => {
	it('refuses a server that calls itself by another name, and forged introductions', async () => {
		const real = await startServer();
		const liar = await startServer({ FEDERATION_NAME: 'puretalk.chat' });
		const a = await startServer();

		const res = await a.admin('POST', '/peers', { url: liar.url });
		expect(res.status).toBe(400);
		expect(res.data.error).toMatch(/calls itself "puretalk\.chat"/);

		// Someone signs with their own key but claims to be `real`, at real's address.
		const h = await createHarness({ FEDERATION_NAME: real.name });
		try {
			const { signRequest } = await import('../src/platform/federation/keys.js');
			const body = JSON.stringify({ url: real.url });
			const forged = await fetch(`${a.url}/api/federation/v1/hello`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', ...(await signRequest(h.env, 'POST', `${a.url}/api/federation/v1/hello`, body)) },
				body,
			});
			expect(forged.status).toBe(403);
			expect((await forged.json()).error).toBe('key_mismatch');
			expect(peer(await a.peers(), real.name)).toBeUndefined();
		} finally {
			await h.close();
		}
	}, 60000);
});
