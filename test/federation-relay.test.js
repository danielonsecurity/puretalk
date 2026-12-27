// Addresses for servers that have none (src/platform/federation/relay.js), on the real
// Node server with real sockets: who may take one, what goes through, and what doesn't.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import WebSocket from 'ws';
import { buildEnv, startServer } from '../src/platform/node/server.js';
import { keyLabel } from '../src/platform/federation/keyname.js';
import { signedText } from '../examples/federation/tiny-server.mjs';

const API = '/api/federation/v1';
let dir, env, app, base, domain, zone; // zone: where the addresses are, not the relay's own
const open = [];

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), 'puretalk-relay-'));
	env = buildEnv({ DATABASE_PATH: join(dir, 'db.sqlite'), MEDIA_DIR: join(dir, 'media'), BOT_TOKEN: '1:relay-test', TELEGRAM_MODE: 'off', ADMIN_ID: '1', FEDERATION_SEEDS: '', RUN_CRON_ON_START: '0', GREET_CARD_LATER: 'off' });
	app = await startServer({ env, port: 0, host: '127.0.0.1' });
	domain = `localhost:${app.port}`;
	base = `http://${domain}`;
	env.PUBLIC_BASE_URL = base;
	zone = `net.${domain}`;
	env.RELAY_DOMAIN = zone;
});
beforeEach(() => env.DB.prepare('DELETE FROM rate_limits').run());
afterAll(async () => {
	for (const c of open) c();
	await app?.close();
	env?.DB.close();
	rmSync(dir, { recursive: true, force: true });
});

const waitFor = async (fn, ms = 10000, about = () => '') => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		const v = await fn();
		if (v) return v;
		await new Promise((r) => setTimeout(r, 40));
	}
	throw new Error(`timed out: ${about()}`);
};

/** Someone with a key. claims: the name they say they have. */
async function owner({ claims } = {}) {
	const { publicKey, privateKey } = generateKeyPairSync('ed25519');
	const key = publicKey.export({ format: 'jwk' }).x;
	const label = await keyLabel(key);
	const name = claims || `${label}.${zone}`;
	const headers = (method, path, body = '', { to = domain, nonce = randomUUID() } = {}) => {
		const time = String(Date.now());
		const sig = sign(null, Buffer.from(signedText({ from: name, to, method, path: API + path, time, nonce, body })), privateKey).toString('base64url');
		return { 'X-PT-Server': name, 'X-PT-Key': key, 'X-PT-To': to, 'X-PT-Time': time, 'X-PT-Nonce': nonce, 'X-PT-Signature-2': sig };
	};
	return { key, label, name, headers };
}

/** Connects; resolves to the socket, or to the HTTP status and error it was refused with. */
function connect(headers, onRequest) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(`ws://127.0.0.1:${app.port}${API}/relay`, { headers });
		open.push(() => ws.terminate());
		ws.on('open', () => resolve(ws));
		ws.on('unexpected-response', async (_, res) => {
			let body = '';
			for await (const c of res) body += c;
			resolve({ status: res.statusCode, ...JSON.parse(body) });
		});
		ws.on('error', reject);
		ws.on('message', (raw) => {
			const m = JSON.parse(raw);
			if (m.type !== 'request') return;
			const answer = onRequest?.(m);
			if (answer !== undefined) ws.send(JSON.stringify({ type: 'response', id: m.id, ...answer }));
		});
	});
}

/** A request from the internet to an address under the relay. */
const visit = (host, path, { method = 'GET', headers = {}, body } = {}) =>
	new Promise((resolve, reject) => {
		const req = http.request({ host: '127.0.0.1', port: app.port, path, method, headers: { ...headers, Host: host } }, async (res) => {
			let text = '';
			for await (const c of res) text += c;
			resolve({ status: res.statusCode, type: res.headers['content-type'], headers: res.headers, text });
		});
		req.on('error', reject);
		req.end(body);
	});

describe('who gets an address', () => {
	it('the owner of the key it is made from, once per signature', async () => {
		const me = await owner();
		const h = me.headers('GET', '/relay');
		expect((await connect(h)).readyState).toBe(1);
		expect(await connect(h)).toMatchObject({ status: 401, error: 'replayed' });
	});

	it('nobody else: another name, another destination, no signature', async () => {
		const me = await owner();
		const thief = await owner({ claims: me.name });
		expect(await connect(thief.headers('GET', '/relay'))).toMatchObject({ status: 403, error: 'key_mismatch' });
		const other = await owner({ claims: `app.${zone}` });
		expect(await connect(other.headers('GET', '/relay'))).toMatchObject({ status: 400, error: 'name_mismatch' });
		expect(await connect(me.headers('GET', '/relay', '', { to: 'other.example' }))).toMatchObject({ error: 'wrong_destination' });
		expect(await connect({ ...me.headers('GET', '/relay'), 'X-PT-Signature-2': 'AAAA' })).toMatchObject({ error: 'bad_signature' });
		expect(await connect({})).toMatchObject({ status: 401, error: 'unsigned' });
	});

	it('not a blocked one, not many from one network, and none without a relay', async () => {
		const bad = await owner();
		await env.DB.prepare("INSERT INTO fed_peers (name, public_key, status, created_at) VALUES (?, ?, 'blocked', 1)").bind(bad.name, bad.key).run();
		expect(await connect(bad.headers('GET', '/relay'))).toMatchObject({ status: 403, error: 'blocked' });
		const again = await owner();
		for (let i = 0; i < 5; i++) (await connect((i ? await owner() : again).headers('GET', '/relay'))).close();
		expect(await connect((await owner()).headers('GET', '/relay'))).toMatchObject({ status: 429, error: 'too_many_new' });
		expect((await connect(again.headers('GET', '/relay'))).readyState).toBe(1); // a known one comes back
		env.RELAY_DOMAIN = '';
		try {
			expect(await connect((await owner()).headers('GET', '/relay'))).toMatchObject({ status: 404, error: 'no_relay' });
		} finally {
			env.RELAY_DOMAIN = zone;
		}
	});

	it('a peer is refused when its name was made from another key', async () => {
		const { fetchServerInfo } = await import('../src/platform/federation/protocol.js');
		const me = await owner();
		const evil = await owner();
		let key = me.key;
		// A relay that answers for me with a key of its own.
		await connect(me.headers('GET', '/relay'), () => ({ status: 200, body: JSON.stringify({ network: 'puretalk', name: me.name, key, protocol: 2, min_protocol: 2 }) }));
		expect((await fetchServerInfo(env, `http://${me.name}`)).key).toBe(me.key);
		key = evil.key;
		await expect(fetchServerInfo(env, `http://${me.name}`)).rejects.toMatchObject({ error: 'name_mismatch' });
	});
});

describe('what goes through', () => {
	it('signed federation requests, whole; nothing about who asked', async () => {
		const me = await owner();
		const got = [];
		await connect(me.headers('GET', '/relay'), (m) => (got.push(m), { status: 200, body: '{"ok":true}' }));
		const body = JSON.stringify({ text: 'é 👋' });
		const res = await visit(me.name, `${API}/chat/send`, { method: 'POST', body, headers: { 'X-PT-Server': 'a.example', Cookie: 'x=1', Authorization: 'Bearer y', 'X-Forwarded-For': '203.0.113.9' } });
		expect(res).toMatchObject({ status: 200, text: '{"ok":true}' });
		expect(got[0]).toMatchObject({ method: 'POST', path: `${API}/chat/send`, body, headers: { 'x-pt-server': 'a.example' } });
		expect(Object.keys(got[0].headers)).toEqual(['x-pt-server']);
	});

	it('no pages, files, other paths or big bodies, whatever the server behind it sends', async () => {
		const me = await owner();
		let asked = 0;
		let answer;
		await connect(me.headers('GET', '/relay'), () => (asked++, answer));
		for (const path of ['/', '/login', '/api/auth/guest', '/api/telegram', '/api/ws', `${API}/media/png`, `${API}/relay`, `${API}/../../auth/guest`, `${API}/a/b/c`]) {
			expect((await visit(me.name, path)).status, path).toBe(404);
			expect((await visit(me.name, path, { method: 'POST', body: '{}' })).status, path).toBe(404);
		}
		expect((await visit(me.name, `${API}/server`, { method: 'PUT', body: '{}' })).status).toBe(404);
		expect((await visit(me.name, `${API}/hello`, { method: 'POST', body: 'x'.repeat(17000) })).status).toBe(413);
		expect(asked).toBe(0);
		for (const a of [{ status: 200, body: '<script>alert(1)</script>' }, { status: 302, body: '{}' }, { status: 101, body: '{}' }, { status: 'x', body: '{}' }, { status: 200 }, { status: 200, body: JSON.stringify('x'.repeat(70000)) }]) {
			answer = { ...a, headers: { 'Set-Cookie': 'a=1', 'Content-Type': 'text/html' } };
			const res = await visit(me.name, `${API}/server`);
			expect(res.status).toBe(502);
			expect(res.type).toMatch(/^application\/json/);
			expect(res.headers['set-cookie']).toBeUndefined();
			expect(res.headers['x-content-type-options']).toBe('nosniff');
		}
	});

	it('nothing for a stranger, one that left, or one that was blocked; and it survives junk', async () => {
		const me = await owner();
		expect((await visit(me.name, `${API}/server`)).status).toBe(404);
		const ws = await connect(me.headers('GET', '/relay'), () => ({ status: 200, body: '{}' }));
		ws.send('not json');
		ws.send('{"type":"response","id":"made-up","status":200,"body":"{}"}');
		ws.send('null');
		expect((await visit(me.name, `${API}/server`)).status).toBe(200);
		await env.DB.prepare("INSERT INTO fed_peers (name, public_key, status, created_at) VALUES (?, ?, 'blocked', 1)").bind(me.name, me.key).run();
		expect((await visit(me.name, `${API}/server`)).status).toBe(404);
		await env.DB.prepare('DELETE FROM fed_peers WHERE name = ?').bind(me.name).run();
		ws.close();
		await waitFor(async () => (await visit(me.name, `${API}/server`)).status === 503);
	});

	it('a newer connection takes over from an older one, and one server can’t answer for another', async () => {
		const me = await owner();
		const first = await connect(me.headers('GET', '/relay'), () => ({ status: 200, body: '{"n":1}' }));
		const closed = new Promise((r) => first.on('close', r));
		await connect(me.headers('GET', '/relay'), () => ({ status: 200, body: '{"n":2}' }));
		expect(await closed).toBe(4001);
		expect((await visit(me.name, `${API}/server`)).text).toBe('{"n":2}');

		const slow = await owner();
		let id;
		await connect(slow.headers('GET', '/relay'), (m) => void (id = m.id));
		const spy = await connect((await owner()).headers('GET', '/relay'));
		const asked = visit(slow.name, `${API}/server`);
		await waitFor(() => id);
		spy.send(JSON.stringify({ type: 'response', id, status: 200, body: '{"spoofed":true}' }));
		expect(await asked).toMatchObject({ status: 504 });
	}, 20000);
});

const noPython = spawnSync('python3', ['-c', 'import cryptography, websockets.sync.client']).status !== 0;
describe.skipIf(noPython)('a small server at home', () => {
	const python = (file, ...args) => {
		const proc = spawn('python3', [fileURLToPath(new URL(`../examples/federation/${file}`, import.meta.url)), '--join', base, ...args]);
		const p = { proc, log: '' };
		for (const o of [proc.stdout, proc.stderr]) o.on('data', (d) => (p.log += d));
		open.push(() => proc.kill());
		return p;
	};

	it('joins with one command, passes a test chat, and keeps its address', async () => {
		const key = join(dir, 'pyecho.key');
		const name = async () => {
			const p = python('tiny_server.py', '--key', key);
			await waitFor(() => /On the network as/.test(p.log), 15000, () => p.log);
			return [p, /as (\S+)/.exec(p.log)[1]];
		};
		const [p, first] = await name();
		expect(first).toMatch(new RegExp(`^pt-[a-z2-7]{16}\\.${zone}$`));
		const { checkConnection } = await import('../src/platform/federation/testchat.js');
		expect((await checkConnection(env, `http://${first}`)).steps.at(-1)).toMatchObject({ id: 'chat', ok: true });
		p.proc.kill();
		await new Promise((r) => p.proc.on('exit', r));
		expect((await name())[1]).toBe(first);
	}, 40000);

	it('chat.py --test talks to the test partner; without it, to a person', async () => {
		const p = python('chat.py', '--test', '--key', join(dir, 'chat.key'));
		await waitFor(() => /talking to Test partner, a program/.test(p.log), 15000, () => p.log);
		await waitFor(() => /I'm the test partner/.test(p.log), 10000, () => p.log);
		p.proc.stdin.write('works?\n');
		await waitFor(() => /You said: works\?/.test(p.log), 10000, () => p.log);
		p.proc.stdin.write('/quit\n');
		await new Promise((r) => p.proc.on('exit', r));

		const { session_id } = await (await fetch(`http://127.0.0.1:${app.port}/api/auth/guest`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ age: 25 }) })).json();
		const ws = new WebSocket(`ws://127.0.0.1:${app.port}/api/ws?token=${session_id}`);
		open.push(() => ws.terminate());
		const heard = [];
		ws.on('message', (raw) => heard.push(raw.toString()));
		await new Promise((r) => ws.on('open', r));
		ws.send(JSON.stringify({ type: 'action', data: 'search_global' }));
		await waitFor(() => heard.some((e) => /"searching"/.test(e)));
		const ada = python('chat.py', '--key', join(dir, 'chat.key'), '--name', 'Ada', '--age', '30', '--gender', 'w');
		await waitFor(() => /talking to .*, 25, on localhost/.test(ada.log), 25000, () => ada.log);
		ada.proc.stdin.write('hello from home\n');
		await waitFor(() => heard.some((e) => /hello from home/.test(e)), 10000, () => ada.log);
		ws.send(JSON.stringify({ type: 'send', client_id: '1', text: 'hello back' }));
		await waitFor(() => /> hello back/.test(ada.log), 10000, () => ada.log);
	}, 70000);

	it('says no to minors, and that the age is the person’s', async () => {
		const p = python('chat.py', '--key', join(dir, 'x.key'), '--name', 'Tim', '--age', '15');
		expect(await new Promise((r) => p.proc.on('exit', r))).toBe(1);
		expect(p.log).toMatch(/for adults/);
	});
});
