// Staff tools from one catalog (src/admin/catalog.js): Telegram help, /mod and
// /admin for every staff account, the web admin's Tools (captured output),
// consistent ids, and the audit log for changes from either place.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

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
	return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b || {}) };
}
async function staff() {
	const admin = await h.telegramUser(1, { nickname: 'TheAdmin' }); // ADMIN_ID
	await admin.text('/start');
	const mod = await h.telegramUser(9990001, { nickname: 'Moddy' });
	await h.db.prepare('UPDATE users SET is_mod = 1 WHERE id = ?').bind(mod.id).run();
	return { admin, mod, adminApi: client(await sessionFor(admin.id)), modApi: client(await sessionFor(mod.id)) };
}
const texts = (u) => u.calls('sendMessage').map((c) => c.body.text || '');

describe('one catalog for every staff tool', () => {
	it('builds the Telegram help from the catalog, split to fit, per role', async () => {
		const { admin, mod } = await staff();
		await admin.text('/admin');
		const help = texts(admin).filter((t) => /Admin tools|<b>Maintenance<\/b>|<b>Users<\/b>/.test(t));
		expect(help.length).toBeGreaterThan(1);
		expect(help.every((t) => t.length <= 4096)).toBe(true);
		expect(help.join('\n')).toMatch(/\/admin broadcast/);
		expect(help.join('\n')).not.toMatch(/migrateuuids/); // legacy one-offs aren't listed

		await mod.text('/mod');
		const modHelp = texts(mod).filter((t) => /Moderator tools/.test(t)).join('\n');
		expect(modHelp).toMatch(/\/mod locate/);
		expect(modHelp).not.toMatch(/broadcast|grant/);
	});

	it('lets moderators use moderator-level tools that live in the admin code, but not admin ones', async () => {
		const { mod } = await staff();
		const target = await h.webUser({ profile: { nickname: 'Target' } });
		await mod.text(`/mod locate ${target.id}`);
		expect(texts(mod).at(-1)).toMatch(/Location/);
		await mod.text(`/admin grant ${target.id} 50`);
		expect((await h.db.prepare('SELECT coins FROM users WHERE id = ?').bind(target.id).first()).coins).not.toBe(50);
	});

	it('opens /admin to every admin account, not only ADMIN_ID', async () => {
		const other = await h.telegramUser(9990002, { nickname: 'SecondAdmin' });
		await h.db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').bind(other.id).run();
		await other.text('/admin stats');
		expect(texts(other).join('\n')).not.toMatch(/Staff Hotline|admin_alert|cooldown/i);
		expect(texts(other).length).toBeGreaterThan(1);
	});
});

describe('web admin Tools', () => {
	it('lists the catalog per role and runs commands with their Telegram output', async () => {
		const { adminApi, modApi } = await staff();
		const target = await h.webUser({ profile: { nickname: 'Target' } });
		const alias = (await h.db.prepare('SELECT bot_id FROM users WHERE id = ?').bind(target.id).first()).bot_id;

		const adminCat = await adminApi.get('/catalog');
		const modCat = await modApi.get('/catalog');
		expect(adminCat.body.commands.map((c) => c.cmd)).toEqual(expect.arrayContaining(['broadcast', 'economy', 'locate', 'reports']));
		expect(modCat.body.commands.map((c) => c.cmd)).not.toContain('broadcast');
		expect(modCat.body.commands.map((c) => c.cmd)).toContain('reports');

		// Users can be given by nickname; output shows alias · uuid.
		const run = await adminApi.post('/run', { cmd: 'user', values: { user: 'Target' } });
		expect(run.status).toBe(200);
		expect(run.body.command).toBe(`/admin user ${target.id}`);
		expect(run.body.messages[0].text).toMatch(new RegExp(`<code>${alias}</code> · <code>${target.id}</code>`));

		expect((await modApi.post('/run', { cmd: 'economy' })).status).toBe(403);
		expect((await modApi.post('/run', { cmd: 'locate', values: { user: target.id } })).body.messages[0].text).toMatch(/Location/);
		expect((await adminApi.post('/run', { cmd: 'nope' })).status).toBe(404);
		expect((await adminApi.post('/run', { cmd: 'grant', values: { user: target.id } })).status).toBe(400); // amount missing

		const stats = await adminApi.post('/run', { cmd: 'stats' });
		expect(stats.body.messages.length).toBeGreaterThan(0);
	});

	it('presses pagination buttons from an earlier run', async () => {
		const { adminApi } = await staff();
		for (let i = 0; i < 10; i++) await h.webUser({ profile: { nickname: `U${i}` } });
		const page1 = await adminApi.post('/run', { cmd: 'users' });
		const next = page1.body.messages.flatMap((m) => (m.buttons || []).flat()).find((b) => /admin_users_page_2/.test(b.callback_data || ''));
		expect(next).toBeTruthy();
		const page2 = await adminApi.post('/run', { callback: next.callback_data });
		expect(page2.status).toBe(200);
		expect(page2.body.messages.length).toBeGreaterThan(0);
		expect((await adminApi.post('/run', { callback: 'shout_mod_ok_x' })).status).toBe(400);
	});

	it('writes changes to the audit log, from Telegram and the web; lookups are not logged', async () => {
		const { admin, adminApi } = await staff();
		const target = await h.webUser({ profile: { nickname: 'Target' } });
		await adminApi.post('/run', { cmd: 'grant', values: { user: target.id, amount: 40 } });
		await admin.text(`/admin resetname ${target.id}`);
		await adminApi.post('/run', { cmd: 'user', values: { user: target.id } });
		const { results } = await h.db.prepare("SELECT action, target_id, details FROM admin_audit WHERE action LIKE 'cmd:%' ORDER BY id").all();
		expect(results.map((r) => [r.action, r.target_id, JSON.parse(r.details).via])).toEqual([
			['cmd:grant', target.id, 'web'],
			['cmd:resetname', target.id, 'telegram'],
		]);
	});

	it('summons someone from the web into a 1-on-1 with the staff member', async () => {
		const { mod, modApi } = await staff();
		const target = await h.webUser({ profile: { nickname: 'Target' } });
		const res = await modApi.post(`/users/${target.id}/summon`);
		expect(res.status).toBe(200);
		const s = await h.db.prepare('SELECT state, partner_id FROM users WHERE id = ?').bind(target.id).first();
		expect(s).toEqual({ state: 'in_1v1', partner_id: mod.id });
		expect((await modApi.post('/run', { cmd: 'summon', values: { user: target.id } })).body.error).toBe('use_the_user_panel');
	});
});
