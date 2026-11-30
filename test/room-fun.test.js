// Spin the bottle, polls and the betting vault from the web's Games drawer,
// and placing a bet from the pool's announcement.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});
const wait = () => new Promise((r) => setTimeout(r, 850)); // taps within 800 ms are ignored

describe('room fun on the web', () => {
	it('the drawer opens a poll and a betting pool; others bet from the announcement; Vault shows the open pool', async () => {
		const host = await h.webUser({ age: 30, profile: { nickname: 'Host' } });
		const fan = await h.webUser({ age: 30, profile: { nickname: 'Fan' } });
		await wait();
		await host.frame({ type: 'action', data: 'join_lobby_global_sfw_lounge' });
		await fan.frame({ type: 'action', data: 'join_lobby_global_sfw_lounge' });
		await h.db.prepare('UPDATE users SET coins = 1000 WHERE id IN (?, ?)').bind(host.id, fan.id).run();

		await wait();
		await host.frame({ type: 'action', data: 'poll_init' });
		expect(host.lastBot().text).toMatch(/Poll Title/);

		await wait();
		await host.frame({ type: 'action', data: 'back_chat' });
		await wait();
		await host.frame({ type: 'action', data: 'bet_init_global_sfw_lounge' });
		expect(host.lastBot().text).toMatch(/Title\/Question/);
		await wait();
		await host.text('Real vs Barca');
		await wait();
		await host.text('Real, Barca');

		const ann = fan.botMessages().find((m) => /NEW BETTING POOL/.test(m.text || ''));
		expect(ann.reply_markup.inline_keyboard.flat()[0].callback_data).toBe('bet_init_global_sfw_lounge');
		await wait();
		await fan.press('bet_init_global_sfw_lounge');
		expect(fan.lastBot().text).toMatch(/Active Vault Betting Pool[\s\S]*Real vs Barca/);
		expect(fan.lastBot().reply_markup.inline_keyboard.flat().some((b) => /^bet_opt_/.test(b.callback_data))).toBe(true);
		expect(fan.lastBot().reply_markup.inline_keyboard.flat().some((b) => /^bet_lock_/.test(b.callback_data))).toBe(false);

		await wait();
		await host.frame({ type: 'action', data: 'bet_init_global_sfw_lounge' });
		expect(host.lastBot().reply_markup.inline_keyboard.flat().some((b) => /^bet_lock_/.test(b.callback_data))).toBe(true);
	});
});
