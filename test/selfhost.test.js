// A new server should just work: "Log in with Telegram" through the bot (no
// BotFather /setdomain), linking the admin's Telegram to their web account from
// the setup wizard, start links that aren't rooms, and federation surviving a
// server's new key when its https address confirms it.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

async function call(path, body, session) {
	const worker = (await import('../src/index.js')).default;
	const res = await worker.fetch(
		new Request(`https://puretalk.test${path}`, {
			method: body === undefined ? 'GET' : 'POST',
			headers: { 'Content-Type': 'application/json', ...(session ? { Authorization: `Bearer ${session}` } : {}) },
			body: body === undefined ? undefined : JSON.stringify(body),
		}),
		h.env,
		h.ctx,
	);
	await h.settle();
	return { status: res.status, data: await res.json().catch(() => null) };
}
const codeOf = (url) => decodeURIComponent(url.split('start=')[1]).replace('tglogin_', '');

describe('Log in with Telegram through the bot', () => {
	it('the web gets a code, the person taps Start in the bot, the web gets a session for that account', async () => {
		const ana = await h.telegramUser(9101, { nickname: 'Ana' });
		const start = await call('/api/auth/telegram/start', {});
		expect(start.data.url).toMatch(/^https:\/\/t\.me\/PureTalkTestBot\?start=tglogin_/);
		expect((await call('/api/auth/telegram/poll', { code: start.data.code })).data.status).toBe('pending');
		await ana.text(`/start tglogin_${codeOf(start.data.url)}`);
		expect(ana.calls('sendMessage').some((c) => /logged in on the web/.test(c.body.text || ''))).toBe(true);
		const done = await call('/api/auth/telegram/poll', { code: start.data.code });
		expect(done.data).toMatchObject({ status: 'approved', user_id: ana.id });
		expect((await call('/api/auth/me', undefined, done.data.session_id)).data.user.id).toBe(ana.id);
		expect((await call('/api/auth/telegram/poll', { code: start.data.code })).data.status).toBe('expired'); // only once
	});
});

describe('linking Telegram to the web account (setup wizard)', () => {
	it('the fresh profile /start makes is folded into the web account: one account, admin on both', async () => {
		const web = await h.webUser({ age: 30, profile: { nickname: 'Admin' } });
		await h.db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').bind(web.id).run();
		const start = await call('/api/auth/telegram/start', { link: true }, web.session);
		// A brand-new Telegram user presses Start on the link.
		const { processUpdate } = await import('../src/handlers/update.js');
		await processUpdate({ update_id: 1, message: { message_id: 1, date: Math.floor(Date.now() / 1000), chat: { id: 9201, type: 'private' }, from: { id: 9201, language_code: 'en' }, text: `/start tglogin_${start.data.code}` } }, h.env, h.ctx);
		await h.settle();
		expect((await call('/api/auth/telegram/poll', { code: start.data.code })).data.status).toBe('linked');
		const { getUser } = await import('../src/core/user.js');
		const viaTelegram = await getUser(h.env, '9201');
		expect(viaTelegram.id).toBe(web.id);
		expect(viaTelegram.isAdmin).toBe(true);
		expect((await h.db.prepare('SELECT COUNT(*) n FROM users').first()).n).toBeLessThan(5); // no extra profile left over
		const texts = h.telegram.to('9201', 'sendMessage').map((c) => c.body.text || '');
		expect(texts.some((t) => /Linked!/.test(t))).toBe(true);
	});

	it("won't merge a Telegram account that already has its own profile", async () => {
		const web = await h.webUser({ age: 30 });
		const ana = await h.telegramUser(9301, { nickname: 'Ana' });
		await h.db.prepare('UPDATE users SET created_at = ? WHERE id = ?').bind(Date.now() - 86400000, ana.id).run();
		const start = await call('/api/auth/telegram/start', { link: true }, web.session);
		await ana.text(`/start tglogin_${start.data.code}`);
		const poll = await call('/api/auth/telegram/poll', { code: start.data.code });
		expect(poll.data).toMatchObject({ status: 'refused' });
		const { getUser } = await import('../src/core/user.js');
		expect((await getUser(h.env, '9301')).id).toBe(ana.id);
	});
});

describe('start links', () => {
	it('a start word that is not a room opens the menu instead of "room no longer exists"', async () => {
		const ana = await h.telegramUser(9401, { nickname: 'Ana' });
		await ana.text('/start hello');
		expect(ana.lastText()).not.toMatch(/no longer exists/);
		await ana.text('/start party_123_gone');
		expect(ana.lastText()).toMatch(/no longer exists|not found/i);
	});
});

describe('federation', () => {
	it("a known server's new key is accepted when its https address serves it; never over http", async () => {
		const { acceptRotatedKey } = await import('../src/platform/federation/peers.js');
		await h.db
			.prepare("INSERT INTO fed_peers (name, public_key, status, created_at, last_seen, url, source, verified) VALUES ('other.test', 'OLD', 'approved', 0, 0, 'https://other.test', 'inbound', 1)")
			.run();
		const before = globalThis.fetch;
		globalThis.fetch = async (input, init) => {
			const url = typeof input === 'string' ? input : input.url;
			if (url === 'https://other.test/api/federation/v1/server') return Response.json({ name: 'other.test', key: 'NEW', url: 'https://other.test', mode: 'open', network: 'puretalk', protocol: 2, min_protocol: 2, capabilities: [] });
			return before(input, init);
		};
		try {
			expect(await acceptRotatedKey(h.env, { name: 'other.test', url: 'https://other.test' }, 'SOMETHING_ELSE')).toBe(false);
			expect(await acceptRotatedKey(h.env, { name: 'other.test', url: 'http://other.test' }, 'NEW')).toBe(false);
			expect(await acceptRotatedKey(h.env, { name: 'other.test', url: 'https://other.test' }, 'NEW')).toBe(true);
			expect((await h.db.prepare("SELECT public_key FROM fed_peers WHERE name = 'other.test'").first()).public_key).toBe('NEW');
		} finally {
			globalThis.fetch = before;
		}
	});
});

describe('the Telegram webhook at /api/telegram', () => {
	it('takes updates with the secret, refuses them without it, and is closed with no secret set', async () => {
		const worker = (await import('../src/index.js')).default;
		const post = (headers = {}) =>
			worker.fetch(new Request('https://puretalk.test/api/telegram', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{"update_id":1}' }), h.env, h.ctx);
		expect((await post()).status).toBe(404); // no WEBHOOK_SECRET: not open at all
		h.env.WEBHOOK_SECRET = 's3cret';
		expect((await post({ 'X-Telegram-Bot-Api-Secret-Token': 'wrong' })).status).toBe(403);
		expect((await post({ 'X-Telegram-Bot-Api-Secret-Token': 's3cret' })).status).toBe(200);
		delete h.env.WEBHOOK_SECRET;
	});
});

describe('the server directory for people', () => {
	it('answers through the Worker entry (not swallowed by the server-to-server federation routes)', async () => {
		const web = await h.webUser({ age: 30 });
		const res = await call('/api/network/servers', undefined, web.session);
		expect(res.status).toBe(200);
		expect(res.data).toHaveProperty('servers');
		expect(res.data).toHaveProperty('canVisit');
	});
});
