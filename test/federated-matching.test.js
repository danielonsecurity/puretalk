// 1-on-1 across servers: two real server processes, each with its own users on
// the web app. They stay on their home server; the servers match them and relay.
import { freePort } from './free-port.js';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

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
	const dir = mkdtempSync(join(tmpdir(), 'pt-fm-'));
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
	const reg = await (
		await fetch(`${url}/api/auth/register`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ email: `admin@${port}.test`, password: 'correct-horse-9', username: `admin${port}` }),
		})
	).json();
	s.admin = (method, path, body) =>
		fetch(`${url}/api/admin${path}`, {
			method,
			headers: { Authorization: `Bearer ${reg.session_id}`, 'Content-Type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body),
		}).then((r) => r.json());
	return s;
}

let ip = 1;
/** Someone using a server's web app. */
async function person(server, age = 27) {
	const auth = await (
		await fetch(`${server.url}/api/auth/guest`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.7.0.${ip++}` },
			body: JSON.stringify({ age }),
		})
	).json();
	const ws = new WebSocket(`${server.url.replace('http', 'ws')}/api/ws?token=${auth.session_id}`);
	const events = [];
	ws.on('message', (raw) => events.push(JSON.parse(String(raw))));
	await new Promise((r, j) => (ws.once('open', r), ws.once('error', j)));
	const send = (f) => ws.send(JSON.stringify(f));
	const p = {
		id: auth.user_id,
		session: auth.session_id,
		events,
		ws,
		say: (text) => send({ type: 'send', client_id: String(Math.random()), text }),
		action: async (data) => {
			await new Promise((r) => setTimeout(r, 850)); // servers ignore state changes within 800 ms of the last one
			send({ type: 'action', data });
		},
		texts: () => events.filter((e) => e.type === 'message' && e.message.direction === 'out').map((e) => e.message.text || ''),
		message: (re, direction = 'out') => [...events].reverse().find((e) => e.type === 'message' && e.message.direction === direction && re.test(e.message.text || ''))?.message,
		/** Presses the newest button whose callback data starts with `prefix`. */
		press: async (prefix) => {
			const found = await waitFor(() => {
				for (const e of [...events].reverse()) {
					if (e.type !== 'message') continue;
					const b = (e.message.reply_markup?.inline_keyboard || []).flat().find((x) => x.callback_data?.startsWith(prefix));
					if (b) return { id: e.message.message_id, data: b.callback_data };
				}
				return null;
			}, 15000, () => `no button ${prefix}`);
			await new Promise((r) => setTimeout(r, 850));
			send({ type: 'callback', message_id: found.id, data: found.data });
			return found.data;
		},
		state: () => [...events].reverse().find((e) => e.type === 'state'),
		sees: (re) => waitFor(() => p.texts().some((t) => re.test(t)), 15000, () => JSON.stringify(p.texts().slice(-6))),
		inChat: () =>
			waitFor(
				() => {
					send({ type: 'get_state' });
					return p.state()?.state === 'in_1v1';
				},
				15000,
				() => JSON.stringify(p.state()),
			),
	};
	return p;
}

let a, b;
beforeAll(async () => {
	b = await startServer();
	a = await startServer({ FEDERATION_SEEDS: b.url });
	await a.admin('POST', '/federation/sync', {}); // A and B know each other
}, 60000);
afterAll(() => {
	for (const s of servers) {
		s.proc.kill();
		rmSync(s.dir, { recursive: true, force: true });
	}
});

describe('1-on-1 across servers', () => {
	it('matches someone searching on A with someone waiting on B, and relays the chat both ways', async () => {
		const bob = await person(b);
		await bob.action('search_global');
		await waitFor(() => bob.state()?.state === 'searching' || (bob.ws.send(JSON.stringify({ type: 'get_state' })), false));

		const alice = await person(a);
		await alice.action('search_global');
		await alice.inChat();
		await bob.inChat();
		// Each sees a match card for someone on the other server.
		await alice.sees(new RegExp(`🌐${b.name.replace(/[.]/g, '\\.')}`));
		await bob.sees(new RegExp(`🌐${a.name.replace(/[.]/g, '\\.')}`));

		alice.say('hi from A');
		await bob.sees(/hi from A/);
		bob.say('hello back from B');
		await alice.sees(/hello back from B/);

		// A reply threads on both sides: Bob answers Alice's message, Alice sees it as a reply to hers.
		const fromAlice = bob.message(/hi from A/);
		bob.ws.send(JSON.stringify({ type: 'send', client_id: 'r1', text: 'replying to you', reply_to: fromAlice.message_id }));
		await alice.sees(/replying to you/);
		const aliceOwn = alice.message(/hi from A/, 'in');
		const reply = await waitFor(() => alice.message(/replying to you/));
		expect(aliceOwn).toBeTruthy();
		expect(reply.reply_to_message_id).toBe(aliceOwn.message_id);

		// Media travels as a URL the other server can show (verified accounts may send media).
		await a.admin('POST', `/users/${alice.id}/verify`, {});
		const gif = 'https://media.giphy.com/media/abcdefghijkl1234/giphy.gif';
		alice.ws.send(JSON.stringify({ type: 'send', client_id: 'g1', text: '', media: { kind: 'animation', url: gif } }));
		await waitFor(
			() => bob.events.some((e) => e.type === 'message' && e.message.direction === 'out' && /abcdefghijkl1234/.test(e.message.media?.url || '')),
			15000,
			() => JSON.stringify(bob.events.filter((e) => e.type === 'message').slice(-3).map((e) => e.message)),
		);

		// A photo uploaded on A: B gets the file itself and serves its own copy.
		const auth = { Authorization: `Bearer ${alice.session}`, 'Content-Type': 'application/json' };
		const signed = await (await fetch(`${a.url}/api/media/presign?contentType=image/png&size=3`, { headers: auth })).json();
		expect((await fetch(signed.uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'image/png' }, body: new Uint8Array([5, 6, 7]) })).status).toBe(200);
		alice.ws.send(JSON.stringify({ type: 'send', client_id: 'p1', text: 'look', media: { kind: 'photo', url: signed.mediaUrl } }));
		const photo = await waitFor(() => bob.events.find((e) => e.type === 'message' && e.message.media?.kind === 'photo')?.message.media, 15000, () => JSON.stringify(signed));
		expect(photo.url.startsWith(`${b.url}/api/media/files/`)).toBe(true);
		expect((await (await fetch(photo.url)).arrayBuffer()).byteLength).toBe(3);

		// Commands are never run on the other server: they stay at home.
		alice.say('/stop please');
		await new Promise((r) => setTimeout(r, 500));
		expect(bob.texts().some((t) => t.includes('/stop please'))).toBe(false);

		// Bob leaves: Alice is told, and both are out of the chat.
		await bob.action('confirm_stop_yes');
		await alice.sees(/left|ended|skipped/i);
		await waitFor(() => (alice.ws.send(JSON.stringify({ type: 'get_state' })), alice.state()?.state !== 'in_1v1'));
		alice.ws.close();
		bob.ws.close();
	}, 60000);

	it('works the other way round: the waiting side gets the offer from the server where someone searches later', async () => {
		const carol = await person(a);
		await carol.action('search_global');
		await new Promise((r) => setTimeout(r, 1500)); // nobody anywhere yet

		const dave = await person(b);
		await dave.action('search_global'); // B finds nobody locally and offers Dave to A, where Carol waits
		await dave.inChat();
		await carol.inChat();
		dave.say('ping');
		await carol.sees(/ping/);

		await carol.action('confirm_stop_yes');
		await dave.sees(/left|ended|skipped/i);
		carol.ws.close();
		dave.ws.close();
	}, 60000);

	it("forwards a report to the reported person's server, and never rematches people who skipped each other", async () => {
		const erin = await person(b);
		await erin.action('search_global');
		await new Promise((r) => setTimeout(r, 300));
		const frank = await person(a);
		await frank.action('search_global');
		await frank.inChat();
		await erin.inChat();

		// Frank reports Erin from the match card: B's staff see it, as from Frank 🌐A.
		await frank.press('report_target_');
		await frank.press('report_reason_');
		await waitFor(async () => {
			const q = await b.admin('GET', '/reports');
			return JSON.stringify(q).includes(erin.id);
		}, 15000, () => 'no report on B');

		// Frank skips Erin ("next"); then they're both searching again, but never paired again.
		await frank.action('confirm_skip_yes');
		await erin.sees(/left|ended|skipped/i);
		await erin.action('search_global');
		await new Promise((r) => setTimeout(r, 3000));
		frank.ws.send(JSON.stringify({ type: 'get_state' }));
		erin.ws.send(JSON.stringify({ type: 'get_state' }));
		await new Promise((r) => setTimeout(r, 300));
		expect(frank.state()?.state).not.toBe('in_1v1');
		expect(erin.state()?.state).not.toBe('in_1v1');
		frank.ws.close();
		erin.ws.close();
	}, 60000);
});
