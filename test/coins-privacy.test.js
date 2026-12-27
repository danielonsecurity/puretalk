// Coins stay right when things happen at once, admins set rewards and prices, and nothing personal is kept or logged.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';
import { getUser, saveUser, setBalance } from '../src/lib/db.js';
import * as wallet from '../src/core/wallet.js';
import { coinRule, saveCoinRules, coinStats } from '../src/core/coin-rules.js';
import { scrub } from '../src/lib/log.js';

let h, ana, boss;
beforeEach(async () => {
	h = await createHarness();
	await (await import('../src/config/instance.js')).ensureInstanceSettings(h.env, { force: true });
	ana = await h.webUser({ age: 30, profile: { nickname: 'Ana', gender: 'w' } });
	boss = await h.webUser({ age: 30, profile: { nickname: 'Boss' } });
	await h.db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').bind(boss.id).run();
});
afterEach(async () => {
	await h.close();
});
const coins = (u) => wallet.balanceOf(h.env, u.id);
const set = (u, n) => h.db.prepare('UPDATE users SET coins = ? WHERE id = ?').bind(n, u.id).run();
const session = async (u) => (await h.db.prepare('SELECT session_id FROM user_sessions WHERE user_id = ?').bind(u.id).first()).session_id;
async function api(path, { method = 'GET', body, user, headers = {} } = {}) {
	const worker = (await import('../src/index.js')).default;
	const auth = user ? { Authorization: `Bearer ${await session(user)}` } : {};
	const res = await worker.fetch(new Request(`https://puretalk.test${path}`, { method, headers: { 'Content-Type': 'application/json', ...auth, ...headers }, body: body && JSON.stringify(body) }), h.env, h.ctx);
	await h.settle();
	return { status: res.status, data: await res.json().catch(() => null) };
}

describe('coins', () => {
	it('two changes at once both count, and saving something else changes nothing', async () => {
		await set(ana, 100);
		const [a, b, c] = await Promise.all([1, 2, 3].map(() => getUser(h.env, ana.id)));
		a.wallet.coins += 10;
		b.wallet.coins += 20;
		await saveUser(h.env, ana.id, a);
		await saveUser(h.env, ana.id, b);
		expect([await coins(ana), b.wallet.coins]).toEqual([130, 130]);
		await saveUser(h.env, ana.id, b); // again: not twice
		c.profile.bio = 'hi'; // an old copy, saved late
		await saveUser(h.env, ana.id, { ...c, wallet: { ...c.wallet } });
		expect(await coins(ana)).toBe(130);
		a.wallet.coins -= 500;
		await saveUser(h.env, ana.id, a);
		expect(await coins(ana)).toBe(0);
	});

	it('a game payout after a tip arrived meanwhile', async () => {
		await set(ana, 100);
		const u = await getUser(h.env, ana.id);
		await wallet.pay(h.env, u, 10, 'x');
		await wallet.credit(h.env, ana.id, 50, 'tip_in');
		setBalance(u, (await getUser(h.env, ana.id)).wallet.coins);
		u.wallet.coins += 20;
		await saveUser(h.env, ana.id, u);
		expect(await coins(ana)).toBe(160);
	});

	it('the same coins can not be paid twice', async () => {
		await set(ana, 100);
		const copies = await Promise.all([1, 2, 3].map(() => getUser(h.env, ana.id)));
		const paid = await Promise.all(copies.map((u) => wallet.pay(h.env, u, 100, 'x')));
		expect(paid.filter(Boolean)).toHaveLength(1);
		expect(await coins(ana)).toBe(0);
	});

	it('one-time bonuses are given once', async () => {
		const { checkProfileBonus } = await import('../src/core/user.js');
		for (let i = 0; i < 3; i++) await checkProfileBonus(h.env, ana.id, await getUser(h.env, ana.id), 'x');
		expect(await coins(ana)).toBe(50);
		const { handleOnboardingCallbacks } = await import('../src/handlers/callbacks/onboarding.js');
		await h.db.prepare('UPDATE users SET setup_completed = 0, welcome_claimed = 0 WHERE id = ?').bind(ana.id).run();
		for (let i = 0; i < 3; i++) await handleOnboardingCallbacks({ env: h.env, user: await getUser(h.env, ana.id), data: 'ob_claim_chest', chatId: ana.id, token: 'x', msgId: 1, cb: { id: '1' } });
		expect(await coins(ana)).toBe(150);
		const u = await getUser(h.env, ana.id);
		u.wallet.oneShotFilter = true; // bought: still there next time
		await saveUser(h.env, ana.id, u);
		expect((await getUser(h.env, ana.id)).wallet.oneShotFilter).toBe(true);
	});

	it('the admin sets rewards and prices, and sees where coins come from', async () => {
		const v = (await api('/api/admin/coins', { user: boss })).data;
		expect(v.rules.find((r) => r.key === 'daily')).toMatchObject({ value: 10, usual: 10 });
		const saved = await api('/api/admin/coins', { method: 'POST', user: boss, body: { rules: { profile: 7, flair: 1, tip_fee: 50 } } });
		expect(saved.data.rules.find((r) => r.key === 'profile').value).toBe(7);
		const { checkProfileBonus } = await import('../src/core/user.js');
		await checkProfileBonus(h.env, ana.id, await getUser(h.env, ana.id), 'x');
		expect(await coins(ana)).toBe(7);
		const { t } = await import('../src/config/locales.js');
		expect(t('en', 'ob_skipped')).toContain('7 🪙');
		expect(t('en', 'daily_bonus', { bonus: '{coin_daily}', streak: 1 })).toContain('{coin_daily}'); // only our texts, not people's
		await set(ana, 100);
		await wallet.tip(h.env, await getUser(h.env, ana.id), boss.id, 10);
		expect(await coins(boss)).toBe(5);
		const { sources } = await coinStats(h.env);
		expect(sources).toEqual(expect.arrayContaining([{ source: 'bonus', net: 7 }, { source: 'tips', net: -5 }]));
		for (const rules of [{ daily: -1 }, { daily: 1.5 }, { daily: '5' }, { nope: 1 }, { tip_fee: 101 }]) expect((await api('/api/admin/coins', { method: 'POST', user: boss, body: { rules } })).status).toBe(400);
		for (const method of ['GET', 'POST']) expect((await api('/api/admin/coins', { method, user: ana, body: method === 'POST' ? { rules: { daily: 1 } } : undefined })).status).toBe(403);
		await saveCoinRules(h.env, { profile: 50, flair: 300, tip_fee: 10 });
		expect(coinRule('flair')).toBe(300);
	});

	it('a price of 0 is free, and a negative amount is still refused', async () => {
		await set(ana, 0);
		const { buy } = await import('../src/core/shop.js');
		const flair = async () => buy(h.env, await getUser(h.env, ana.id), 'flair', { option: '🔥' });
		expect((await flair()).ok).toBe(false);
		await saveCoinRules(h.env, { flair: 0 });
		expect((await flair()).ok).toBe(true);
		await saveCoinRules(h.env, { flair: 300 });
		expect(await wallet.debit(h.env, ana.id, -5, 'x')).toBe(null);
		expect((await wallet.transfer(h.env, ana.id, boss.id, 0)).ok).toBe(false);
	});

	it('taking more than someone has takes what they have, and says so in the ledger', async () => {
		await set(ana, 30);
		const r = await api(`/api/admin/users/${ana.id}/coins`, { method: 'POST', user: boss, body: { amount: -100 } });
		expect([r.status, await coins(ana)]).toEqual([200, 0]);
		expect((await h.db.prepare("SELECT amount FROM user_transactions WHERE user_id = ? AND type = 'admin_deduct'").bind(ana.id).first()).amount).toBe(-30);
	});
});

describe('privacy', () => {
	it('logs lose ids, addresses, emails and tokens, and keep the rest', () => {
		const id = crypto.randomUUID();
		const out = scrub(`user ${id} tg 7578387961 group -1001234567890 a@b.example from 203.0.113.9 u_60oncdal bot_${'a'.repeat(32)} /api/ws?token=abc&x=1 port 8787, 48 h`);
		for (const s of [id, '7578387961', '1001234567890', 'a@b', '203.0', '60oncdal', 'aaaa', 'abc']) expect(out).not.toContain(s);
		expect(out).toContain('port 8787, 48 h');
		expect(scrub(new Error(`no user ${id}`))).toMatch(/no user \[id\][\s\S]*at /);
		expect(scrub({ user: id })).toBe('{"user":"[id]"}');
		expect(scrub(5)).toBe(5);
	});

	it('sessions keep no address or browser, and guests are still limited', async () => {
		const guest = () => api('/api/auth/guest', { method: 'POST', body: { age: 25 }, headers: { 'CF-Connecting-IP': '203.0.113.9', 'User-Agent': 'Secret Browser' } });
		expect((await guest()).status).toBe(201);
		const dump = JSON.stringify([(await h.db.prepare('SELECT * FROM user_sessions').all()).results, (await h.db.prepare('SELECT * FROM rate_counts').all()).results]);
		expect(dump).not.toMatch(/203\.0\.113|Secret Browser/);
		await h.db.prepare("UPDATE rate_counts SET n = 30 WHERE key LIKE 'guest-ip:%'").run();
		expect((await guest()).status).toBe(429);
	});

	it('forgets who paid whom after 30 days, and the rest after 90', async () => {
		const day = 86400000, now = Date.now();
		for (const d of [1, 40, 100]) await h.db.prepare("INSERT INTO user_transactions (user_id, amount, type, target_id, created_at) VALUES (?, 1, 'tip_in', ?, ?)").bind(ana.id, boss.id, now - d * day).run();
		await (await import('../src/lib/retention.js')).purgeEphemeral(h.env, now);
		const { results } = await h.db.prepare("SELECT target_id FROM user_transactions WHERE type = 'tip_in' ORDER BY created_at DESC").all();
		expect(results.map((r) => r.target_id)).toEqual([boss.id, null]);
	});
});
