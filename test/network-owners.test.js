// What a server's owner gets: their own brand, the network's numbers, the public
// directory, a say in cross-server matching, and shared blocklists.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import { createHarness } from './harness.js';
import { createTinyServer } from '../examples/federation/tiny-server.mjs';

let h, session, closers;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const freePort = () => new Promise((r) => { const s = http.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });

async function call(path, { method = 'GET', body, as = session } = {}) {
	const worker = (await import('../src/index.js')).default;
	const res = await worker.fetch(
		new Request(`https://puretalk.test${path}`, { method, headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.9.1.1', ...(as ? { Authorization: `Bearer ${as}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }),
		h.env,
		h.ctx,
	);
	await h.settle();
	const type = res.headers.get('content-type') || '';
	return { status: res.status, type, data: type.includes('json') ? await res.json() : new Uint8Array(await res.arrayBuffer()) };
}

beforeEach(async () => {
	closers = [];
	const port = await freePort();
	h = await createHarness({ BOT_TOKEN: '', ADMIN_ID: '', EMAIL_VERIFICATION: 'off', FEDERATION_SEEDS: '', PUBLIC_BASE_URL: `http://127.0.0.1:${port}` });
	(await import('../src/platform/federation/protocol.js')).forgetPeerInfo();
	(await import('../src/platform/federation/peers.js')).forgetDirectory();
	const worker = (await import('../src/index.js')).default;
	const front = http.createServer(async (req, res) => {
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const out = await worker.fetch(new Request(h.env.PUBLIC_BASE_URL + req.url, { method: req.method, headers: req.headers, body: req.method === 'GET' ? undefined : Buffer.concat(chunks) }), h.env, h.ctx);
		res.writeHead(out.status, { 'Content-Type': 'application/json' }).end(await out.text());
	});
	await new Promise((r) => front.listen(port, '127.0.0.1', r));
	closers.push(() => (front.closeAllConnections(), new Promise((r) => front.close(r))));
	const owner = await call('/api/auth/register', { method: 'POST', body: { email: 'owner@example.test', password: 'correct-horse-9', username: 'owner' }, as: null });
	session = owner.data.session_id;
});
afterEach(async () => {
	for (const c of closers) await c();
	await h.close();
	(await import('../src/config/locales.js')).setBrandName(null);
});

async function tiny(opts) {
	const port = await freePort();
	const t = createTinyServer({ url: `http://127.0.0.1:${port}`, user: { nickname: 'Echo', age: '30', gender: 'a' }, listed: true, ...opts });
	await t.listen(port, '127.0.0.1');
	closers.push(() => (t.server.closeAllConnections(), new Promise((r) => t.server.close(r))));
	expect((await t.join(h.env.PUBLIC_BASE_URL)).status).toBe(200);
	return Object.assign(t, { name: `127.0.0.1:${port}` });
}
const setup = (body) => call('/api/admin/setup', { method: 'POST', body });

describe('a server of your own', () => {
	it('carries its own name everywhere, on the web, in the bot and in the network', async () => {
		const saved = await setup({ brand: { name: 'Book <b>Nook</b> $&', tagline: 'Readers of Cluj', welcome: 'Hi!\nTell us what you read.', color: '#0F766E', topic: 'Books', languages: ['ro', 'en', '../x'] } });
		expect(saved.data.brand).toMatchObject({ name: 'Book b Nook /b', tagline: 'Readers of Cluj', color: '#0f766e', languages: ['ro', 'en'] });
		await setup({ brand: { name: 'Book Nook' } }); // only the name changes
		const config = (await call('/api/config', { as: null })).data;
		expect(config.brand).toMatchObject({ name: 'Book Nook', tagline: 'Readers of Cluj', welcome: 'Hi!\nTell us what you read.', custom: true, logo: null });

		const { t } = await import('../src/config/locales.js');
		h.env.BOT_USERNAME = 'BookNookBot';
		expect(t('en', 'main_welcome')).toMatch(/Welcome to Book Nook/);
		expect(t('de', 'arcade_title_header')).not.toMatch(/PureTalk/);
		expect(t('en', 'hub_communities_empty')).toMatch(/@BookNookBot.*\/puretalk/); // the command stays
		const info = (await call('/api/federation/v1/server', { as: null })).data;
		expect(info).toMatchObject({ title: 'Book Nook', description: 'Readers of Cluj', topic: 'Books', languages: ['ro', 'en'], listed: true });

		const user = await h.webUser();
		await user.text('/help');
		expect(user.lastBot().text).toMatch(/Part of the PureTalk network/);
	});

	it('takes a real image as its logo, nothing that could run', async () => {
		const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>').toString('base64');
		expect((await call('/api/admin/setup/logo', { method: 'POST', body: { data: svg } })).status).toBe(400);
		expect((await call('/api/admin/setup/logo', { method: 'POST', body: { data: 'A'.repeat(400000) } })).status).toBe(400);
		expect((await call('/api/admin/setup/logo', { method: 'POST', body: { data: PNG }, as: null })).status).toBe(401);
		const { data } = await call('/api/admin/setup/logo', { method: 'POST', body: { data: `data:image/png;base64,${PNG}` } });
		const logo = await call(data.brand.logo, { as: null });
		expect([logo.status, logo.type, logo.data[1]]).toEqual([200, 'image/png', 0x50]);
		await call('/api/admin/setup/logo', { method: 'DELETE' });
		expect((await call('/api/brand/logo', { as: null })).status).toBe(404);
	});

	it('refuses a colour that is not one', async () => {
		expect((await setup({ brand: { color: 'red;}body{' } })).status).toBe(400);
	});
});

describe('the network for owners', () => {
	it('shows who is on it now, and lists open servers that want to be listed', async () => {
		const echo = await tiny();
		const ana = await h.webUser();
		await h.db.prepare("UPDATE users SET last_action_ts = ?, state = 'searching' WHERE id = ?").bind(Date.now(), ana.id).run();
		const { countNetwork } = await import('../src/platform/federation/network.js');
		await countNetwork(h.env, 'match');
		await countNetwork(h.env, 'match');
		const stats = (await call('/api/admin/network')).data;
		expect(stats).toMatchObject({ servers: 1, week: { matches: 2, visitsIn: 0, visitsOut: 0 } });
		expect(stats.searching).toBe(1);
		expect(stats.online).toBe(stats.here.online + 1); // Echo
		expect(stats.days).toHaveLength(7);
		expect(stats.days[6].matches).toBe(2);
		expect((await call('/api/admin/network', { as: ana.session })).status).toBe(403);

		const names = async () => (await call('/api/network/directory', { as: null })).data.servers.map((s) => s.name).sort();
		const me = new URL(h.env.PUBLIC_BASE_URL).host;
		expect(await names()).toEqual([echo.name, me].sort());
		await call(`/api/admin/peers/${encodeURIComponent(echo.name)}`, { method: 'POST', body: { hidden: true } });
		expect(await names()).toEqual([me]);
		await call('/api/admin/federation/options', { method: 'POST', body: { listed: false } });
		expect(await names()).toEqual([]);
		await call('/api/admin/federation/mode', { method: 'POST', body: { mode: 'private' } });
		expect((await call('/api/federation/v1/server', { as: null })).data.listed).toBe(false);
	});

	it('matches across servers only as the owner wants', async () => {
		const echo = await tiny();
		const { offerToPeers } = await import('../src/platform/federation/match.js');
		const ana = await h.webUser();
		const search = (since = Date.now()) => h.db.prepare("UPDATE users SET state = 'searching', looking_since = ? WHERE id = ?").bind(since, ana.id).run();
		await setup({ matching: { network: 'off' } });
		await search();
		expect(await offerToPeers(h.env, ana.id)).toBe(false);
		await setup({ matching: { network: 'now', languages: ['ro'] } }); // Echo speaks English
		expect(await offerToPeers(h.env, ana.id)).toBe(false);
		await setup({ matching: { network: 'wait', languages: ['en'] } });
		await search(Date.now() - 19000);
		const from = Date.now();
		expect(await offerToPeers(h.env, ana.id)).toBe(true);
		expect(Date.now() - from).toBeGreaterThan(700); // the rest of the 20 s
		expect(echo.chat).toBeTruthy();
	});

	it('follows a blocklist, never against its own decisions, and lifts what is no longer on it', async () => {
		const list = [{ name: 'spam.example', reason: 'Bots <b>' }, { name: 'friend.example' }, { name: 'known.example' }];
		const guard = await tiny({ blocklist: () => list });
		const row = async (n) => h.db.prepare('SELECT status, blocked_by, block_reason, source FROM fed_peers WHERE name = ?').bind(n).first();
		await h.db.prepare("INSERT INTO fed_peers (name, public_key, status, created_at, source) VALUES ('friend.example', 'k', 'approved', 0, 'manual'), ('known.example', 'k2', 'approved', 0, 'discovered')").run();

		const view = await call('/api/admin/federation/options', { method: 'POST', body: { followBlocks: [guard.name] } });
		expect(view.data.followBlocks).toEqual([guard.name]);
		expect(await row('spam.example')).toMatchObject({ status: 'blocked', blocked_by: guard.name, block_reason: 'Bots b' });
		expect(await row('known.example')).toMatchObject({ status: 'blocked', blocked_by: guard.name });
		expect((await row('friend.example')).status).toBe('approved');

		// The owner decides otherwise about one: the list leaves it alone from then on.
		await call('/api/admin/peers/known.example', { method: 'POST', body: { status: 'approved' } });
		const { syncBlocklists, sharedBlocks } = await import('../src/platform/federation/network.js');
		await syncBlocklists(h.env);
		expect((await row('known.example')).status).toBe('approved');

		list.splice(0, 1);
		await syncBlocklists(h.env);
		expect(await row('spam.example')).toBe(null);

		// Only our own blocks are shared, and only when we choose to.
		await call('/api/admin/peers/friend.example', { method: 'POST', body: { status: 'blocked', reason: 'Harassment' } });
		expect(await sharedBlocks(h.env)).toEqual([]);
		await call('/api/admin/federation/options', { method: 'POST', body: { shareBlocks: true } });
		expect(await sharedBlocks(h.env)).toEqual([{ name: 'friend.example', reason: 'Harassment' }]);
	});

	it('finds a waiting visitor for any server but their own', async () => {
		const v = await h.webUser();
		await h.db.prepare("UPDATE users SET state = 'searching', gender = 'w' WHERE id = ?").bind(v.id).run();
		await h.db.prepare("INSERT INTO fed_accounts (user_id, peer, remote_user_id, created_at) VALUES (?, 'home.example', 'x', 0)").bind(v.id).run();
		const { findMatch } = await import('../src/core/matching.js');
		const them = { profile: { age: '30', gender: 'm', nsfwEnabled: false }, wallet: {}, blocked: [] };
		expect(await findMatch(h.env, 'fed:third.example:y', them, { remote: 'third.example' })).toBe(v.id);
		expect(await findMatch(h.env, 'fed:home.example:y', them, { remote: 'home.example' })).toBe(null);
	});
});
