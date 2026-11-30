// Friends you can reach (src/core/friends.js): presence, one-tap chat, close-friend
// notices with limits, settings, and account ids in friend lists.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHarness } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

const HOUR = 3600 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const state = (u) => h.db.prepare('SELECT state, group_id, partner_id FROM users WHERE id = ?').bind(u.id).first();
async function act(u, data) {
	const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
	await dispatchCallback(h.env, u.id, data);
	await h.settle();
}
async function befriend(a, b) {
	const { addFriendship } = await import('../src/core/friends.js');
	const { getUser } = await import('../src/core/user.js');
	await addFriendship(h.env, await getUser(h.env, a.id), await getUser(h.env, b.id));
}
const friendRows = (u) => h.db.prepare('SELECT friend_id FROM friendships WHERE user_id = ?').bind(u.id).all().then((r) => r.results.map((x) => x.friend_id));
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

describe('friend lists', () => {
	it('stores account ids when a Telegram user accepts, and removing works both ways', async () => {
		const tom = await h.telegramUser(8880001, { nickname: 'Tom' });
		const eve = await h.telegramUser(8880002, { nickname: 'Eve' });
		await tom.click(`friend_add_${eve.id}`);
		await eve.press('friend_accept_');
		expect(await friendRows(tom)).toEqual([eve.id]);
		expect(await friendRows(eve)).toEqual([tom.id]);

		await sleep(850);
		await tom.click(`friend_rm_${eve.id}`);
		expect(await friendRows(tom)).toEqual([]);
		expect(await friendRows(eve)).toEqual([]);
	});

	it('the migration turns Telegram ids in friend lists into account ids', async () => {
		const tom = await h.telegramUser(8880011, { nickname: 'Tom' });
		const eve = await h.telegramUser(8880012, { nickname: 'Eve' });
		await h.db.prepare('INSERT INTO friendships (user_id, friend_id) VALUES (?, ?)').bind(eve.id, '8880011').run();
		await h.db.prepare('INSERT INTO friendships (user_id, friend_id) VALUES (?, ?), (?, ?)').bind(tom.id, eve.id, tom.id, '8880012').run();
		const sql = readFileSync(new URL('../migrations/0032_friends.sql', import.meta.url), 'utf8');
		const statements = sql.split(';').map((s) => s.replace(/--.*$/gm, '').trim()).filter((s) => /^(UPDATE|DELETE FROM friendships)/.test(s));
		for (const s of statements) await h.db.prepare(s).run();
		expect(await friendRows(eve)).toEqual([tom.id]);
		expect(await friendRows(tom)).toEqual([eve.id]); // the duplicate is gone
	});

	it('shows who is online and where, online first; hidden status and offline friends', async () => {
		const me = await h.webUser({ age: 30, profile: { nickname: 'Me' } });
		const ben = await h.webUser({ age: 31, profile: { nickname: 'Ben' } });
		const kai = await h.webUser({ age: 29, profile: { nickname: 'Kai' } });
		const lea = await h.webUser({ age: 28, profile: { nickname: 'Lea' } });
		for (const f of [ben, kai, lea]) await befriend(me, f);
		await act(ben, 'join_lobby_global_sfw_lounge');
		await h.db.prepare('UPDATE users SET last_action_ts = ? WHERE id = ?').bind(Date.now() - 3 * HOUR, lea.id).run();
		await h.db.prepare('UPDATE users SET hide_presence = 1 WHERE id = ?').bind(kai.id).run();

		const { data } = await api(me, 'GET', '/api/friends');
		expect(data.friends.map((f) => [f.name, f.status])).toEqual([
			['Ben', 'room'],
			['Lea', 'offline'],
			['Kai', 'hidden'],
		]);
		expect(data.friends[0]).toMatchObject({ online: true, roomId: 'global_sfw_lounge', canJoin: true, where: 'in The Lounge' });
		expect(data.friends[1].where).toMatch(/3h ago/);
		expect(data.online).toBe(1);

		// Telegram: the Friends button counts who's on, and the list says where.
		const tg = await h.telegramUser(8880021, { nickname: 'Tg' });
		await befriend(tg, ben);
		await tg.text('/start');
		const menu = tg.calls('sendMessage').flatMap((c) => c.body.reply_markup?.inline_keyboard?.flat() || []);
		expect(menu.some((b) => b.callback_data === 'view_friends' && /1 🟢/.test(b.text))).toBe(true);
		await tg.click('view_friends');
		const list = tg.calls('sendMessage').concat(tg.calls('editMessageText')).at(-1).body;
		expect(list.text).toMatch(/1 of 1 online/);
		expect(list.text).toMatch(/🟢 <b>Ben<\/b>: in The Lounge/);
		const buttons = list.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
		expect(buttons).toContain('join_lobby_global_sfw_lounge');
		expect(buttons).toContain(`friend_chat_${ben.id}`);
	});
});

describe('one-tap chat', () => {
	it('asks an online friend live; accepting starts the chat and both go back to their rooms', async () => {
		const ana = await h.webUser({ age: 24, profile: { nickname: 'Ana' } });
		const ben = await h.webUser({ age: 31, profile: { nickname: 'Ben' } });
		await befriend(ana, ben);
		await act(ana, 'join_lobby_global_sfw_lounge');
		await act(ben, 'join_lobby_global_sfw_lounge');

		const asked = await api(ana, 'POST', `/api/friends/${ben.id}/chat`);
		expect(asked.data.live).toBe(true);
		expect((await state(ana)).group_id).toBe('global_sfw_lounge'); // stays where she is meanwhile
		expect(ben.lastBot().text).toMatch(/Ana wants to chat/);
		await ben.press('fchat_ok_');
		expect(await state(ben)).toMatchObject({ state: 'in_1v1', partner_id: ana.id });
		expect(await state(ana)).toMatchObject({ state: 'in_1v1', partner_id: ben.id });

		await sleep(850); // the router ignores a second state-changing tap within 800 ms
		await act(ana, 'confirm_stop_yes');
		expect(await state(ana)).toMatchObject({ state: 'in_group', group_id: 'global_sfw_lounge' });
		expect(await state(ben)).toMatchObject({ state: 'in_group', group_id: 'global_sfw_lounge' });

		// Once an hour per friend.
		const again = await api(ana, 'POST', `/api/friends/${ben.id}/chat`);
		expect(again.data.error).toBe('cooldown');
	});

	it('"Not now" tells the asker; no answer in 2 minutes leaves an invite; offline goes to the inbox', async () => {
		const ana = await h.webUser({ age: 24, profile: { nickname: 'Ana' } });
		const ben = await h.webUser({ age: 31, profile: { nickname: 'Ben' } });
		const cy = await h.webUser({ age: 33, profile: { nickname: 'Cy' } });
		const dee = await h.webUser({ age: 35, profile: { nickname: 'Dee' } });
		for (const f of [ben, cy, dee]) await befriend(ana, f);
		await h.db.prepare('UPDATE users SET last_action_ts = ? WHERE id IN (?, ?, ?)').bind(Date.now(), ben.id, cy.id, dee.id).run(); // online

		await api(ana, 'POST', `/api/friends/${ben.id}/chat`);
		await ben.press('fchat_no_');
		expect(ana.botMessages().some((m) => /Ben can't chat right now/.test(m.text || ''))).toBe(true);

		await api(ana, 'POST', `/api/friends/${cy.id}/chat`);
		const { friendsTick } = await import('../src/core/friends.js');
		await friendsTick(h.env, h.env.BOT_TOKEN, Date.now() + 3 * 60 * 1000);
		await h.settle();
		expect(ana.botMessages().some((m) => /Cy didn't answer in time/.test(m.text || ''))).toBe(true);
		expect(cy.botMessages().some((m) => /You missed a chat request from Ana/.test(m.text || ''))).toBe(true);
		const invite = await h.db.prepare("SELECT 1 FROM inbox_messages WHERE user_id = ? AND type = 'chat_invite'").bind(cy.id).first();
		expect(invite).toBeTruthy();

		await h.db.prepare('UPDATE users SET last_action_ts = ? WHERE id = ?').bind(Date.now() - 2 * HOUR, dee.id).run();
		const off = await api(ana, 'POST', `/api/friends/${dee.id}/chat`);
		expect(off.data).toMatchObject({ live: false, message: expect.stringMatching(/isn't on right now/) });
	});
});

describe('close-friend notices', () => {
	it('tells close friends about a party: once per party, two a day, not with alerts off', async () => {
		const host = await h.webUser({ age: 30, profile: { nickname: 'Host' } });
		const close = await h.webUser({ age: 28, profile: { nickname: 'Close' } });
		const muted = await h.webUser({ age: 27, profile: { nickname: 'Muted' } });
		const stranger = await h.webUser({ age: 26 });
		await befriend(host, close);
		await befriend(host, muted);
		await h.db.prepare('UPDATE users SET friend_alerts = 0 WHERE id = ?').bind(muted.id).run();

		const { notifyPartyHosted } = await import('../src/core/friends.js');
		const meta = (n) => ({ topic: `Party ${n}`, type: 'sfw', status: 'live', isParty: true });
		expect(await notifyPartyHosted(h.env, host.id, 'party_1', meta(1))).toBe(1);
		expect(await notifyPartyHosted(h.env, host.id, 'party_1', meta(1))).toBe(0); // same party
		expect(await notifyPartyHosted(h.env, host.id, 'party_2', meta(2))).toBe(1);
		expect(await notifyPartyHosted(h.env, host.id, 'party_3', meta(3))).toBe(0); // 2 a day
		await h.settle();
		expect(close.botMessages().filter((m) => /Host is hosting/.test(m.text || ''))).toHaveLength(2);
		expect(muted.botMessages().some((m) => /is hosting/.test(m.text || ''))).toBe(false);
		expect(stranger.botMessages().some((m) => /is hosting/.test(m.text || ''))).toBe(false);
		expect(await notifyPartyHosted(h.env, host.id, 'party_4', { ...meta(4), isPrivate: true })).toBe(0);
	});

	it('sends one silent daily nudge when you have been away and close friends are on', async () => {
		const me = await h.webUser({ age: 30, profile: { nickname: 'Me' } });
		const ben = await h.webUser({ age: 31, profile: { nickname: 'Ben' } });
		await befriend(me, ben);
		await act(ben, 'join_lobby_global_sfw_lounge');
		const { nudgeTick } = await import('../src/core/friends.js');

		// You're on right now: nothing.
		expect(await nudgeTick(h.env)).toBe(0);
		await h.db.prepare("DELETE FROM cooldowns WHERE key = 'sys:friend_nudge_tick'").run();

		await h.db.prepare('UPDATE users SET last_action_ts = ? WHERE id = ?').bind(Date.now() - 13 * HOUR, me.id).run();
		expect(await nudgeTick(h.env)).toBe(1);
		await h.settle();
		const nudge = me.botMessages().find((m) => /Friends of yours are on PureTalk/.test(m.text || ''));
		expect(nudge.text).toMatch(/Ben.*Ben is in The Lounge/);

		await h.db.prepare("DELETE FROM cooldowns WHERE key = 'sys:friend_nudge_tick'").run();
		expect(await nudgeTick(h.env)).toBe(0); // once a day
	});

	it('the settings: on the web and in the Telegram profile', async () => {
		const me = await h.webUser({ age: 30 });
		const res = await api(me, 'POST', '/api/profile/update', { friendAlerts: false, hidePresence: true });
		expect(res.data.user).toMatchObject({ friendAlerts: false, hidePresence: true });
		expect((await api(me, 'GET', '/api/friends')).data.settings).toEqual({ friendAlerts: false, hidePresence: true });

		const tg = await h.telegramUser(8880031, { nickname: 'Tg' });
		await tg.click('toggle_friend_alerts');
		expect((await h.db.prepare('SELECT friend_alerts FROM users WHERE id = ?').bind(tg.id).first()).friend_alerts).toBe(0);
	});
});
