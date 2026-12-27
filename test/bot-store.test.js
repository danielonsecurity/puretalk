// Bots from the store, set up in the admin panel (platform/bots/store.js).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

const SECRET = 's'.repeat(40);
const LOUNGE = 'global_sfw_lounge';
const DEN = 'global_nsfw_den';
const STORE = [
	{ id: 'hangman', name: 'Hangman', icon: '🪢', category: 'games', tagline: 'Play it.', description: '', bot_name: 'HangmanBot', commands: [['!hangman', 'start']], settings: [] },
	{ id: 'gifs', name: 'GIFs', bot_name: 'GifBot', adult: true, settings: [{ key: 'GIPHY_API_KEY', help: 'A key', example: 'x', required: true }, { key: '--size', help: 'Size', example: '8' }] },
	{ id: 'trivia', name: 'Trivia', bot_name: 'TriviaBot', one_room: true, settings: [] },
];
let h, admin;
beforeEach(async () => {
	h = await createHarness({ BOT_RUNNER_TOKEN: SECRET });
	admin = await h.webUser({ age: 30, profile: { nickname: 'Boss' } });
	await h.db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').bind(admin.id).run();
});
afterEach(async () => {
	await h.close();
});

async function call(path, { method = 'GET', body, token } = {}) {
	const worker = (await import('../src/index.js')).default;
	const res = await worker.fetch(
		new Request(`https://puretalk.test${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) }),
		h.env,
		h.ctx,
	);
	await h.settle();
	return { status: res.status, data: await res.json().catch(() => null) };
}
const sync = (body = {}, token = SECRET) => call('/api/bot-runner/sync', { method: 'POST', token, body: { store: STORE, max: 2, status: {}, ...body } });
const session = async (u) => (await h.db.prepare("SELECT session_id FROM user_sessions WHERE user_id = ? AND session_id NOT LIKE 'bot%'").bind(u.id).first()).session_id;
const panel = async (method = 'GET', body, id = '', who = admin) => call(`/api/admin/bot-store${id && `/${id}`}`, { method, body, token: await session(who) });

describe('bots from the store', () => {
	it('go from the panel to the container and back', async () => {
		expect((await panel()).data).toMatchObject({ runner: { set_up: true, online: false }, bots: [] });
		await sync();
		let v = (await panel()).data;
		expect(v.runner).toEqual({ set_up: true, online: true, max: 2 });
		expect(v.store.map((b) => b.id)).toEqual(['hangman', 'gifs', 'trivia']);
		expect(v.rooms.map((r) => r.id)).toEqual(expect.arrayContaining([LOUNGE, DEN]));
		expect(v.rooms.map((r) => r.id)).not.toEqual(expect.arrayContaining(['sfw_jail']));

		v = (await panel('POST', { use: 'gifs', name: 'Giffy', rooms: [LOUNGE, DEN], settings: { GIPHY_API_KEY: 'secret-key', '--size': '9' } })).data;
		const [bot] = v.bots;
		expect(bot).toMatchObject({ use: 'gifs', name: 'Giffy', enabled: true, running: false, settings: { GIPHY_API_KEY: '', '--size': '9' }, saved: ['GIPHY_API_KEY', '--size'] });
		expect(JSON.stringify(v)).not.toContain('secret-key');

		const given = (await sync()).data;
		expect(given.known).toEqual([bot.id]);
		expect(given.bots).toEqual([{ id: bot.id, use: 'gifs', name: 'Giffy', rooms: [LOUNGE, DEN], settings: { GIPHY_API_KEY: 'secret-key', '--size': '9' }, token: expect.stringMatching(/^bot_[0-9a-f]{32}$/) }]);
		expect((await sync()).data.bots[0].token).toBe(given.bots[0].token); // not a new one each time

		// The token is that bot's, and it may enter both rooms.
		const { sessionUserId } = await import('../src/index.js');
		expect(await sessionUserId(h.env, given.bots[0].token)).toBe(bot.bot_id);
		const { botJoin, botRooms } = await import('../src/platform/bots/rooms.js');
		for (const r of [LOUNGE, DEN]) expect(await botJoin(h.env, bot.bot_id, r)).toEqual({ ok: true });

		await h.db.prepare('UPDATE bots SET last_seen = ? WHERE user_id = ?').bind(Date.now(), bot.bot_id).run();
		await sync({ status: { [bot.id]: { state: 'running', error: '' } } });
		expect((await panel()).data.bots[0].running).toBe(true);
		await sync({ status: { [bot.id]: { state: 'stopped', error: 'bad key' } } });
		expect((await panel()).data.bots[0]).toMatchObject({ running: false, error: 'bad key' });

		// Changed: the key stays when left empty, and it leaves the room it was taken from.
		v = (await panel('POST', { name: 'Gina', rooms: [LOUNGE], settings: { GIPHY_API_KEY: '', '--size': '' } }, bot.id)).data;
		expect(v.bots[0]).toMatchObject({ name: 'Gina', rooms: [LOUNGE], saved: ['GIPHY_API_KEY'] });
		expect((await sync()).data.bots[0].settings).toEqual({ GIPHY_API_KEY: 'secret-key' });
		expect(await botRooms(h.env, bot.bot_id)).toEqual([LOUNGE]);
		expect((await h.db.prepare('SELECT nickname FROM users WHERE id = ?').bind(bot.bot_id).first()).nickname).toBe('Gina');

		// Off: gone from its room, not run, but known. Removed: account and all.
		await panel('POST', { enabled: false }, bot.id);
		expect(await botRooms(h.env, bot.bot_id)).toEqual([]);
		expect((await sync()).data).toEqual({ bots: [], known: [bot.id] });
		await panel('POST', { enabled: true }, bot.id);
		expect((await sync()).data.bots).toHaveLength(1);
		expect((await panel('DELETE', undefined, bot.id)).data.bots).toEqual([]);
		expect((await sync()).data).toEqual({ bots: [], known: [] });
		expect(await sessionUserId(h.env, given.bots[0].token)).toBe(null);
	});

	it('refuses wrong forms, and more than the container can run', async () => {
		await sync();
		const error = async (form, id) => (await panel('POST', form, id)).data.error;
		const ok = { use: 'hangman', rooms: [LOUNGE] };
		expect(await error({ ...ok, use: 'nope' })).toBe('store_no_such_bot');
		expect(await error({ ...ok, rooms: [] })).toBe('store_pick_a_room');
		expect(await error({ ...ok, rooms: ['sfw_jail'] })).toBe('store_no_such_room');
		expect(await error({ ...ok, rooms: 'x' })).toBe('store_pick_a_room');
		expect(await error({ ...ok, name: 'PureTalk Support' })).toBe('name_reserved');
		expect(await error({ use: 'trivia', rooms: [LOUNGE, DEN] })).toBe('store_one_room');
		expect(await error({ use: 'gifs', rooms: [LOUNGE] })).toBe('store_setting_missing');
		for (const s of [{ GIPHY_API_KEY: 'a\nb' }, { GIPHY_API_KEY: 'k', '--size': '--evil' }, { GIPHY_API_KEY: 'x'.repeat(2000) }]) expect(await error({ use: 'gifs', rooms: [LOUNGE], settings: s })).toBe('store_bad_setting');
		// A setting the store doesn't list goes nowhere.
		await panel('POST', { ...ok, settings: { LD_PRELOAD: 'x' } });
		expect((await sync()).data.bots[0].settings).toEqual({});
		await panel('POST', { ...ok, name: 'Second' });
		expect(await error({ ...ok, name: 'Third' })).toBe('store_full');
		const first = (await panel()).data.bots[0].id;
		await panel('POST', { enabled: false }, first);
		await panel('POST', { ...ok, name: 'Third' });
		expect(await error({ enabled: true }, first)).toBe('store_full');
	});

	it('is for admins, and the container needs the secret', async () => {
		await sync();
		const mod = await h.webUser({ age: 30 });
		await h.db.prepare('UPDATE users SET is_mod = 1 WHERE id = ?').bind(mod.id).run();
		const user = await h.webUser({ age: 30 });
		for (const who of [mod, user]) for (const m of ['GET', 'POST']) expect((await panel(m, m === 'POST' ? { use: 'hangman', rooms: [LOUNGE] } : undefined, '', who)).status).toBe(403);
		for (const t of ['', 'wrong', await session(admin)]) expect((await sync({}, t)).status).toBe(401);
		h.env.BOT_RUNNER_TOKEN = 'short';
		expect((await sync({}, 'short')).status).toBe(401);
		h.env.BOT_RUNNER_TOKEN = '';
		expect((await sync({}, '')).status).toBe(401);
		expect((await panel()).data.runner.set_up).toBe(false);
	});

	it('takes nonsense from the container without breaking', async () => {
		for (const body of ['{', 'null', '[]', '"x"', JSON.stringify({ store: [null, 1, { id: '../x' }, { id: 'ok-bot', settings: [{ key: 'A B' }, null], commands: [null] }], status: [1], max: 'x' })]) expect((await call('/api/bot-runner/sync', { method: 'POST', token: SECRET, body })).status).toBeLessThan(500);
		expect((await panel()).data.store.map((b) => b.id)).toEqual(['ok-bot']);
		expect((await call('/api/bot-runner/sync', { method: 'POST', token: SECRET, body: 'x'.repeat(400_000) })).status).toBe(413);
	});
});
