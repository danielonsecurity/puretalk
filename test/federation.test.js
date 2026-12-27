// Federation end to end: this process is the "home" instance (Telegram + web
// users, like the Docker container); a separate Node server process is the
// "host" (like the Cloudflare deployment). Home users visit the host, join its
// lounge, talk to its people and get matched with them.
import { freePort } from './free-port.js';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createHarness } from './harness.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let host; // { url, proc, dir, log }

async function startHost(extra = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'pt-host-'));
	const port = await freePort();
	const url = `http://127.0.0.1:${port}`;
	const proc = spawn(process.execPath, ['--experimental-sqlite', '--no-warnings', 'src/platform/node/server.js'], {
		cwd: root,
		env: {
			PATH: process.env.PATH,
			PORT: String(port),
			HOST: '127.0.0.1',
			DATABASE_PATH: join(dir, 'host.db'),
			MEDIA_DIR: join(dir, 'media'),
			PUBLIC_BASE_URL: url,
			TELEGRAM_MODE: 'off',
			BOT_MELISSA: 'off',
			RUN_CRON_ON_START: '0',
			FEDERATION_SEEDS: '', // never contact the real puretalk.chat from tests
			MEDIA_SIGNING_KEY: 'test',
			...extra,
		},
	});
	const log = [];
	proc.stdout.on('data', (d) => log.push(String(d)));
	proc.stderr.on('data', (d) => log.push(String(d)));
	await waitFor(() => log.join('').includes('listening'), 15000, () => log.join(''));
	return { url, proc, dir, log };
}

async function waitFor(fn, ms = 8000, describe = () => '') {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		const v = await fn();
		if (v) return v;
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error(`timed out: ${describe()}`);
}

/** A person using the host's own web app. */
async function hostUser(age = 25) {
	const auth = await (
		await fetch(`${host.url}/api/auth/guest`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ age }) })
	).json();
	const ws = new WebSocket(`${host.url.replace('http', 'ws')}/api/ws?token=${auth.session_id}`);
	const events = [];
	ws.on('message', (raw) => events.push(JSON.parse(String(raw))));
	await new Promise((r, j) => (ws.once('open', r), ws.once('error', j)));
	const send = (f) => ws.send(JSON.stringify(f));
	return {
		id: auth.user_id,
		session: auth.session_id,
		events,
		ws,
		say: (text) => send({ type: 'send', client_id: String(Math.random()), text }),
		action: (data) => send({ type: 'action', data }),
		texts: () => events.filter((e) => e.type === 'message' && e.message.direction === 'out').map((e) => e.message.text || ''),
	};
}

beforeAll(async () => {
	host = await startHost({ FEDERATION_AUTO_APPROVE: '*' });
	host.name = new URL(host.url).host; // a server is named after its address
}, 30000);

afterAll(() => {
	host?.proc.kill();
	if (host) rmSync(host.dir, { recursive: true, force: true });
});

let h;
beforeEach(async () => {
	h = await createHarness({ FEDERATION_HOSTS: host.url, FEDERATION_SEEDS: '', PUBLIC_BASE_URL: 'http://home.test' });
	const { setFederationLinkDriver } = await import('../src/platform/federation/home.js');
	setFederationLinkDriver((url, token) => new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } }));
	// What the cron does: introduce ourselves to the configured hosts.
	const { federationMaintenance } = await import('../src/platform/federation/peers.js');
	await federationMaintenance(h.env, { force: true });
});
afterEach(async () => {
	const { setFederationLinkDriver, closeLink } = await import('../src/platform/federation/home.js');
	const { results } = await h.db.prepare('SELECT user_id FROM fed_visits').all();
	for (const r of results) closeLink(r.user_id);
	setFederationLinkDriver(null);
	await h.close();
});

const settle = async () => {
	const { settleFederation } = await import('../src/platform/federation/home.js');
	await settleFederation();
	await h.settle();
};
const sees = (user, re) => async () => {
	await settle();
	return user.botMessages().some((m) => re.test(m.text || ''));
};

async function visit(user) {
	await user.text('/instances');
	await user.press('fed_visit_');
	// Wait for the host's own menu to arrive through the link.
	await waitFor(async () => {
		await settle();
		return user.botMessages().some((m) => m.meta?.fed === host.name && /Welcome/.test(m.text || ''));
	}, 8000, () => JSON.stringify(user.botMessages().map((m) => m.text?.slice(0, 50))));
	await new Promise((r) => setTimeout(r, 850)); // the host ignores state-changing taps within 800 ms of the last action
	return h.db.prepare('SELECT * FROM fed_visits WHERE user_id = ?').bind(user.id).first();
}

describe('visiting another instance', () => {
	it('lets a home web user join the host lounge and chat with host users both ways', async () => {
		const alice = await h.webUser({ profile: { nickname: 'AliceHome' } });
		const v = await visit(alice);
		expect(v.host_name).toBe(host.name);
		// Host messages are marked as coming from the host.
		expect(alice.botMessages().some((m) => m.meta?.fed === host.name)).toBe(true);

		const bob = await hostUser();
		bob.action('join_lobby_global_sfw_lounge');
		await waitFor(() => bob.events.some((e) => e.type === 'state' && e.state === 'in_group'));

		await alice.frame({ type: 'action', data: 'join_lobby_global_sfw_lounge' });
		await waitFor(async () => {
			await settle();
			return alice.events.some((e) => e.type === 'state' && e.state === 'in_group' && e.room?.id === 'global_sfw_lounge');
		}, 8000, () => JSON.stringify(alice.events.map((e) => [e.type, e.state, e.message?.text?.slice(0, 30)])) + host.log.join('').slice(-800));

		bob.say('hello from the host');
		await waitFor(sees(alice, /hello from the host/));

		await alice.text('hi from home');
		await waitFor(() => bob.texts().some((t) => /hi from home/.test(t)));
		// The host shows where the visitor comes from.
		expect(bob.texts().find((t) => /hi from home/.test(t))).toMatch(/AliceHome.*home\.test/s);

		// Replies map onto the other side's message ids.
		const hostMsg = alice.botMessages().find((m) => /hello from the host/.test(m.text));
		await alice.text('replying', { reply_to: hostMsg.message_id });
		await waitFor(() => bob.events.some((e) => e.type === 'message' && /replying/.test(e.message.text || '') && e.message.reply_to_message_id));

		// Coming home ends the visit and takes Alice out of the host lounge.
		await alice.text('/home');
		await settle();
		expect(await h.db.prepare('SELECT 1 FROM fed_visits WHERE user_id = ?').bind(alice.id).first()).toBeFalsy();
		expect(alice.botMessages().some((m) => /Back on home\.test/.test(m.text))).toBe(true);
		bob.say('anyone still here?');
		await new Promise((r) => setTimeout(r, 300));
		await settle();
		expect(alice.botMessages().some((m) => /anyone still here/.test(m.text))).toBe(false);
		bob.ws.close();
	});

	it("member lists include visitors on both sides, and a visitor's list refreshes when someone joins", async () => {
		const alice = await h.webUser({ profile: { nickname: 'AliceHome' } });
		await visit(alice);
		const bob = await hostUser();
		bob.action('join_lobby_global_sfw_lounge');
		await waitFor(() => bob.events.some((e) => e.type === 'state' && e.state === 'in_group'));
		await alice.frame({ type: 'action', data: 'join_lobby_global_sfw_lounge' });
		await waitFor(async () => {
			await settle();
			return alice.events.some((e) => e.type === 'state' && e.state === 'in_group');
		});
		const rosterOf = async (base, session) =>
			(await (await fetch(`${base}/api/rooms/roster`, { headers: { Authorization: `Bearer ${session}` } })).json()).roster || [];
		const names = (r) => r.map((m) => m.name || m.nickname || m.displayName || JSON.stringify(m).slice(0, 40));
		// The host lists the visitor.
		let last = [];
		await waitFor(async () => (last = await rosterOf(host.url, bob.session)).some((m) => m.name === 'AliceHome'), 8000, () => JSON.stringify(last));
		// The visitor's list (through home) lists the host's people.
		const worker = (await import('../src/index.js')).default;
		const homeRoster = async () => {
			const res = await worker.fetch(new Request('http://home.test/api/rooms/roster', { headers: { Authorization: `Bearer ${alice.session}` } }), h.env, h.ctx);
			return (await res.json()).roster || [];
		};
		expect((await homeRoster()).map((m) => m.id)).toContain(bob.id)
		// Someone else joins on the host: the visitor gets the join notice (the web reloads its list on it).
		const carol = await hostUser();
		carol.action('join_lobby_global_sfw_lounge');
		await waitFor(async () => {
			await settle();
			return alice.events.some((e) => e.type === 'message' && e.message.meta?.room_event === 'join');
		}, 8000, () => JSON.stringify(alice.events.filter((e) => e.type === 'message').map((e) => [e.message.text?.slice(0, 40), e.message.meta?.room_event])));
		expect((await homeRoster()).map((m) => m.id)).toEqual(expect.arrayContaining([bob.id, carol.id]));
		bob.ws.close();
		carol.ws.close();
	});

	it('matches a home user 1-on-1 with a host user and relays the chat', async () => {
		const carol = await h.webUser({ profile: { nickname: 'CarolHome' } });
		await visit(carol);
		const dave = await hostUser();

		await carol.frame({ type: 'action', data: 'search_global' });
		dave.action('search_global');
		await waitFor(async () => {
			await settle();
			return carol.events.some((e) => e.type === 'state' && e.state === 'in_1v1');
		}, 10000);

		dave.say('hey stranger');
		await waitFor(sees(carol, /hey stranger/));
		await carol.text('hey from another server');
		await waitFor(() => dave.texts().some((t) => /hey from another server/.test(t)));

		// Buttons on host messages are pressed on the host (stop -> confirm).
		await carol.frame({ type: 'action', data: 'do_stop' });
		await waitFor(async () => {
			await settle();
			return carol.findButton('confirm_stop_yes');
		});
		await carol.press('confirm_stop_yes');
		await waitFor(() => dave.events.some((e) => e.type === 'state' && e.state === 'idle'));
		dave.ws.close();
	});

	it('works for Telegram users at home too', async () => {
		const tg = await h.telegramUser(2220001, { nickname: 'TgVisitor' });
		await tg.text('/instances');
		await tg.press('fed_visit_');
		await waitFor(async () => {
			await settle();
			return tg.calls('sendMessage').some((c) => /You are now on/.test(c.body.text));
		});
		const erin = await hostUser();
		erin.action('join_lobby_global_sfw_lounge');
		await waitFor(() => erin.events.some((e) => e.type === 'state' && e.state === 'in_group'));

		// The host's menus arrive on Telegram with working buttons: open the hub and join its lounge.
		await waitFor(async () => {
			await settle();
			return tg.calls().some((c) => c.body.reply_markup?.keyboard);
		});
		await new Promise((r) => setTimeout(r, 850));
		const hubLabel = tg
			.calls()
			.filter((c) => c.body.reply_markup?.keyboard)
			.at(-1)
			.body.reply_markup.keyboard.flat()
			.map((b) => b.text || b)
			.find((t) => /Hub/.test(t));
		await tg.text(hubLabel);
		await waitFor(async () => {
			await settle();
			return tg.findButton('hub_view_sfw') || tg.findButton('join_lobby_global_sfw_lounge');
		});
		if (!tg.findButton('join_lobby_global_sfw_lounge')) {
			await tg.press('hub_view_sfw');
			await waitFor(async () => {
				await settle();
				return tg.findButton('join_lobby_global_sfw_lounge');
			});
		}
		await new Promise((r) => setTimeout(r, 850));
		await tg.press('join_lobby_global_sfw_lounge');
		await waitFor(async () => {
			await settle();
			return tg.calls('sendMessage').some((c) => /Lounge|Welcome to/.test(c.body.text || '') && c.body.text.includes('Members'));
		});
		erin.say('hello telegram visitor');
		await waitFor(async () => {
			await settle();
			return h.telegram.calls.some((c) => /hello telegram visitor/.test(c.body.text || ''));
		}, 10000);
		erin.ws.close();
	});
});

describe('media while visiting', () => {
	it('stickers, voice messages and documents go from Telegram to the host, and back to Telegram as real files', async () => {
		const { startVisit, forward, getVisit } = await import('../src/platform/federation/home.js');
		const people = [];
		for (const [id, nickname] of [[2220011, 'Sender'], [2220012, 'Receiver']]) {
			const tg = await h.telegramUser(id, { nickname });
			await h.db.prepare("UPDATE users SET account_status = 'registered' WHERE id = ?").bind(tg.id).run();
			expect((await startVisit(h.env, tg.id, host.url)).ok).toBe(true);
			await new Promise((r) => setTimeout(r, 900)); // the host ignores state changes in quick succession
			await forward(h.env, await getVisit(h.env, tg.id), { type: 'action', data: 'join_lobby_global_sfw_lounge' });
			await waitFor(async () => {
				await settle();
				return tg.calls('sendMessage').some((c) => /Welcome to/.test(c.body.text || ''));
			});
			people.push(tg);
		}
		const [sender, receiver] = people;
		const erin = await hostUser();
		erin.action('join_lobby_global_sfw_lounge');
		await waitFor(() => erin.events.some((e) => e.type === 'state' && e.state === 'in_group'));
		const erinGot = (kind) => erin.events.find((e) => e.type === 'message' && e.message.media?.kind === kind)?.message.media;

		await sender.send({ sticker: { file_id: 'sticker_tgs_1', emoji: '😺' } });
		await waitFor(() => erinGot('sticker'));
		expect(erinGot('sticker')).toMatchObject({ format: 'tgs', emoji: '😺', url: expect.stringMatching(/^\/api\/media\/files\/[0-9a-f-]{36}\.tgs$/) });
		const file = await fetch(`${host.url}${erinGot('sticker').url}`);
		expect([file.status, file.headers.get('content-type'), (await file.arrayBuffer()).byteLength]).toEqual([200, 'application/x-tgsticker', 4]);

		await sender.send({ voice: { file_id: 'voice_1' } });
		await sender.send({ document: { file_id: 'doc_1', file_name: 'notes.txt' }, caption: 'my notes' });
		const got = (method) => receiver.calls(method).at(-1)?.body;
		await waitFor(async () => {
			await settle();
			return got('sendSticker') && got('sendVoice') && got('sendDocument');
		}, 10000, () => JSON.stringify(receiver.calls().slice(-6)));
		expect(got('sendSticker').sticker).toEqual({ name: expect.stringMatching(/\.tgs$/), size: 4 });
		expect(got('sendVoice').voice).toMatchObject({ size: 4 });
		expect(got('sendDocument').document).toEqual({ name: 'notes.txt', size: 4 });
		expect(got('sendDocument').caption).toMatch(/my notes/);
		erin.ws.close();
	}, 40000);

	it('takes files only from servers it knows, signed, in known types', async () => {
		const { signRequest } = await import('../src/platform/federation/keys.js');
		const bytes = new Uint8Array([1, 2, 3]);
		const post = async (ext, { body = bytes, headers } = {}) => {
			const url = `${host.url}/api/federation/v1/media/${ext}`;
			return (await fetch(url, { method: 'POST', headers: headers || (await signRequest(h.env, 'POST', url, bytes)), body })).status;
		};
		expect(await post('jpg')).toBe(200);
		expect(await post('html')).toBe(415);
		expect(await post('jpg', { body: new Uint8Array([9, 9]) })).toBe(401); // not what was signed
		expect(await post('jpg', { headers: { 'X-PT-Server': 'stranger.test' } })).toBe(403);
	});
});

describe('peer approval', () => {
	it('refuses unknown servers until the host admin approves them', async () => {
		const strict = await startHost({ FEDERATION_MODE: 'private' });
		try {
			const { startVisit } = await import('../src/platform/federation/home.js');
			const u = await h.webUser();
			const first = await startVisit(h.env, u.id, strict.url);
			expect(first).toMatchObject({ ok: false, error: 'pending_approval' });
			await settle();
			expect(u.botMessages().some((m) => /has to approve this server/.test(m.text))).toBe(true);

			// Forged requests (wrong signature) are rejected outright.
			const res = await fetch(`${strict.url}/api/federation/v1/visit`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'X-PT-Server': 'home.test', 'X-PT-Key': 'AAAA', 'X-PT-Time': String(Date.now()), 'X-PT-Signature': 'AAAA' },
				body: '{}',
			});
			expect(res.status).toBe(401);
		} finally {
			strict.proc.kill();
			rmSync(strict.dir, { recursive: true, force: true });
		}
	});
});
