// Shoutouts (src/core/shoutouts.js): posts with a button (chat / reply / join /
// bounty), reviewed by a moderator, timed from approval, announced in rooms,
// shown in the matching queue, on Telegram and the web.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

const HOUR = 3600 * 1000;

async function api(user, method, path, body) {
	const worker = (await import('../src/index.js')).default;
	const res = await worker.fetch(
		new Request(`https://puretalk.test${path}`, {
			method,
			headers: { Authorization: `Bearer ${user.session}`, 'Content-Type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body),
		}),
		h.env,
		h.ctx,
	);
	await h.settle();
	return { status: res.status, data: await res.json().catch(() => null) };
}
const coins = async (u) => (await h.db.prepare('SELECT coins FROM users WHERE id = ?').bind(u.id).first()).coins;
const setCoins = (u, n) => h.db.prepare('UPDATE users SET coins = ? WHERE id = ?').bind(n, u.id).run();
const row = (id) => h.db.prepare('SELECT * FROM shoutouts WHERE id = ?').bind(id).first();
async function mod() {
	const m = await h.webUser({ age: 40 });
	await h.db.prepare('UPDATE users SET is_mod = 1 WHERE id = ?').bind(m.id).run();
	return m;
}
async function maintenance(now = Date.now()) {
	const { shoutoutMaintenance } = await import('../src/core/shoutouts.js');
	await shoutoutMaintenance(h.env, h.env.BOT_TOKEN, now);
	await h.settle();
}
async function joinLounge(u, room = 'global_sfw_lounge') {
	const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
	await dispatchCallback(h.env, u.id, `join_lobby_${room}`);
	await h.settle();
}

describe('shoutouts on the web', () => {
	it('waits for review, then runs from approval; others see it, the poster sees reach', async () => {
		const ana = await h.webUser({ age: 24, profile: { nickname: 'Ana' } });
		const ben = await h.webUser({ age: 30 });
		const m = await mod();
		await setCoins(ana, 100);

		const posted = await api(ana, 'POST', '/api/shoutouts', { text: 'Anyone up for talking about F1 tonight?', tier: 'flash', action: 'reply' });
		expect(posted.status).toBe(201);
		expect(posted.data).toMatchObject({ status: 'pending', shoutout: { status: 'pending', action: 'reply', mine: true } });
		expect(await coins(ana)).toBe(90);
		expect((await api(ben, 'GET', '/api/shoutouts')).data.live).toEqual([]);

		const queue = await api(m, 'GET', '/api/shoutouts');
		expect(queue.data.pending.map((p) => p.text)).toEqual(['Anyone up for talking about F1 tonight?']);
		expect((await api(ben, 'POST', `/api/shoutouts/${posted.data.shoutout.id}/approve`)).status).toBe(403);

		const approvedAt = Date.now();
		expect((await api(m, 'POST', `/api/shoutouts/${posted.data.shoutout.id}/approve`)).status).toBe(200);
		const r = await row(posted.data.shoutout.id);
		expect(r.status).toBe('active');
		expect(r.expires_at).toBeGreaterThanOrEqual(approvedAt + 2 * HOUR);
		expect(ana.botMessages().some((x) => /live!.*2 hours/s.test(x.text || ''))).toBe(true);

		const seen = await api(ben, 'GET', '/api/shoutouts');
		expect(seen.data.live).toMatchObject([{ name: 'Ana', action: 'reply', actionLabel: expect.stringContaining('Reply to Ana') }]);

		// Ben answers anonymously: it lands in Ana's inbox, and her post counts it.
		const id = posted.data.shoutout.id;
		expect((await api(ben, 'POST', `/api/shoutouts/${id}/answer`)).data).toEqual({ kind: 'reply' });
		expect((await api(ben, 'POST', `/api/shoutouts/${id}/reply`, { text: 'Verstappen all the way' })).status).toBe(200);
		const inbox = await h.db.prepare('SELECT text, type FROM inbox_messages WHERE user_id = ?').bind(ana.id).all();
		expect(inbox.results).toMatchObject([{ type: 'secret_dm', text: expect.stringContaining('Verstappen all the way') }]);
		expect((await api(ana, 'GET', '/api/shoutouts')).data.mine).toMatchObject([{ replies: 1, status: 'live' }]);
		expect((await api(ana, 'POST', `/api/shoutouts/${id}/answer`)).status).toBe(400); // your own
	});

	it('rejecting refunds everything; posts need coins, an age-appropriate audience and a room to point to', async () => {
		const ana = await h.webUser({ age: 24 });
		const teen = await h.webUser({ age: 15 });
		const m = await mod();
		await setCoins(ana, 30);

		expect((await api(ana, 'POST', '/api/shoutouts', { text: 'Billboard please', tier: 'billboard' })).status).toBe(402);
		expect((await api(ana, 'POST', '/api/shoutouts', { text: 'Come to my room', tier: 'flash', action: 'room' })).data.error).toBe('no_room');
		expect((await api(ana, 'POST', '/api/shoutouts', { text: 'Spicy talk', tier: 'flash', vibe: 'nsfw' })).data.error).toBe('nsfw_off');

		const p = await api(ana, 'POST', '/api/shoutouts', { text: 'Who wants to chat about books?', tier: 'standard' });
		expect(await coins(ana)).toBe(5);
		await api(m, 'POST', `/api/shoutouts/${p.data.shoutout.id}/reject`);
		expect(await coins(ana)).toBe(30);
		expect(await row(p.data.shoutout.id)).toBeNull();

		// Adults' posts aren't shown to teens, and the other way round.
		const p2 = await api(ana, 'POST', '/api/shoutouts', { text: 'Who wants to chat about books?', tier: 'flash' });
		await api(m, 'POST', `/api/shoutouts/${p2.data.shoutout.id}/approve`);
		expect((await api(teen, 'GET', '/api/shoutouts')).data.live).toEqual([]);
		expect((await api(teen, 'POST', `/api/shoutouts/${p2.data.shoutout.id}/answer`)).status).toBe(404);
	});

	it('"chat with me" sends the poster a chat request; "join my room" brings people in', async () => {
		const host = await h.webUser({ age: 28, profile: { nickname: 'Host' } });
		const guest = await h.webUser({ age: 26 });
		const m = await mod();
		await setCoins(host, 100);

		const chat = await api(host, 'POST', '/api/shoutouts', { text: 'Bored, talk to me about anything', tier: 'flash', action: 'chat' });
		await api(m, 'POST', `/api/shoutouts/${chat.data.shoutout.id}/approve`);
		expect((await api(guest, 'POST', `/api/shoutouts/${chat.data.shoutout.id}/answer`)).data.kind).toBe('chat');
		const invite = await h.db.prepare("SELECT 1 FROM inbox_messages WHERE user_id = ? AND type = 'chat_invite'").bind(host.id).first();
		expect(invite).toBeTruthy();

		await joinLounge(host);
		const room = await api(host, 'POST', '/api/shoutouts', { text: 'Werewolf in 10 minutes, need 3 more', tier: 'flash', action: 'room' });
		expect(room.data.shoutout.room).toBeTruthy();
		await api(m, 'POST', `/api/shoutouts/${room.data.shoutout.id}/approve`);
		const joined = await api(guest, 'POST', `/api/shoutouts/${room.data.shoutout.id}/answer`);
		expect(joined.data).toEqual({ kind: 'room', joined: true });
	});
});

describe('shoutout reach and lifetime', () => {
	it('is announced once in the Lounge (adults only), and ends with a summary', async () => {
		const ana = await h.webUser({ age: 24, profile: { nickname: 'Ana' } });
		const listener = await h.webUser({ age: 33 });
		const teen = await h.webUser({ age: 16 });
		const m = await mod();
		await setCoins(ana, 100);
		await joinLounge(listener);
		await joinLounge(teen);

		const p = await api(ana, 'POST', '/api/shoutouts', { text: 'Looking for a chess buddy ♟️', tier: 'flash' });
		await api(m, 'POST', `/api/shoutouts/${p.data.shoutout.id}/approve`);
		await maintenance();
		const said = (u) => u.botMessages().filter((x) => /chess buddy/.test(x.text || ''));
		expect(said(listener)).toHaveLength(1);
		expect(said(listener)[0].reply_markup.inline_keyboard[0][0].callback_data).toBe(`shout_go_${p.data.shoutout.id}`);
		expect(said(teen)).toHaveLength(0);
		await maintenance();
		expect(said(listener)).toHaveLength(1); // once
		expect((await row(p.data.shoutout.id)).views).toBe(1);

		// A second post waits for the room's cooldown.
		const p2 = await api(ana, 'POST', '/api/shoutouts', { text: 'Also: anyone into jazz?', tier: 'flash' });
		await api(m, 'POST', `/api/shoutouts/${p2.data.shoutout.id}/approve`);
		await maintenance();
		expect(listener.botMessages().some((x) => /jazz/.test(x.text || ''))).toBe(false);
		await maintenance(Date.now() + 21 * 60 * 1000);
		expect(listener.botMessages().some((x) => /jazz/.test(x.text || ''))).toBe(true);

		await maintenance(Date.now() + 3 * HOUR);
		expect(await row(p.data.shoutout.id)).toBeNull();
		expect(ana.botMessages().some((x) => /has ended.*1 people saw it/s.test(x.text || ''))).toBe(true);
	});

	it('bounties end after 7 days with the reward returned; unreviewed posts are returned after 3 days', async () => {
		const ana = await h.webUser({ age: 24 });
		const m = await mod();
		await setCoins(ana, 200);
		const b = await api(ana, 'POST', '/api/shoutouts', { text: 'Draw me a cat avatar', tier: 'bounty', reward: 80 });
		expect(await coins(ana)).toBe(70); // 50 fee + 80 reward
		await api(m, 'POST', `/api/shoutouts/${b.data.shoutout.id}/approve`);
		await maintenance(Date.now() + 6 * 24 * HOUR);
		expect(await row(b.data.shoutout.id)).toBeTruthy();
		await maintenance(Date.now() + 7 * 24 * HOUR + 60000);
		expect(await row(b.data.shoutout.id)).toBeNull();
		expect(await coins(ana)).toBe(150); // reward back, fee spent

		const p = await api(ana, 'POST', '/api/shoutouts', { text: 'Nobody will review this one', tier: 'standard' });
		expect(await coins(ana)).toBe(125);
		await maintenance(Date.now() + 3 * 24 * HOUR + 60000);
		expect(await row(p.data.shoutout.id)).toBeNull();
		expect(await coins(ana)).toBe(150);
	});

	it('Telegram: post through the buttons, find it in the main menu, see it while waiting for a match', async () => {
		const poster = await h.telegramUser(5550001, { nickname: 'Tom', age: '27' });
		const waiter = await h.telegramUser(5550002, { nickname: 'Uma', age: '29' });
		const m = await mod();
		await poster.text('/start'); // the daily streak bonus comes with the first message
		await h.db.prepare('UPDATE users SET coins = 100 WHERE id = ?').bind(poster.id).run();

		await poster.click('post_shoutout');
		await poster.click('shout_select_tier_standard');
		await poster.click('shout_act_standard_sfw_chat');
		await poster.text('Anyone else learning Japanese? Practice partner wanted');
		const pending = await h.db.prepare("SELECT id FROM shoutouts WHERE status = 'pending'").first();
		expect(pending).toBeTruthy();
		expect(await coins(poster)).toBe(75);
		await api(m, 'POST', `/api/shoutouts/${pending.id}/approve`);

		await waiter.text('/start');
		const menu = waiter.calls('sendMessage').flatMap((c) => c.body.reply_markup?.inline_keyboard?.flat() || []);
		expect(menu.some((b) => b.callback_data === 'shout_board_0' && /\(1\)/.test(b.text))).toBe(true);

		await waiter.click('search_global');
		const teaser = waiter.calls('sendMessage').find((c) => /While you wait/.test(c.body.text || ''));
		expect(teaser.body.text).toMatch(/Japanese/);
		const btn = teaser.body.reply_markup.inline_keyboard[0][0];
		expect(btn).toMatchObject({ callback_data: `shout_go_${pending.id}`, text: expect.stringContaining('Chat with Tom') });
	});
});
