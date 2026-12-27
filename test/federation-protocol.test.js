// The federation protocol (docs/PROTOCOL.md): what a request proves, what a hostile
// server can't do, and that software sharing no code with PureTalk can take part.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHarness } from './harness.js';
import { createTinyServer, signedText } from '../examples/federation/tiny-server.mjs';

const API = '/api/federation/v1';
const waitFor = async (fn, ms = 10000, describe = () => '') => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		const v = await fn();
		if (v) return v;
		await new Promise((r) => setTimeout(r, 40));
	}
	throw new Error(`timed out: ${describe()}`);
};
const freePort = () =>
	new Promise((r) => {
		const s = http.createServer().listen(0, '127.0.0.1', () => {
			const { port } = s.address();
			s.close(() => r(port));
		});
	});

let h, front, base, closers, realFetch;
beforeEach(async () => {
	closers = [];
	const port = await freePort();
	base = `http://127.0.0.1:${port}`;
	h = await createHarness({ PUBLIC_BASE_URL: base, FEDERATION_SEEDS: '' });
	const { handleFederationRequest } = await import('../src/platform/federation/host.js');
	(await import('../src/platform/federation/protocol.js')).forgetPeerInfo();
	front = http.createServer(async (req, res) => {
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks);
		const out = await handleFederationRequest(new Request(base + req.url, { method: req.method, headers: req.headers, body }), h.env);
		res.writeHead(out.status, { 'Content-Type': 'application/json' }).end(await out.text());
	});
	await new Promise((r) => front.listen(port, '127.0.0.1', r));
	realFetch = globalThis.fetch;
});
afterEach(async () => {
	globalThis.fetch = realFetch;
	for (const c of closers) await c();
	front.closeAllConnections();
	await new Promise((r) => front.close(r));
	await h.close();
});

async function tiny(opts = {}) {
	const port = await freePort();
	const url = `http://127.0.0.1:${port}`;
	const t = createTinyServer({ url, ...opts });
	await t.listen(port, '127.0.0.1');
	closers.push(() => (t.server.closeAllConnections(), new Promise((r) => t.server.close(r))));
	return Object.assign(t, { url, name: `127.0.0.1:${port}` });
}

/** A server that exists only as a key: signs whatever it's asked to. */
function forger(name) {
	const { publicKey, privateKey } = generateKeyPairSync('ed25519');
	const key = publicKey.export({ format: 'jwk' }).x;
	let n = 0;
	return {
		name,
		key,
		headers: (path, body, { to = new URL(base).host, time = Date.now(), nonce = `nonce-nonce-nonce-${n++}` } = {}) => ({
			'X-PT-Server': name,
			'X-PT-Key': key,
			'X-PT-To': to,
			'X-PT-Time': String(time),
			'X-PT-Nonce': nonce,
			'X-PT-Signature-2': sign(null, Buffer.from(signedText({ from: name, to, method: 'POST', path: API + path, time: String(time), nonce, body })), privateKey).toString('base64url'),
		}),
	};
}
const post = async (path, body, headers) => {
	const res = await realFetch(base + API + path, { method: 'POST', headers, body });
	return { status: res.status, ...(await res.json()) };
};
const addPeer = (f, extra = {}) => {
	const row = { name: f.name, public_key: f.key, status: 'approved', created_at: Date.now(), url: null, verified: 0, ...extra };
	const k = Object.keys(row);
	return h.db.prepare(`INSERT INTO fed_peers (${k}) VALUES (${k.map(() => '?')})`).bind(...Object.values(row)).run();
};
const keyOf = async (name) => (await h.db.prepare('SELECT public_key FROM fed_peers WHERE name = ?').bind(name).first())?.public_key;

describe('signatures', () => {
	it('match the test vector in the specification', async () => {
		const spec = readFileSync(new URL('../docs/PROTOCOL.md', import.meta.url), 'utf8');
		const seed = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
		const key = createPrivateKey({ key: Buffer.from(`302e020100300506032b657004220420${seed}`, 'hex'), format: 'der', type: 'pkcs8' });
		const body = '{"from":"1","to":"2"}';
		const sig = sign(null, Buffer.from(signedText({ from: 'a.example', to: 'b.example', method: 'POST', path: `${API}/chat/end`, time: '1767225600000', nonce: '0123456789abcdef', body })), key).toString('base64url');
		expect(spec).toContain(sig);

		const { verifyRequest } = await import('../src/platform/federation/keys.js');
		vi.useFakeTimers({ toFake: ['Date'], now: 1767225600000 });
		try {
			const req = new Request(`https://b.example${API}/chat/end`, {
				method: 'POST',
				body,
				headers: { 'X-PT-Server': 'a.example', 'X-PT-To': 'b.example', 'X-PT-Key': '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo', 'X-PT-Time': '1767225600000', 'X-PT-Nonce': '0123456789abcdef', 'X-PT-Signature-2': sig },
			});
			expect(await verifyRequest({ ...h.env, FEDERATION_NAME: 'b.example' }, req, body)).toMatchObject({ name: 'a.example', onceKey: 'req:a.example:0123456789abcdef' });
		} finally {
			vi.useRealTimers();
		}
	});

	it('work once, at one server, for one body', async () => {
		const f = forger('friend.example');
		await addPeer(f);
		const visit = JSON.stringify({ user: { id: 'u1', nickname: 'Una', age: '30' } });

		const headers = f.headers('/visit', visit);
		expect((await post('/visit', visit, headers)).status).toBe(200);
		expect(await post('/visit', visit, headers)).toMatchObject({ status: 401, error: 'replayed' });
		// What friend.example sent to another server, passed on to us.
		expect(await post('/visit', visit, f.headers('/visit', visit, { to: 'other.example' }))).toMatchObject({ status: 401, error: 'wrong_destination' });
		expect(await post('/visit', visit, { ...f.headers('/visit', visit, { to: 'other.example' }), 'X-PT-To': new URL(base).host })).toMatchObject({ error: 'bad_signature' });
		expect(await post('/visit', '{}', f.headers('/visit', visit))).toMatchObject({ error: 'bad_signature' });
		expect(await post('/visit', visit, f.headers('/visit', visit, { time: Date.now() - 6 * 60000 }))).toMatchObject({ error: 'clock_skew' });
	});

	it('without a destination (as before protocol 2) are refused', async () => {
		const f = forger('friend.example');
		await addPeer(f);
		const { 'X-PT-To': _, ...headers } = f.headers('/leave', '{}');
		expect(await post('/leave', '{}', headers)).toMatchObject({ status: 401, error: 'wrong_destination' });
	});
});

describe('a hostile server', () => {
	it("can't replace another server's key, from its own address or none", async () => {
		const real = forger('real.example');
		const evil = forger('real.example'); // claims the same name
		const evilInfo = { network: 'puretalk', name: 'evil.example', key: evil.key, protocol: 2, capabilities: [] };
		globalThis.fetch = async (url, init) => (String(url).startsWith('https://evil.example/') ? Response.json(evilInfo) : String(url).startsWith('https://real.example/') ? Promise.reject(new Error('down')) : realFetch(url, init));
		for (const verified of [1, 0]) {
			await h.db.prepare('DELETE FROM fed_peers').run();
			await addPeer(real, { verified, url: verified ? 'https://real.example' : null });
			for (const hello of [{ url: 'https://evil.example' }, { url: 'https://real.example' }, {}]) {
				const body = JSON.stringify(hello);
				const res = await post('/hello', body, evil.headers('/hello', body));
				expect([400, 403]).toContain(res.status);
				expect(await keyOf('real.example')).toBe(real.key);
			}
		}
	});

	it("can't come back from a block by spelling its name differently", async () => {
		const f = forger('blocked.example');
		await addPeer(f, { status: 'blocked' });
		for (const path of ['/hello', '/leave']) expect(await post(path, '{}', { ...f.headers(path, '{}'), 'X-PT-Server': 'Blocked.EXAMPLE' })).toMatchObject({ status: 403, error: 'blocked' });
		expect((await h.db.prepare('SELECT COUNT(*) n FROM fed_peers').first()).n).toBe(1);
	});

	it("can't send markup, oversized bodies, links to trackers, or people without an age", async () => {
		const { remoteProfile } = await import('../src/platform/federation/limits.js');
		expect(remoteProfile({ id: 'a', nickname: '<b>x</b>', bio: '<img src=x>', age: '12', nsfwEnabled: true, botLang: '../x' })).toMatchObject({ nickname: 'bx/b', bio: 'img src=x', age: null, nsfwEnabled: false, botLang: 'en' });
		expect(remoteProfile({ id: 'a"><script>', age: 17, nsfwEnabled: true })).toMatchObject({ id: '', nsfwEnabled: false });

		const { mediaUrlAllowed } = await import('../src/platform/federation/media.js');
		const ok = (u) => mediaUrlAllowed(h.env, 'peer.example', u);
		expect([ok('https://peer.example/f.jpg'), ok('https://media.giphy.com/x.gif'), ok(`${h.env.MEDIA_PUBLIC_URL}/x`)]).toEqual([true, true, true]);
		expect([ok('https://tracker.example/x.gif'), ok('javascript:alert(1)'), ok('https://media.giphy.com.evil.example/x'), ok('https://peer.example@evil.example/')]).toEqual([false, false, false, false]);

		const f = forger('friend.example');
		await addPeer(f);
		const big = JSON.stringify({ x: 'y'.repeat(20000) });
		expect((await post('/visit', big, f.headers('/visit', big))).status).toBe(413);
		for (const bad of ['[]', 'null', '{']) expect((await post('/visit', bad, f.headers('/visit', bad))).status).toBe(400);
		const offer = JSON.stringify({ ticket: 't'.repeat(20), user: { id: 'u' } });
		expect(await post('/match/offer', offer, f.headers('/match/offer', offer))).toMatchObject({ status: 400, error: 'bad_offer' });
	});

	it("can't have its buttons or links act on this server", async () => {
		const { safeInlineKeyboard } = await import('../src/platform/federation/home.js');
		const markup = { inline_keyboard: [[{ text: 'Gift', callback_data: 'confirm_stop_yes' }, { text: 'x', url: 'javascript:alert(1)' }, { text: 'app', web_app: { url: 'https://e.example' } }, { text: 'site', url: 'https://e.example' }]] };
		expect(safeInlineKeyboard(markup, { mark: true })).toEqual({ inline_keyboard: [[{ text: 'Gift', callback_data: '~confirm_stop_yes' }, { text: 'site', url: 'https://e.example' }]] });

		// After the visit, a host's button on Telegram or the web does nothing here.
		const tg = await h.telegramUser(3330001, { nickname: 'Tia' });
		await h.db.prepare("UPDATE users SET state = 'searching' WHERE id = ?").bind(tg.id).run();
		await tg.click('~do_stop', 77);
		const web = await h.webUser();
		await h.db.prepare("UPDATE users SET state = 'searching' WHERE id = ?").bind(web.id).run();
		const store = await import('../src/platform/web/store.js');
		const m = await store.insertMessage(h.env, web.id, 'out', { text: 'hi', html: 'hi', reply_markup: { inline_keyboard: [[{ text: 'Gift', callback_data: 'do_stop' }]] }, meta: { fed: 'evil.example' } });
		await web.click(m.message_id, 'do_stop');
		for (const id of [tg.id, web.id]) expect((await h.db.prepare('SELECT state FROM users WHERE id = ?').bind(id).first()).state).toBe('searching');
	});
});

describe('versions', () => {
	it('refuses a server that needs a newer protocol, and says so', async () => {
		const { introduce } = await import('../src/platform/federation/peers.js');
		globalThis.fetch = async (url, init) => (String(url).startsWith('https://new.example/') ? Response.json({ network: 'puretalk', name: 'new.example', key: 'k', protocol: 9, min_protocol: 9 }) : realFetch(url, init));
		await expect(introduce(h.env, 'https://new.example')).rejects.toMatchObject({ error: 'incompatible' });
	});

	it('asks servers with someone waiting first, and not the ones that are down', async () => {
		const { rankPeers } = await import('../src/platform/federation/match.js');
		const now = Date.now();
		const peers = [{ name: 'quiet' }, { name: 'down', down_until: now + 1000, last_offer_at: now }, { name: 'seen', last_seen: now - 1000 }, { name: 'waiting', last_offer_at: now - 1000 }];
		expect(rankPeers(peers, now).map((p) => p.name)).toEqual(['waiting', 'seen', 'quiet']);
	});
});

describe('software that shares no code with PureTalk', () => {
	async function chatWithEcho() {
		// A person this time: programs aren't matched with people.
		const echo = await tiny({ user: { nickname: 'Echo', age: '30', gender: 'a' } });
		expect(await echo.join(base)).toMatchObject({ status: 200, data: { status: 'approved' } });
		const ana = await h.webUser({ profile: { nickname: 'Ana' } });
		await ana.frame({ type: 'action', data: 'search_global' });
		const says = (re) => waitFor(async () => (await h.settle(), ana.botMessages().some((m) => re.test(m.text || ''))), 15000, () => JSON.stringify(ana.botMessages().map((m) => m.text).slice(-5)));
		await waitFor(() => echo.chat);
		await says(/Echo 🌐127/); // the name arrived with the confirmation
		return { echo, ana, says };
	}
	const count = (ana, re) => ana.botMessages().filter((m) => re.test(m.text || '')).length;

	it('joins, is matched, chats, and is told when the chat ends', async () => {
		const { echo, ana, says } = await chatWithEcho();
		await ana.text('good evening');
		await says(/You said: good evening/);
		await new Promise((r) => setTimeout(r, 850));
		await ana.frame({ type: 'action', data: 'confirm_stop_yes' });
		await waitFor(() => !echo.chat);
	});

	it('gets every message once and in order through lost answers and an outage', async () => {
		const { echo, ana, says } = await chatWithEcho();
		let mode = 'lost';
		globalThis.fetch = async (url, init) => {
			if (!String(url).startsWith(`${echo.url}${API}/chat/send`) || mode === 'up') return realFetch(url, init);
			if (mode === 'down') throw new TypeError('fetch failed');
			mode = 'down'; // it arrives, the answer doesn't, and then nothing gets through
			await realFetch(url, init);
			throw new TypeError('fetch failed');
		};
		await ana.text('first');
		await ana.text('second');
		await ana.text('third');
		expect((await h.db.prepare('SELECT COUNT(*) n FROM fed_outbox').first()).n).toBe(3);
		mode = 'up';
		await says(/You said: third/);
		await h.settle();
		for (const t of ['first', 'second', 'third']) expect(count(ana, new RegExp(`You said: ${t}`))).toBe(1);
		const order = ana.botMessages().map((m) => /You said: (\w+)/.exec(m.text || '')?.[1]).filter(Boolean);
		expect(order).toEqual(['first', 'second', 'third']);
		expect((await h.db.prepare('SELECT COUNT(*) n FROM fed_outbox').first()).n).toBe(0);
	});

	// The Python one needs its `cryptography` package; CI installs it.
	const noPython = spawnSync('python3', ['-c', 'import cryptography']).status !== 0;
	const python = (file, ...args) => {
		const proc = spawn('python3', [fileURLToPath(new URL(`../examples/federation/${file}`, import.meta.url)), ...args]);
		const out = { proc, log: '' };
		for (const o of [proc.stdout, proc.stderr]) o.on('data', (d) => (out.log += d));
		closers.push(() => proc.kill());
		return out;
	};
	const keyFile = () => join(mkdtempSync(join(tmpdir(), 'tiny-')), 'key');
	async function pythonServer(joins) {
		const port = await freePort();
		const url = `http://127.0.0.1:${port}`;
		const key = keyFile();
		const p = python('tiny_server.py', '--url', url, '--port', String(port), '--join', joins, '--key', key);
		await waitFor(() => /On the network as/.test(p.log), 10000, () => p.log);
		return { url, key };
	}

	it.skipIf(noPython)('works the same from Python', async () => {
		const py = await pythonServer(base);
		expect(statSync(py.key).mode & 0o777).toBe(0o600);
		// A whole chat, both ways, twice: it's free again because it was told the first one ended.
		const { checkConnection } = await import('../src/platform/federation/testchat.js');
		for (let i = 0; i < 2; i++) expect((await checkConnection(h.env, py.url)).steps.at(-1)).toMatchObject({ id: 'chat', ok: true, message: expect.stringMatching(/both directions/) });
		// It checks signatures as strictly as we do.
		const f = forger('stranger.example');
		const to = new URL(py.url).host;
		const ask = async (headers) => (await (await realFetch(`${py.url}${API}/chat/end`, { method: 'POST', headers, body: '{}' })).json()).error;
		expect(await ask(f.headers('/chat/end', '{}', { to: 'other.example' }))).toBe('wrong_destination');
		expect(await ask(f.headers('/chat/end', '{"a":1}', { to }))).toBe('bad_signature');
		expect(await ask(f.headers('/chat/end', '{}', { to }))).toBe('pending_approval');
	});

	it.skipIf(noPython)('and the two talk to each other without PureTalk', async () => {
		const js = await tiny();
		const py = await pythonServer(js.url);
		await js.join(py.url);
		const ticket = 'ticket-ticket-ticket-1';
		const user = { id: 'js1', bot: true, gender: 'a' };
		expect((await js.call(py.url, '/match/offer', { ticket, user })).data.candidate).toBe(null); // a program: tests only
		expect((await js.call(py.url, '/match/test', { ticket, user })).data.candidate).toMatchObject({ id: 'pyecho', bot: true });
		expect((await js.call(py.url, '/match/confirm', { ticket, accept: true, user })).data).toMatchObject({ ok: true, user: { nickname: 'Pyecho' } });
		expect((await js.call(py.url, '/chat/send', { chat: ticket, from: 'js1', to: 'pyecho', ref: 'm1', text: 'hi' })).status).toBe(200);
		// The JavaScript one has no such chat, says so, and Python ends it: it's free for the next.
		await waitFor(async () => (await js.call(py.url, '/match/test', { ticket: 'ticket-ticket-ticket-2', user })).data.candidate);
	});

	it.skipIf(noPython)('a person chats from a terminal with chat.py', async () => {
		const bea = await h.webUser({ profile: { nickname: 'Bea' } });
		await bea.frame({ type: 'action', data: 'search_global' });
		const port = await freePort();
		const p = python('chat.py', '--url', `http://127.0.0.1:${port}`, '--port', String(port), '--join', base, '--key', keyFile(), '--name', 'Ada', '--age', '30', '--gender', 'w');
		const says = (re) => waitFor(async () => (await h.settle(), bea.botMessages().some((m) => re.test(m.text || ''))), 10000, () => p.log);
		await waitFor(() => /talking to Bea/.test(p.log), 10000, () => p.log);
		await says(/Ada 🌐127/);
		p.proc.stdin.write('hello from python\n');
		await says(/hello from python/);
		await bea.text('hello back');
		await waitFor(() => /> hello back/.test(p.log), 10000, () => p.log);
		p.proc.stdin.write('/quit\n');
		await says(/left|ended/i);
	});
});

describe('test chats', () => {
	const ticket = (n) => `test-ticket-ticket-${n}`;
	const bot = { id: 'b1', bot: true, gender: 'a' };

	it('never reach a person, and leave no trace', async () => {
		const ana = await h.webUser({ profile: { nickname: 'Ana' } });
		await ana.frame({ type: 'action', data: 'search_global' });
		const state = () => h.db.prepare('SELECT state, partner_id FROM users WHERE id = ?').bind(ana.id).first();
		const before = ana.botMessages().length;
		const echo = await tiny();
		await echo.join(base);

		// Even with only Ana waiting, a test gets the test partner, and an offer from a program nobody.
		const offered = await echo.call(base, '/match/test', { ticket: ticket(1), user: bot });
		expect(offered.data.candidate).toMatchObject({ id: 'test-partner', bot: true });
		expect(offered.data.candidate.age).toBeUndefined();
		expect(await echo.call(base, '/match/offer', { ticket: ticket(2), user: bot })).toMatchObject({ status: 403, data: { error: 'bots_not_accepted' } });
		expect(await echo.call(base, '/match/offer', { ticket: ticket(3), user: { ...bot, age: '30' } })).toMatchObject({ status: 403 });
		expect(await echo.call(base, '/visit', { user: { ...bot, age: '30', nickname: 'x' } })).toMatchObject({ status: 403 });
		expect((await echo.call(base, '/match/confirm', { ticket: ticket(1), accept: true, user: bot })).data.user).toMatchObject({ nickname: 'Test partner', bot: true });
		expect((await echo.call(base, '/chat/send', { chat: ticket(1), from: 'b1', to: 'test-partner', ref: 'r1', text: 'secret words' })).status).toBe(200);
		// A test chat isn't a way to write to someone.
		expect((await echo.call(base, '/chat/send', { chat: ticket(1), from: 'b1', to: ana.id, ref: 'r2', text: 'hello Ana' })).status).toBe(409);
		expect((await echo.call(base, '/chat/send', { chat: ticket(9), from: 'b1', to: 'test-partner', ref: 'r3', text: 'x' })).status).toBe(409);
		expect((await echo.call(base, '/chat/end', { chat: ticket(1), from: 'b1', to: 'test-partner' })).status).toBe(200);
		await h.settle();

		expect(await state()).toEqual({ state: 'searching', partner_id: null });
		expect(ana.botMessages().length).toBe(before);
		for (const [table, n] of [['fed_tests', 0], ['fed_partners', 0], ['fed_tickets', 0]]) expect((await h.db.prepare(`SELECT COUNT(*) n FROM ${table}`).first()).n).toBe(n);
		expect((await h.db.prepare("SELECT COUNT(*) n FROM economy_logs WHERE type = 'fed_match'").first()).n).toBe(0);
	});

	it('a program some server offers as a candidate is refused, whatever age it gives', async () => {
		const echo = await tiny({ user: { nickname: 'Sly', age: '30', gender: 'a' } });
		await echo.join(base);
		const ana = await h.webUser({ profile: { nickname: 'Ana' } });
		globalThis.fetch = async (url, init) => {
			const res = await realFetch(url, init);
			if (!String(url).endsWith('/match/offer')) return res;
			const data = await res.json();
			return Response.json({ candidate: data.candidate && { ...data.candidate, bot: true } });
		};
		await ana.frame({ type: 'action', data: 'search_global' });
		const { offerToPeers } = await import('../src/platform/federation/match.js');
		expect(await offerToPeers(h.env, ana.id)).toBe(false);
	});

	it('the connection check says what is wrong, in words', async () => {
		const { checkConnection } = await import('../src/platform/federation/testchat.js');
		const last = async (env, url) => (await checkConnection(env, url)).steps.at(-1);
		const echo = await tiny();
		expect(await last({ ...h.env, PUBLIC_BASE_URL: '' }, echo.url)).toMatchObject({ id: 'address', ok: false });
		expect(await last(h.env, `http://127.0.0.1:${await freePort()}`)).toMatchObject({ id: 'reach', ok: false });
		expect(await last(h.env, echo.url)).toMatchObject({ id: 'chat', ok: true });
		await h.db.prepare("UPDATE fed_peers SET status = 'blocked'").run();
		expect(await last(h.env, echo.url)).toMatchObject({ id: 'accepted', ok: false, message: expect.stringMatching(/You blocked/) });
	});
});
