// "Someone is looking for a 1-on-1" goes to people only, the most recently active first
// (alertCandidates in src/core/matching.js), and its button follows the same rules.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h, now;
beforeEach(async () => {
	h = await createHarness();
	globalThis.recentAlerts?.clear();
	now = Date.now();
});
afterEach(async () => {
	await h.close();
});

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const set = (id, cols) => h.db.prepare(`UPDATE users SET ${Object.keys(cols).map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).bind(...Object.values(cols), id).run();
let tg = 8100;
async function person(name, ago, cols = {}, profile = {}) {
	const u = await h.telegramUser(++tg, { nickname: name, ...profile });
	await set(u.id, { state: 'idle', last_action_ts: now - ago, ...cols });
	return u;
}
async function candidates(searcher) {
	const { alertCandidates } = await import('../src/core/matching.js');
	const { getUser } = await import('../src/lib/db.js');
	const list = await alertCandidates(h.env, searcher.id, await getUser(h.env, searcher.id), now);
	return list.map((c) => c.data.profile.nickname);
}
const alerts = (u) => u.calls('sendMessage').filter((c) => /Match Alert/.test(c.body.text || ''));

describe('match alerts', () => {
	it('tell people, never bots, closed or banned accounts, group-only members or teens', async () => {
		const ana = await person('Ana', 0, { state: 'searching' });
		await person('Ben', MIN);
		const { createBot } = await import('../src/platform/bots/index.js');
		const { userId: bot } = await createBot(h.env, { name: 'EchoBot' });
		await set(bot, { state: 'idle', last_action_ts: now, age: '25' }); // even with an age left over
		await person('Gone', MIN, { state: 'deactivated' });
		await person('GroupOnly', MIN, { group_only: 1 });
		await person('Teen', MIN, {}, { age: '16' });
		await person('NoAge', MIN, {}, { age: '?' });
		await person('LongAway', 40 * DAY);
		await person('Never', MIN, { last_action_ts: null });
		const banned = await person('Banned', MIN);
		await h.db.prepare("INSERT INTO banned_users (user_id, reason, banned_at) VALUES (?, 'x', 1)").bind(banned.id).run();
		const jailed = await person('Jailed', MIN);
		await h.db.prepare('INSERT INTO jail_sentences (user_id, expires_at) VALUES (?, 0)').bind(jailed.id).run();
		const [mine, theirs] = [await person('IBlocked', MIN), await person('BlockedMe', MIN)];
		for (const [a, b] of [[ana, mine], [theirs, ana]]) await h.db.prepare('INSERT INTO blocks (user_id, blocked_id, blocked_at) VALUES (?, ?, 1)').bind(a.id, b.id).run();
		const told = await person('Told', MIN);
		await h.db.prepare('INSERT INTO cooldowns (key, expires_at) VALUES (?, ?)').bind(`last_alert_to:${told.id}`, now + MIN).run();
		expect(await candidates(ana)).toEqual(['Ben']);
	});

	it('go to whoever was active most recently, whatever their status', async () => {
		const ana = await person('Ana', 0, { state: 'searching' });
		await person('Weeks', 20 * DAY, { is_premium: 1, rating_sum: 500, rating_count: 100 });
		await person('Yesterday', 0.8 * DAY);
		await person('Days', 5 * DAY, { is_premium: 1 });
		await person('Now', 2 * MIN);
		await person('HalfHour', 30 * MIN);
		expect(await candidates(ana)).toEqual(['Now', 'HalfHour', 'Yesterday', 'Days', 'Weeks']);
	});

	it('reach the person and connect both; a bot or a teen can’t use the button', async () => {
		const ana = await person('Ana', 0);
		const ben = await person('Ben', MIN);
		const teen = await person('Teen', MIN, {}, { age: '16' });
		await ana.click('search_global');
		expect(alerts(ben)).toHaveLength(1);
		expect(alerts(teen)).toHaveLength(0);
		const button = ben.findButton('connect_campaign_').callback_data;

		const state = async (u) => h.db.prepare('SELECT state, partner_id FROM users WHERE id = ?').bind(u.id).first();
		const { createBot } = await import('../src/platform/bots/index.js');
		const { userId: bot } = await createBot(h.env, { name: 'EchoBot' });
		const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
		await dispatchCallback(h.env, bot, button);
		await teen.click(button);
		await h.settle();
		expect((await state(ana)).state).toBe('searching');

		await ben.click(button);
		expect(await state(ana)).toEqual({ state: 'in_1v1', partner_id: ben.id });
		expect(await state(ben)).toEqual({ state: 'in_1v1', partner_id: ana.id });
	});
});
