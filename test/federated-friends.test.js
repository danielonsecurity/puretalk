// Friends across servers: two real server processes. Add someone after a 1-on-1,
// see when they're on, ask them to chat again; and what a hostile server can't do.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createTinyServer } from '../examples/federation/tiny-server.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const servers = [];
let ip = 1;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = http.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });

async function until(fn, what, ms = 12000) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		const v = await fn();
		if (v) return v;
		await sleep(50);
	}
	throw new Error(`timed out: ${typeof what === 'function' ? what() : what}`);
}

async function startServer(extra = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'pt-ff-'));
	const port = await freePort();
	const url = `http://127.0.0.1:${port}`;
	const proc = spawn(process.execPath, ['--experimental-sqlite', '--no-warnings', 'src/platform/node/server.js'], {
		cwd: root,
		env: { PATH: process.env.PATH, PORT: String(port), HOST: '127.0.0.1', DATABASE_PATH: join(dir, 'db.sqlite'), MEDIA_DIR: join(dir, 'media'), PUBLIC_BASE_URL: url, TELEGRAM_MODE: 'off', BOT_MELISSA: 'off', RUN_CRON_ON_START: '0', MEDIA_SIGNING_KEY: 'test', EMAIL_VERIFICATION: 'off', FEDERATION_SEEDS: '', ...extra },
	});
	const log = [];
	proc.stdout.on('data', (d) => log.push(String(d)));
	proc.stderr.on('data', (d) => log.push(String(d)));
	const s = { url, name: `127.0.0.1:${port}`, proc, dir, log };
	servers.push(s);
	await until(() => log.join('').includes('listening'), () => log.join(''), 20000);
	s.call = async (session, method, path, body) => {
		const r = await fetch(url + path, { method, headers: { ...(session ? { Authorization: `Bearer ${session}` } : {}), 'Content-Type': 'application/json', 'X-Forwarded-For': `10.8.0.${ip}` }, body: body === undefined ? undefined : JSON.stringify(body) });
		return { status: r.status, data: await r.json() };
	};
	return s;
}

/** A registered member using the web app. */
async function member(server, username, age = 27) {
	ip++;
	const { data } = await server.call(null, 'POST', '/api/auth/register', { email: `${username}@example.test`, password: 'correct-horse-9', username, age });
	await server.call(data.session_id, 'POST', '/api/profile/update', { age, nickname: username });
	const ws = new WebSocket(`${server.url.replace('http', 'ws')}/api/ws?token=${data.session_id}`);
	const events = [];
	ws.on('message', (raw) => events.push(JSON.parse(String(raw))));
	await new Promise((r, j) => (ws.once('open', r), ws.once('error', j)));
	const send = (f) => ws.send(JSON.stringify(f));
	const texts = () => events.filter((e) => e.type === 'message' && e.message.direction === 'out').map((e) => e.message.text || '');
	const p = {
		id: data.user_id,
		session: data.session_id,
		ws,
		texts,
		say: (text) => send({ type: 'send', client_id: String(Math.random()), text }),
		action: async (d) => (await sleep(850), send({ type: 'action', data: d })),
		press: async (prefix) => {
			const b = await until(
				() => {
					for (const e of [...events].reverse()) {
						const hit = e.type === 'message' && (e.message.reply_markup?.inline_keyboard || []).flat().find((x) => x.callback_data?.startsWith(prefix));
						if (hit) return { id: e.message.message_id, data: hit.callback_data };
					}
				},
				() => `no button ${prefix}: ${JSON.stringify(texts().slice(-4))}`,
			);
			await sleep(850);
			send({ type: 'callback', message_id: b.id, data: b.data });
		},
		sees: (re) => until(() => texts().some((x) => re.test(x)), () => `${re} in ${JSON.stringify(texts().slice(-5))}\n${server.log.join('').slice(-1500)}`),
		is: (state) => until(() => (send({ type: 'get_state' }), [...events].reverse().find((e) => e.type === 'state')?.state === state), () => `state ${state}: ${JSON.stringify([...events].reverse().find((e) => e.type === 'state'))}\n${server.log.join('').slice(-1500)}`),
		friends: async () => (await server.call(data.session_id, 'GET', '/api/friends')).data.friends,
		chat: (id) => server.call(data.session_id, 'POST', `/api/friends/${id}/chat`),
	};
	return p;
}

let a, b, evil, ana, bob;
beforeAll(async () => {
	b = await startServer();
	a = await startServer({ FEDERATION_SEEDS: b.url });
	const owner = await member(a, 'owner');
	owner.ws.close();
	await a.call(owner.session, 'POST', '/api/admin/federation/sync', {});
	(await member(b, 'ownerb')).ws.close();
}, 60000);
afterAll(async () => {
	evil?.server.closeAllConnections();
	await new Promise((r) => (evil ? evil.server.close(r) : r()));
	for (const s of servers) {
		s.proc.kill();
		rmSync(s.dir, { recursive: true, force: true });
	}
});

describe('friends on another server', () => {
	it('become friends after a 1-on-1, when both want to', async () => {
		[ana, bob] = [await member(a, 'Ana'), await member(b, 'Bob')];
		await bob.action('search_global');
		await bob.is('searching');
		await ana.action('search_global');
		await Promise.all([ana.is('in_1v1'), bob.is('in_1v1')]);
		await ana.press('friend_add_');
		await bob.sees(/Ana.*wants to be your friend/);
		expect(await ana.friends()).toEqual([]);
		await bob.press('friend_accept_');
		await ana.sees(/Bob.*accepted your friend request/);
		await ana.action('confirm_stop_yes');
		await Promise.all([ana.is('idle'), bob.is('idle')]);
		const [f] = await ana.friends();
		expect(f).toMatchObject({ online: true, status: 'around' });
		expect(f.name).toMatch(/Bob 🌐/);
		expect((await bob.friends())[0].name).toMatch(/Ana 🌐/);
	}, 60000);

	it('chat again with one tap, in the same chat on both servers', async () => {
		const [f] = await ana.friends();
		const asked = await ana.chat(f.id);
		expect(asked.data).toMatchObject({ live: true });
		await bob.sees(/Ana.*wants to chat/);
		await bob.press('fchat_ok_');
		await Promise.all([ana.is('in_1v1'), bob.is('in_1v1')]);
		ana.say('hi again');
		await bob.sees(/hi again/);
		bob.say('good to see you');
		await ana.sees(/good to see you/);
		await bob.action('confirm_stop_yes');
		await Promise.all([ana.is('idle'), bob.is('idle')]);
		expect((await ana.chat(f.id)).status).toBe(400); // once an hour
	}, 60000);

	it('say not now, and stop being friends on both servers', async () => {
		const [f] = await bob.friends();
		expect((await bob.chat(f.id)).data.live).toBe(true);
		await ana.press('fchat_no_');
		await bob.sees(/Ana.*can't chat right now/);
		expect((await b.call(bob.session, 'POST', `/api/friends/${f.id}/remove`)).status).toBe(200);
		await until(async () => (await ana.friends()).length === 0, 'Ana still has Bob');
		expect(await bob.friends()).toEqual([]);
	}, 60000);

	it('gives a hostile server nothing about people it has no friendship with', async () => {
		// It joins only now: its Echo would answer the searches above.
		const port = await freePort();
		evil = createTinyServer({ url: `http://127.0.0.1:${port}`, user: { nickname: 'Echo', age: '30', gender: 'a' } });
		await evil.listen(port, '127.0.0.1');
		expect((await evil.join(b.url)).status).toBe(200);
		const post = (path, body) => evil.call(b.url, path, body);
		const me = 'mallory';
		const unknown = crypto.randomUUID();
		for (const to of [bob.id, unknown]) {
			for (const action of ['request', 'accept', 'remove', 'ask', 'answer']) {
				const r = await post('/friend', { action, from: me, to, chat: crypto.randomUUID(), accept: true, user: { id: me, age: 30 } });
				expect([action, r.status, r.data.error]).toEqual([action, 403, 'not_friends']);
			}
		}
		const s = await post('/friends/status', { friends: [{ from: me, to: bob.id }, { from: me, to: unknown }, null] });
		expect(s.data.friends.map((f) => f.status)).toEqual(['none', 'none', 'none']);
	}, 30000);

	it('lets a chat partner ask, but not decide for our user', async () => {
		const post = (path, body) => evil.call(b.url, path, body);
		await bob.action('search_global');
		await bob.is('in_1v1'); // with the hostile server's own user
		expect(evil.chat.them).toBe(bob.id);
		const from = 'echo';
		expect((await post('/friend', { action: 'accept', from, to: bob.id })).status).toBe(403); // Bob never asked
		expect((await post('/friend', { action: 'request', from, to: bob.id })).status).toBe(200);
		expect((await post('/friend', { action: 'accept', from, to: bob.id })).status).toBe(403); // still his choice
		expect((await post('/friends/status', { friends: [{ from, to: bob.id }] })).data.friends[0].status).toBe('none');
		expect(await bob.friends()).toEqual([]);
	}, 30000);

	it('matches a visitor with someone on a third server', async () => {
		await bob.action('confirm_stop_yes');
		await bob.is('idle');
		await until(() => !evil.chat, 'the third server still has a chat');
		// Ana, from A, visits B. Only B knows the third server, whose Echo is free.
		await ana.action('fed_menu');
		await ana.press(`fed_visit_${b.name}`);
		await ana.sees(/You are now/);
		await ana.action('search_global');
		await until(() => evil.chat, () => `no match\n${b.log.join('').slice(-1500)}`);
		ana.say('hello from a visitor');
		await ana.sees(/You said: hello from a visitor/);

		// It was her visitor account on B that was matched.
		const guest = evil.chat.them;
		await ana.action('confirm_stop_yes');
		await until(() => !evil.chat, 'the chat did not end');
		evil.server.closeAllConnections();
		const { DatabaseSync } = await import('node:sqlite');
		const db = new DatabaseSync(join(b.dir, 'db.sqlite'));
		expect(db.prepare('SELECT peer FROM fed_accounts WHERE user_id = ?').get(guest)).toEqual({ peer: a.name });
		db.close();
	}, 40000);
});
