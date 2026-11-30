// The web admin/moderator API: permissions, search, actions, audit trail.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

/** A web session for an account (staff log into the web app like anyone else). */
async function sessionFor(userId) {
	const token = `s_${crypto.randomUUID()}`;
	await h.db.prepare('INSERT INTO user_sessions (session_id, user_id, expires_at) VALUES (?, ?, ?)').bind(token, userId, Date.now() + 3600000).run();
	return token;
}

function client(token) {
	const call = async (method, path, body) => {
		const worker = (await import('../src/index.js')).default;
		const res = await worker.fetch(
			new Request(`https://puretalk.test/api/admin${path}`, {
				method,
				headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
				body: body ? JSON.stringify(body) : undefined,
			}),
			h.env,
			h.ctx,
		);
		await h.settle();
		return { status: res.status, body: await res.json() };
	};
	return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b || {}), del: (p) => call('DELETE', p) };
}

async function staff() {
	const admin = await h.telegramUser(1, { nickname: 'TheAdmin' }); // ADMIN_ID = 1 in the harness
	await admin.text('/start');
	const mod = await h.webUser({ profile: { nickname: 'Moddy' } });
	await h.db.prepare('UPDATE users SET is_mod = 1 WHERE id = ?').bind(mod.id).run();
	return { admin, mod, adminApi: client(await sessionFor(admin.id)), modApi: client(await sessionFor(mod.id)) };
}

const where = (id) => h.db.prepare('SELECT state, group_id, partner_id, account_status, is_mod, coins FROM users WHERE id = ?').bind(id).first();

describe('admin API', () => {
	it('is only for staff, and some actions only for admins', async () => {
		const { modApi, adminApi } = await staff();
		const nobody = await h.webUser();
		expect((await client(nobody.session).get('/overview')).status).toBe(403);
		expect((await client('nope').get('/overview')).status).toBe(401);

		expect((await modApi.get('/me')).body.role).toBe('mod');
		expect((await adminApi.get('/me')).body.role).toBe('admin');
		const ov = (await modApi.get('/overview')).body;
		expect(ov.users).toBeGreaterThanOrEqual(3);

		expect((await modApi.post(`/users/${nobody.id}/coins`, { amount: 50 })).body.error).toBe('admin_only');
		expect((await modApi.post(`/users/${nobody.id}/set_role`, { role: 'mod' })).body.error).toBe('admin_only');
		expect((await adminApi.post(`/users/${nobody.id}/coins`, { amount: 50 })).status).toBe(200);
		expect((await where(nobody.id)).coins).toBeGreaterThanOrEqual(50);
	});

	it('finds users by name, alias, Telegram id and filter', async () => {
		const { modApi } = await staff();
		const tg = await h.telegramUser(9200001, { nickname: 'Searchable' });
		const alias = (await h.db.prepare('SELECT bot_id FROM users WHERE id = ?').bind(tg.id).first()).bot_id;
		for (const q of ['searchab', alias, '9200001', tg.id]) {
			const r = await modApi.get(`/users?q=${encodeURIComponent(q)}`);
			expect(r.body.users.map((u) => u.id), q).toContain(tg.id);
		}
		const detail = (await modApi.get(`/users/${tg.id}`)).body;
		expect(detail).toMatchObject({ id: tg.id, name: 'Searchable', telegramId: '9200001', banned: false });
		expect((await modApi.get('/users?filter=staff')).body.users.length).toBe(2);
	});

	it('jails, releases, kicks and bans, on any platform, and logs who did it', async () => {
		const { modApi, mod } = await staff();
		const a = await h.telegramUser(9200010);
		const b = await h.webUser();
		await a.click('search_global');
		const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
		await dispatchCallback(h.env, b.id, 'search_global');
		await h.settle();
		expect((await where(a.id)).state).toBe('in_1v1');

		// Kick b out of the chat: a is told and freed.
		expect((await modApi.post(`/users/${b.id}/kick`)).status).toBe(200);
		expect((await where(a.id)).state).toBe('idle');

		expect((await modApi.post(`/users/${b.id}/jail`, { minutes: 30, reason: 'spam' })).body.jail).toBe('sfw_jail');
		expect((await where(b.id)).group_id).toBe('sfw_jail');
		expect((await modApi.get('/users?filter=jailed')).body.users.map((u) => u.id)).toContain(b.id);
		expect((await modApi.post(`/users/${b.id}/release`)).status).toBe(200);
		expect((await where(b.id)).group_id).toBe(null);

		// A ban ends the web session too.
		expect((await modApi.post(`/users/${b.id}/ban`, { reason: 'abuse' })).status).toBe(200);
		expect(b.events.some((e) => e.type === 'session_terminated')).toBe(true);
		expect(await h.db.prepare('SELECT 1 FROM user_sessions WHERE user_id = ?').bind(b.id).first()).toBeFalsy();
		expect((await modApi.post(`/users/${b.id}/unban`)).status).toBe(200);

		const log = (await modApi.get('/audit')).body.entries;
		expect(log.map((e) => e.action)).toEqual(['unban', 'ban', 'release', 'jail', 'kick']);
		expect(log.every((e) => e.actorId === mod.id && e.targetId === b.id)).toBe(true);
		expect((await modApi.get(`/users/${b.id}`)).body.history.length).toBe(5);
	});

	it('protects staff from moderators', async () => {
		const { modApi, admin } = await staff();
		const otherMod = await h.webUser();
		await h.db.prepare('UPDATE users SET is_mod = 1 WHERE id = ?').bind(otherMod.id).run();
		expect((await modApi.post(`/users/${otherMod.id}/ban`)).body.error).toBe('cannot_act_on_staff');
		expect((await modApi.post(`/users/${admin.id}/jail`)).body.error).toBe('cannot_act_on_staff');
	});

	it('verifies accounts, messages users, clears reports, grants roles and premium', async () => {
		const { adminApi } = await staff();
		const u = await h.webUser({ registered: false });
		await h.db.prepare("UPDATE users SET account_status = 'unverified', reports_count = 2 WHERE id = ?").bind(u.id).run();
		await h.db.prepare("INSERT INTO user_reports (target_id, reporter_id, reason, created_at) VALUES (?, 'x', 'spam', ?)").bind(u.id, Date.now()).run();
		expect((await adminApi.get('/reports')).body.reports.map((r) => r.id)).toContain(u.id);

		await adminApi.post(`/users/${u.id}/verify`);
		expect((await where(u.id)).account_status).toBe('registered');
		await adminApi.post(`/users/${u.id}/message`, { text: 'Please be nice <3' });
		expect(u.botMessages().some((m) => /Please be nice/.test(m.text))).toBe(true);
		await adminApi.post(`/users/${u.id}/clear_reports`);
		expect((await adminApi.get('/reports')).body.reports.map((r) => r.id)).not.toContain(u.id);
		await adminApi.post(`/users/${u.id}/set_role`, { role: 'mod' });
		expect((await where(u.id)).is_mod).toBe(1);
		const p = await adminApi.post(`/users/${u.id}/premium`, { days: 7 });
		expect(p.body.premiumUntil).toBeGreaterThan(Date.now());
	});

	it('lists rooms, resets their games, and manages bots and federation peers', async () => {
		const { adminApi, admin } = await staff();
		const host = await h.webUser();
		const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
		await h.db.prepare('UPDATE users SET coins = 100 WHERE id = ?').bind(host.id).run();
		await dispatchCallback(h.env, host.id, 'join_lobby_global_sfw_lounge');
		await dispatchCallback(h.env, host.id, 'ww_init_sfw_global_sfw_lounge');
		await h.settle();
		const rooms = (await adminApi.get('/rooms')).body.rooms;
		const lounge = rooms.find((r) => r.id === 'global_sfw_lounge');
		expect(lounge.members).toBe(1);
		expect(lounge.games.map((g) => g.kind)).toEqual(['werewolf']);
		expect((await adminApi.get('/rooms/global_sfw_lounge')).body.members.map((m) => m.id)).toEqual([host.id]);
		expect((await adminApi.post('/rooms/global_sfw_lounge/reset', { game: 'werewolf' })).status).toBe(200);
		expect(await h.db.prepare("SELECT 1 FROM werewolf_games WHERE group_id = 'global_sfw_lounge'").first()).toBeFalsy();

		const { createBot } = await import('../src/platform/bots/index.js');
		const bot = await createBot(h.env, { name: 'Spammy', ownerId: host.id });
		expect((await adminApi.get('/bots')).body.bots.map((b) => b.name)).toContain('Spammy');
		expect((await adminApi.del(`/bots/${bot.userId}`)).status).toBe(200);

		await h.db.prepare("INSERT INTO fed_peers (name, public_key, status, created_at) VALUES ('other.example', 'k', 'pending', ?)").bind(Date.now()).run();
		expect((await adminApi.get('/peers')).body.peers[0]).toMatchObject({ name: 'other.example', status: 'pending' });
		await adminApi.post('/peers/other.example', { status: 'approved' });
		expect((await h.db.prepare("SELECT status FROM fed_peers WHERE name = 'other.example'").first()).status).toBe('approved');
		expect(admin.id).toBeTruthy();
	});
});
