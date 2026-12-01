// Jail: one path in, no way out until release, on Telegram and web alike.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

const where = (id) => h.db.prepare('SELECT state, group_id, partner_id FROM users WHERE id = ?').bind(id).first();
const pause = () => new Promise((r) => setTimeout(r, 850)); // router ignores state-changing taps within 800 ms

async function api(user, method, path, body) {
	const worker = (await import('../src/index.js')).default;
	return worker.fetch(
		new Request(`https://puretalk.test${path}`, {
			method,
			headers: { Authorization: `Bearer ${user.session}`, 'Content-Type': 'application/json' },
			body: body ? JSON.stringify(body) : undefined,
		}),
		h.env,
		h.ctx,
	);
}

describe('jail', () => {
	it('keeps a jailed web user in jail whatever they try', async () => {
		const web = await h.webUser();
		const { imprison } = await import('../src/core/jail.js');
		const r = await imprison(h.env, web.id, { durationMs: 0 });
		await h.settle();
		expect(r.ok).toBe(true);
		expect(await where(web.id)).toMatchObject({ state: 'in_group', group_id: 'sfw_jail' });
		expect(web.botMessages().some((m) => /sent to Jail/.test(m.text || ''))).toBe(true);

		const attempts = [
			() => web.frame({ type: 'action', data: 'search_global' }),
			() => web.frame({ type: 'action', data: 'join_lobby_global_sfw_lounge' }),
			() => web.frame({ type: 'action', data: 'force_stop' }),
			() => api(web, 'POST', '/api/rooms/join', { roomId: 'global_sfw_lounge' }),
			() => api(web, 'POST', '/api/rooms/leave'),
			() => api(web, 'POST', '/api/matching/enqueue'),
			() => web.text('/start'),
			() => web.text('/instances'),
		];
		for (const attempt of attempts) {
			await pause();
			await attempt();
			await h.settle();
			expect(await where(web.id)).toMatchObject({ state: 'in_group', group_id: 'sfw_jail' });
		}

		// Every reply-keyboard button too (Leave, 1-on-1, Hub, ...).
		const kb = web.events.filter((e) => e.type === 'reply_keyboard').at(-1)?.keyboard?.keyboard || [];
		for (const label of kb.flat().map((b) => b.text || b)) {
			await pause();
			await web.text(label);
			await h.settle();
			expect(await where(web.id), `after "${label}"`).toMatchObject({ state: 'in_group', group_id: 'sfw_jail' });
		}
	});

	it('keeps a jailed Telegram user in jail too', async () => {
		const tg = await h.telegramUser(7100001);
		const { imprison } = await import('../src/core/jail.js');
		await imprison(h.env, tg.tgId, { durationMs: 0 });
		for (const data of ['search_global', 'join_lobby_global_sfw_lounge', 'force_stop', 'start_1v1', 'hub_view_sfw']) {
			await pause();
			await tg.click(data);
			expect(await where(tg.id)).toMatchObject({ state: 'in_group', group_id: 'sfw_jail' });
		}
		// Games in the jail room and profile buttons still work.
		h.telegram.reset();
		await tg.click('view_profile');
		expect(h.telegram.calls.some((c) => c.method === 'answerCallbackQuery' && /jailed/.test(c.body.text || ''))).toBe(false);
		expect(tg.calls().some((c) => /Profile/.test(c.body.text || ''))).toBe(true);
	});

	it('takes someone out of a 1-on-1 properly when jailing them, and never matches jailed users', async () => {
		const a = await h.telegramUser(7100010);
		const b = await h.webUser();
		await a.click('search_global');
		const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
		await dispatchCallback(h.env, b.id, 'search_global');
		await h.settle();
		expect((await where(a.id)).state).toBe('in_1v1');

		const { imprison } = await import('../src/core/jail.js');
		await imprison(h.env, b.id, { durationMs: 0 });
		await h.settle();
		expect(await where(a.id)).toMatchObject({ state: 'idle', partner_id: null });
		expect(a.calls('sendMessage').some((c) => /left|ended|partner/i.test(c.body.text || ''))).toBe(true);
		// a stays on Telegram: the system acting for b did not switch a's app.
		expect((await h.db.prepare('SELECT active_transport FROM users WHERE id = ?').bind(a.id).first()).active_transport).not.toBe('web');

		// Someone searching is never paired with a jailed user (even one stuck in "searching").
		await h.db.prepare("UPDATE users SET state = 'searching', group_id = NULL WHERE id = ?").bind(b.id).run();
		await pause();
		await a.click('search_global');
		expect((await where(a.id)).state).toBe('searching');
	});

	it('counts one vote per person, not per app, and jails on the third', async () => {
		const target = await h.webUser({ profile: { nickname: 'Annoying' } });
		const voters = [await h.telegramUser(7100020), await h.telegramUser(7100021), await h.webUser()];
		const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
		await dispatchCallback(h.env, target.id, 'join_lobby_global_sfw_lounge');
		for (const v of voters) {
			if (v.tgId) await v.click('join_lobby_global_sfw_lounge');
			else await dispatchCallback(h.env, v.id, 'join_lobby_global_sfw_lounge');
		}
		await h.settle();
		const botId = (await h.db.prepare('SELECT bot_id FROM users WHERE id = ?').bind(target.id).first()).bot_id;

		// The first voter votes from Telegram, then again from the web: still one vote.
		await pause();
		await voters[0].click(`jail_target_${botId}`);
		const { executeJailVote } = await import('../src/lib/db.js');
		const { getUser } = await import('../src/core/user.js');
		const again = await executeJailVote(h.env, voters[0].id, await getUser(h.env, voters[0].id), target.id, h.env.BOT_TOKEN, 'en');
		expect(again).toMatchObject({ success: false, err: 'err_jail_already_voted' });

		await voters[1].click(`jail_target_${botId}`);
		expect((await where(target.id)).group_id).toBe('global_sfw_lounge');
		await dispatchCallback(h.env, voters[2].id, `jail_target_${botId}`);
		await h.settle();
		expect(await where(target.id)).toMatchObject({ state: 'in_group', group_id: 'sfw_jail' });
		expect(target.botMessages().some((m) => /sent to Jail/.test(m.text || ''))).toBe(true);
		expect(voters[1].calls('sendMessage').some((c) => /Annoying.*has been sent/.test(c.body.text || ''))).toBe(true);
	});

	it('releases on command and when the sentence runs out', async () => {
		const web = await h.webUser();
		const { imprison, release } = await import('../src/core/jail.js');
		await imprison(h.env, web.id, { durationMs: 0 });
		await release(h.env, web.id);
		expect(await where(web.id)).toMatchObject({ state: 'idle', group_id: null });

		await imprison(h.env, web.id, { durationMs: 60000 });
		await h.db.prepare('UPDATE jail_sentences SET expires_at = ? WHERE user_id = ?').bind(Date.now() - 1, web.id).run();
		await pause();
		await web.text('/start');
		expect((await where(web.id)).group_id).toBe(null);
	});

	it('refuses to jail staff', async () => {
		const mod = await h.telegramUser(7100030);
		await h.db.prepare('UPDATE users SET is_mod = 1 WHERE id = ?').bind(mod.id).run();
		const { imprison } = await import('../src/core/jail.js');
		expect(await imprison(h.env, mod.id)).toMatchObject({ ok: false, error: 'staff' });
	});

	it("lists the jails in Telegram's room list for staff only, like the web", async () => {
		const mod = await h.telegramUser(7100031);
		const person = await h.telegramUser(7100032);
		await h.db.prepare('UPDATE users SET is_mod = 1 WHERE id = ?').bind(mod.id).run();
		const { getUser } = await import('../src/core/user.js');
		const { enterableRooms } = await import('../src/ui/hub.js');
		const ids = async (id) => (await enterableRooms(h.env, await getUser(h.env, id), 'en')).map((r) => r.id);
		expect(await ids(mod.id)).toContain('sfw_jail');
		expect(await ids(person.id)).not.toContain('sfw_jail');
		expect(await ids(person.id)).not.toContain('nsfw_jail');

		// And on the hub's front page, even when nobody is in jail.
		await mod.click('start_group');
		expect(mod.findButton('join_lobby_sfw_jail')).not.toBeNull();
		await person.click('start_group');
		expect(person.findButton('join_lobby_sfw_jail')).toBeNull();
	});
});
