// First-run setup: the first account becomes admin, the admin picks rooms,
// SFW-only or not, and can connect a Telegram bot from the web.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h;
afterEach(async () => {
	await h.close();
});

const worker = async () => (await import('../src/index.js')).default;
async function call(path, { method = 'GET', body, session, ip = '10.9.0.1' } = {}) {
	const res = await (await worker()).fetch(
		new Request(`https://puretalk.test${path}`, {
			method,
			headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip, ...(session ? { Authorization: `Bearer ${session}` } : {}) },
			body: body === undefined ? undefined : JSON.stringify(body),
		}),
		h.env,
		h.ctx,
	);
	await h.settle();
	return { status: res.status, data: await res.json().catch(() => null) };
}
const register = (email, ip) => call('/api/auth/register', { method: 'POST', body: { email, password: 'correct-horse-9', username: email.split('@')[0] }, ip });
const isAdmin = async (id) => (await h.db.prepare('SELECT is_admin FROM users WHERE id = ?').bind(id).first()).is_admin === 1;

describe('a brand-new instance', () => {
	beforeEach(async () => {
		h = await createHarness({ BOT_TOKEN: '', ADMIN_ID: '', EMAIL_VERIFICATION: 'off', PUBLIC_BASE_URL: 'https://chat.example.test' });
	});

	it('makes the first registered account its admin, and nobody after that', async () => {
		const guest = await call('/api/auth/guest', { method: 'POST', body: { age: 30 }, ip: '10.9.0.2' });
		const first = await register('owner@example.test', '10.9.0.3');
		const second = await register('second@example.test', '10.9.0.4');
		expect(await isAdmin(guest.data.user_id)).toBe(false);
		expect(await isAdmin(first.data.user_id)).toBe(true);
		expect(await isAdmin(second.data.user_id)).toBe(false);

		const me = await call('/api/admin/me', { session: first.data.session_id });
		expect(me.data).toMatchObject({ role: 'admin', setup_done: false });
		// The app asks /admin/me only for staff, so it has to know.
		expect((await call('/api/auth/me', { session: first.data.session_id })).data.user.role).toBe('admin');
		expect((await call('/api/auth/me', { session: second.data.session_id })).data.user.role).toBe(null);
		expect((await call('/api/admin/setup', { session: second.data.session_id })).status).toBe(403);
	});

	it('lets the admin pick rooms, add their own and turn NSFW off', async () => {
		const owner = await register('owner@example.test', '10.9.0.3');
		const s = owner.data.session_id;
		const setup = await call('/api/admin/setup', { session: s });
		expect(setup.data.catalog.find((r) => r.id === 'global_sfw_lounge')).toMatchObject({ group: 'general', type: 'sfw' });
		expect(setup.data.telegram.source).toBe(null);

		const saved = await call('/api/admin/setup', {
			method: 'POST',
			session: s,
			body: { nsfw: false, rooms: ['global_sfw_lounge', 'lobby_game_sfw', 'global_nsfw_den'], custom: [{ name: 'Book Club', type: 'sfw' }, { name: 'Spicy', type: 'nsfw' }], setupDone: true },
		});
		expect(saved.data.settings).toMatchObject({ nsfw: false, setupDone: true });
		expect(saved.data.settings.custom).toEqual([expect.objectContaining({ name: 'Book Club', type: 'sfw' }), expect.objectContaining({ name: 'Spicy', type: 'sfw' })]);

		const { PERMANENT_LOBBIES } = await import('../src/config/lobbies.js');
		const ids = PERMANENT_LOBBIES.map((l) => l.id);
		expect(ids).toContain('global_sfw_lounge');
		expect(ids).toContain('lobby_game_sfw');
		expect(ids).not.toContain('global_nsfw_den'); // NSFW is off
		expect(ids).not.toContain('lobby_music_sfw'); // not picked
		expect(ids).toContain('sfw_jail'); // always there
		const club = PERMANENT_LOBBIES.find((l) => l.name_key === 'Book Club');
		expect(club.id).toMatch(/^custom_book_club_[a-z0-9]{4}_sfw$/);

		expect((await call('/api/config')).data.nsfw).toBe(false);
		// Nobody can switch NSFW on any more, not even adults asking for it.
		const adult = await h.webUser({ age: 30, nsfw: true });
		const { getUser } = await import('../src/core/user.js');
		expect((await getUser(h.env, adult.id)).profile.nsfwEnabled).toBe(false);

		// People can join the custom room like any lobby.
		await adult.frame({ type: 'action', data: `join_lobby_${club.id}` });
		expect((await h.db.prepare('SELECT group_id FROM users WHERE id = ?').bind(adult.id).first()).group_id).toBe(club.id);
		expect(JSON.stringify(adult.events)).toContain('Book Club');
	});

	it('connects a Telegram bot from the web: webhook with a secret, commands, description', async () => {
		const owner = await register('owner@example.test', '10.9.0.3');
		const s = owner.data.session_id;
		expect((await call('/api/admin/setup/telegram', { method: 'POST', session: s, body: { token: 'nope' } })).status).toBe(400);

		const token = '7000000001:AAEexampleexampleexampleexample12345';
		const res = await call('/api/admin/setup/telegram', { method: 'POST', session: s, body: { token } });
		expect(res.status).toBe(200);
		expect(res.data.telegram).toMatchObject({ source: 'web', username: 'PureTalkTestBot', mode: 'webhook' });
		expect(JSON.stringify(res.data)).not.toContain(token); // never sent back to the browser

		const hook = h.telegram.calls.find((c) => c.method === 'setWebhook');
		expect(hook.body.url).toBe('https://chat.example.test/api/telegram');
		expect(hook.body.secret_token).toMatch(/^[0-9a-f]{64}$/);
		expect(h.telegram.calls.map((c) => c.method)).toEqual(expect.arrayContaining(['getMe', 'setMyCommands', 'setMyDescription']));
		expect(h.env.BOT_TOKEN).toBe(token);
		expect(h.env.WEBHOOK_SECRET).toBe(hook.body.secret_token);

		// Updates with the wrong secret are refused, the right one gets through.
		const update = (secret) =>
			worker().then((w) =>
				w.fetch(new Request('https://chat.example.test/', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': secret }, body: '{}' }), h.env, h.ctx),
			);
		expect((await update('wrong')).status).toBe(403);
		expect((await update(hook.body.secret_token)).status).toBe(200);

		const off = await call('/api/admin/setup/telegram', { method: 'DELETE', session: s });
		expect(off.data.telegram.source).toBe(null);
		expect(h.env.BOT_TOKEN).toBeUndefined();
	});

	it('makes the first person to start the Telegram bot admin when nobody signed up on the web', async () => {
		await h.close();
		h = await createHarness({ ADMIN_ID: '' }); // a bot from the environment, no admin yet
		const tg = await h.telegramUser(5551234);
		await h.db.prepare('DELETE FROM users').run(); // as if they had never used it
		await tg.text('/start');
		const adminOf = (tgId) => h.db.prepare('SELECT u.is_admin FROM users u JOIN identities i ON i.id = u.id WHERE i.telegram_id = ?').bind(String(tgId)).first();
		expect((await adminOf(5551234))?.is_admin).toBe(1);

		const later = await h.telegramUser(5559999);
		await h.db.prepare('DELETE FROM users WHERE id = ?').bind(later.id).run();
		await later.text('/start');
		expect((await adminOf(5559999))?.is_admin).toBe(0);
	});
});

describe('an existing instance', () => {
	beforeEach(async () => {
		h = await createHarness();
	});
	it('keeps every room and NSFW (production has no settings yet)', async () => {
		const { PERMANENT_LOBBIES, BUILTIN_LOBBIES } = await import('../src/config/lobbies.js');
		expect(PERMANENT_LOBBIES.map((l) => l.id)).toEqual(BUILTIN_LOBBIES.map((l) => l.id));
		const { nsfwAllowed } = await import('../src/config/instance.js');
		expect(nsfwAllowed()).toBe(true);
	});
	it('shows the bot from the environment as fixed', async () => {
		const { handleSetupApi } = await import('../src/handlers/api/setup.js');
		const res = await handleSetupApi(null, h.env, { role: 'admin', sub: 'telegram', method: 'POST', body: { token: '7000000001:AAEexampleexampleexampleexample12345' } });
		expect(res.status).toBe(409);
	});
});
