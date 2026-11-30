// Newcomers meet the community (src/core/greeters.js): room cards with "Say hi",
// going back to your room after a 1-on-1, Welcomer credit, waiting in a room
// while staying in line, and wait-time numbers.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

const state = (u) => h.db.prepare('SELECT state, group_id, partner_id, looking_since FROM users WHERE id = ?').bind(u.id).first();
async function act(u, data) {
	const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
	await dispatchCallback(h.env, u.id, data);
	await h.settle();
}
async function tick(msFromNow = 0) {
	const { greeterTick } = await import('../src/core/greeters.js');
	await greeterTick(h.env, h.env.BOT_TOKEN, Date.now() + msFromNow);
	await h.settle();
}
const cardsOf = (u) => u.botMessages().filter((m) => (m.reply_markup?.inline_keyboard || []).flat().some((b) => b.callback_data?.startsWith('greet_')));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('newcomers meet the community', () => {
	it('shows a waiting newcomer to the room; the first "Say hi" wins and goes back to the room afterwards', async () => {
		const ana = await h.webUser({ age: 24, profile: { nickname: 'Ana', country: 'Spain 🇪🇸' } });
		const ben = await h.webUser({ age: 31, profile: { nickname: 'Ben' } });
		const cleo = await h.webUser({ age: 27, profile: { nickname: 'Cleo' } });
		const teen = await h.webUser({ age: 15, profile: { nickname: 'Tim' } });
		await act(ben, 'join_lobby_global_sfw_lounge');
		await act(cleo, 'join_lobby_global_sfw_lounge');
		await act(teen, 'join_lobby_lobby_teens_sfw');

		await act(ana, 'search_global');
		expect((await state(ana)).state).toBe('searching');
		await tick(5_000);
		expect(cardsOf(ben)).toHaveLength(0); // not before 20 s

		await tick(21_000);
		expect(cardsOf(ben)).toHaveLength(1);
		expect(cardsOf(cleo)).toHaveLength(1);
		expect(cardsOf(teen)).toHaveLength(0); // adults' requests stay with adults
		const card = cardsOf(ben)[0];
		expect(card.text).toMatch(/New here: Ana, 24 · Spain/);

		await ben.press('greet_');
		expect(await state(ben)).toMatchObject({ state: 'in_1v1', partner_id: ana.id });
		expect(await state(ana)).toMatchObject({ state: 'in_1v1', partner_id: ben.id, looking_since: 0 });
		expect(cleo.botMessages().some((m) => /Ana is chatting now/.test(m.text || ''))).toBe(true);

		await cleo.press('greet_').catch(() => {}); // her card no longer has the button
		expect((await state(cleo)).state).toBe('in_group');

		// Ana ends the chat: Ben is back in the Lounge, Ana (who came from nowhere) is idle.
		await act(ana, 'confirm_stop_yes');
		expect(await state(ben)).toMatchObject({ state: 'in_group', group_id: 'global_sfw_lounge' });
		expect((await state(ana)).state).toBe('idle');

		const { waitStats } = await import('../src/core/greeters.js');
		const stats = await waitStats(h.env);
		expect(stats.newcomers).toMatchObject({ searches: 1, matched: 1, byGreet: 1 });
	});

	it('only one tap wins, and a stale card says so', async () => {
		const ana = await h.webUser({ age: 24, profile: { nickname: 'Ana' } });
		const ben = await h.webUser({ age: 31 });
		const cleo = await h.webUser({ age: 27 });
		await act(ben, 'join_lobby_global_sfw_lounge');
		await act(cleo, 'join_lobby_global_sfw_lounge');
		await act(ana, 'search_global');
		await tick(21_000);
		const benCard = cardsOf(ben)[0].reply_markup.inline_keyboard[0][0].callback_data;
		await act(ben, benCard);
		expect((await state(ben)).partner_id).toBe(ana.id);
		// Cleo tapped too, a moment later (before her card was updated).
		const { claimGreet } = await import('../src/core/greeters.js');
		const { getUser } = await import('../src/core/user.js');
		const late = await claimGreet(h.env, await getUser(h.env, cleo.id), benCard.slice('greet_'.length));
		expect(late).toMatchObject({ ok: false, message: expect.stringMatching(/said hi first|not looking/) });
		expect((await state(cleo)).state).toBe('in_group');
	});

	it('greeting five people makes you a Welcomer, and a good rating adds karma', async () => {
		const ben = await h.webUser({ age: 31, profile: { nickname: 'Ben' } });
		await act(ben, 'join_lobby_global_sfw_lounge');
		let last;
		for (let i = 0; i < 5; i++) {
			const n = await h.webUser({ age: 22 + i, profile: { nickname: `New${i}` } });
			await act(n, 'search_global');
			await h.db.prepare('DELETE FROM cooldowns WHERE key LIKE ?').bind('greet_room:%').run();
			await tick(21_000);
			await ben.press('greet_');
			expect((await state(ben)).partner_id).toBe(n.id);
			last = n;
			await sleep(850); // the router ignores a second state-changing tap within 800 ms
			await act(n, 'confirm_stop_yes');
			expect((await state(ben)).group_id).toBe('global_sfw_lounge');
		}
		const row = await h.db.prepare('SELECT greets, rep_points FROM users WHERE id = ?').bind(ben.id).first();
		expect(row.greets).toBe(5);
		const titles = await h.db.prepare('SELECT title FROM user_titles WHERE user_id = ?').bind(ben.id).all();
		expect(titles.results.map((r) => r.title)).toContain('title_welcomer');
		expect(ben.botMessages().some((m) => /You're a Welcomer/.test(m.text || ''))).toBe(true);

		await sleep(850);
		await act(last, `rate_${ben.id}_5`);
		const after = await h.db.prepare('SELECT rep_points FROM users WHERE id = ?').bind(ben.id).first();
		expect(after.rep_points).toBe((row.rep_points || 0) + 25);
	});

	it('offers to wait in a room while staying in line; a later search still finds them', async () => {
		const ana = await h.webUser({ age: 24, profile: { nickname: 'Ana' } });
		const ben = await h.webUser({ age: 31 });
		await act(ben, 'join_lobby_global_sfw_lounge');
		await act(ana, 'search_global');
		await tick(31_000);
		const offer = ana.botMessages().find((m) => /Nobody's free for a private chat/.test(m.text || ''));
		expect(offer.text).toMatch(/1 people are in The Lounge/);

		await ana.press('wait_room_global_sfw_lounge');
		const s = await state(ana);
		expect(s).toMatchObject({ state: 'in_group', group_id: 'global_sfw_lounge' });
		expect(s.looking_since).toBeGreaterThan(0);

		// Someone new searches: they're matched with Ana, who leaves the Lounge for it…
		const dan = await h.webUser({ age: 29, profile: { nickname: 'Dan' } });
		await act(dan, 'search_global');
		expect(await state(ana)).toMatchObject({ state: 'in_1v1', partner_id: dan.id, looking_since: 0 });
		// …and is back in the Lounge when it ends.
		await act(dan, 'confirm_stop_yes');
		expect(await state(ana)).toMatchObject({ state: 'in_group', group_id: 'global_sfw_lounge' });
	});

	it('works for Telegram regulars too, and keeps their messages on Telegram', async () => {
		const ana = await h.webUser({ age: 24, profile: { nickname: 'Ana' } });
		const tom = await h.telegramUser(7770001, { nickname: 'Tom', age: '33' });
		const eve = await h.telegramUser(7770002, { nickname: 'Eve', age: '35' });
		await tom.click('join_lobby_global_sfw_lounge');
		await eve.click('join_lobby_global_sfw_lounge');
		await act(ana, 'search_global');
		await tick(21_000);
		const card = tom.calls('sendMessage').find((c) => /New here: <b>|New here: Ana/.test(c.body.text || ''));
		expect(card.body.text).toMatch(/New here: Ana/);
		await tom.press('greet_');
		expect(await state(tom)).toMatchObject({ state: 'in_1v1', partner_id: ana.id });
		expect(eve.calls('editMessageText').some((c) => /Ana is chatting now/.test(c.body.text))).toBe(true);

		await act(ana, 'confirm_stop_yes');
		expect(await state(tom)).toMatchObject({ state: 'in_group', group_id: 'global_sfw_lounge' });
		expect((await h.db.prepare('SELECT active_transport FROM users WHERE id = ?').bind(tom.id).first()).active_transport).not.toBe('web');
		expect(tom.calls('sendMessage').some((c) => /Welcome to/.test(c.body.text || ''))).toBe(true);
	});

	it('joining a room yourself or tapping Stop ends the wait', async () => {
		const ana = await h.webUser({ age: 24 });
		await act(ana, 'search_global');
		expect((await state(ana)).looking_since).toBeGreaterThan(0);
		await act(ana, 'join_lobby_global_sfw_lounge');
		expect(await state(ana)).toMatchObject({ state: 'in_group', looking_since: 0 });
		const wait = await h.db.prepare('SELECT outcome FROM match_waits WHERE user_id = ?').bind(ana.id).first();
		expect(wait.outcome).toBe('cancelled');
	});
});
