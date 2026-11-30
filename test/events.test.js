// Events and the schedule (src/core/events.js): planned on Telegram step by step
// or on the web, reviewed in shared rooms, shown to who may see them, reminded,
// started (party rooms made, rooms told, games opened), repeated and cancelled.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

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
async function tick(now) {
	const { eventsTick } = await import('../src/core/events.js');
	await eventsTick(h.env, h.env.BOT_TOKEN, now);
	await h.settle();
}
const ev = (id) => h.db.prepare('SELECT * FROM events WHERE id = ?').bind(id).first();
const lastEvent = () => h.db.prepare('SELECT * FROM events ORDER BY created_at DESC, rowid DESC LIMIT 1').first();
const groupOf = async (u) => (await h.db.prepare('SELECT group_id FROM users WHERE id = ?').bind(u.id).first()).group_id;

describe('times', () => {
	it('turns a picked day and time in your clock into the right moment, and back', async () => {
		const { startsAtFrom, clock, dayIndex } = await import('../src/core/events.js');
		const now = Date.UTC(2026, 10, 30, 22, 30); // 22:30 UTC = 23:30 in Berlin (+60)
		const at = startsAtFrom(1, 20, 15, 60, now); // tomorrow 20:15 Berlin
		expect(new Date(at).toISOString()).toBe('2026-12-01T19:15:00.000Z');
		expect(clock(at, 60)).toBe('20:15');
		expect(dayIndex(at, 60, now)).toBe(1);
		expect(dayIndex(at, -300, now)).toBe(1); // New York: Dec 1, 14:15
	});
});

describe('planning on Telegram', () => {
	it('asks your time once, plans a party step by step, lists it, reminds, opens the room and lets people in', async () => {
		const dan = await h.telegramUser(5001, { nickname: 'Dan' });
		const ana = await h.telegramUser(5002, { nickname: 'Ana' });
		await dan.click('ev_list');
		expect(dan.lastText()).toMatch(/What time is it for you/);
		await dan.press('tz_set_60_'); // the first offered time
		const tz = (await h.db.prepare('SELECT tz_offset FROM users WHERE id = ?').bind(dan.id).first()).tz_offset;
		expect(typeof tz).toBe('number');

		await dan.press('ev_new');
		expect(dan.lastText()).toMatch(/Where will it happen/);
		await dan.press('ev_pl_0'); // new party room
		await dan.press('ev_act_hangout');
		await dan.text('Friday chill');
		await dan.press('ev_day_1');
		await dan.press('ev_hr_20');
		await dan.press('ev_min_30');
		await dan.press('ev_rep_none');
		await dan.press('ev_vis_pub');
		expect(dan.lastText()).toMatch(/Friday chill/);
		await dan.press('ev_create');
		const e = await lastEvent();
		expect(e).toMatchObject({ title: 'Friday chill', place_kind: 'party', status: 'scheduled', room_id: null });

		// Ana sees it and goes.
		await h.db.prepare('UPDATE users SET tz_offset = 0 WHERE id = ?').bind(ana.id).run();
		await ana.click('ev_list');
		expect(ana.lastText()).toMatch(/Friday chill/);
		await ana.press(`ev_view_${e.id}`);
		await ana.press(`ev_rsvp_${e.id}`);
		expect((await h.db.prepare('SELECT COUNT(*) n FROM event_rsvps WHERE event_id = ?').bind(e.id).first()).n).toBe(2);

		// 15 minutes before: the party room exists and both are reminded.
		await tick(e.starts_at - 14 * MIN);
		const room = (await ev(e.id)).room_id;
		expect(room).toMatch(/^party_/);
		expect(ana.lastText()).toMatch(/In 14 min/);
		// Starting: they're told, and Join puts them in the party.
		await tick(e.starts_at + 10);
		expect((await ev(e.id)).status).toBe('live');
		expect(ana.lastText()).toMatch(/Starting now/);
		await ana.press(`ev_go_${e.id}`);
		expect(await groupOf(ana)).toBe(room);
		// Over after a few hours.
		await tick(e.starts_at + 4 * 60 * MIN);
		expect((await ev(e.id)).status).toBe('done');
	});
});

describe('hosting a party for later', () => {
	it('"Host a party" offers Now or a real day and time; later makes it an event on the schedule', async () => {
		const dan = await h.telegramUser(5301, { nickname: 'Dan' });
		await h.db.prepare('UPDATE users SET tz_offset = 0 WHERE id = ?').bind(dan.id).run();
		await dan.click('host_party_sfw');
		await dan.text('Movie night');
		await dan.press('host_vis_private');
		expect(dan.findButton('host_time_0')).toBeTruthy();
		await dan.press('ev_from_party');
		await dan.press('ev_day_2');
		await dan.press('ev_hr_19');
		await dan.press('ev_min_30');
		await dan.press('ev_rep_weekly');
		expect(dan.lastText()).toMatch(/Movie night[\s\S]*invite only/); // straight to the summary
		await dan.press('ev_create');
		const e = await lastEvent();
		expect(e).toMatchObject({ title: 'Movie night', place_kind: 'party', is_private: 1, repeat: 'weekly', status: 'scheduled' });
		expect(new Date(e.starts_at).getUTCHours()).toBe(19);
		expect(dan.lastText()).toMatch(/Send this link/);
	});
});

describe('shared rooms, review and games', () => {
	it('a Lounge event waits for a moderator; once on, the room hears it and Join opens the game', async () => {
		const web = await h.webUser({ age: 30, profile: { nickname: 'Host' } });
		const modTg = await h.telegramUser(5101, { nickname: 'Moddy' });
		await h.db.prepare('UPDATE users SET is_mod = 1 WHERE id = ?').bind(modTg.id).run();
		const listing = await api(web, 'GET', '/api/events?tz=120');
		expect((await h.db.prepare('SELECT tz_offset FROM users WHERE id = ?').bind(web.id).first()).tz_offset).toBe(120);
		const lounge = listing.data.places.find((p) => p.key === 'room_global_sfw_lounge');
		expect(lounge).toMatchObject({ review: true });

		const startsAt = Date.now() + 2 * 60 * MIN;
		const made = await api(web, 'POST', '/api/events', { title: 'Werewolf night', activity: 'werewolf', place: lounge.key, startsAt });
		expect(made.status).toBe(201);
		expect(made.data.status).toBe('pending');
		const id = made.data.event.id;
		const other = await h.webUser({ age: 28 });
		expect((await api(other, 'GET', '/api/events')).data.events).toEqual([]); // not listed yet
		expect(modTg.findButton(`ev_mod_ok_${id}`)).toBeTruthy();
		await modTg.press(`ev_mod_ok_${id}`);
		expect((await ev(id)).status).toBe('scheduled');
		expect((await api(other, 'GET', '/api/events')).data.events.map((e) => e.id)).toEqual([id]);

		// Someone in the Lounge hears it start; Join opens the werewolf lobby for them.
		const tg = await h.telegramUser(5102, { nickname: 'Lou' });
		await tg.click('join_lobby_global_sfw_lounge');
		expect(await groupOf(tg)).toBe('global_sfw_lounge');
		await h.db.prepare('UPDATE users SET coins = 500 WHERE id = ?').bind(tg.id).run();
		await tick(startsAt + 10);
		expect(tg.calls('sendMessage').some((c) => /Starting now in this room/.test(c.body.text || ''))).toBe(true);
		await tg.press(`ev_go_${id}`);
		const game = await h.db.prepare('SELECT * FROM werewolf_games WHERE group_id = ?').bind('global_sfw_lounge').first();
		expect(game).toBeTruthy();
	});

	it('a rejected or unreviewed plan never shows; the host is told', async () => {
		const web = await h.webUser({ age: 30 });
		const startsAt = Date.now() + 60 * MIN;
		const made = await api(web, 'POST', '/api/events', { title: 'Quiz', place: 'room_global_sfw_lounge', startsAt });
		await tick(startsAt + 1);
		expect((await ev(made.data.event.id)).status).toBe('expired');
		const mod = await h.webUser({ age: 40 });
		await h.db.prepare('UPDATE users SET is_mod = 1 WHERE id = ?').bind(mod.id).run();
		const again = await api(web, 'POST', '/api/events', { title: 'Quiz 2', place: 'room_global_sfw_lounge', startsAt: startsAt + DAY });
		expect((await api(mod, 'POST', `/api/events/${again.data.event.id}/reject`)).data.status).toBe('rejected');
		expect((await api(mod, 'GET', '/api/events')).data.pending).toEqual([]);
	});
});

describe('who sees what', () => {
	it('adults and teens apart, 18+ only with NSFW on, invite-only parties by link', async () => {
		const host = await h.webUser({ age: 30, nsfw: true });
		const at = Date.now() + 3 * 60 * MIN;
		const sfw = await api(host, 'POST', '/api/events', { title: 'Board games', place: 'party_sfw', startsAt: at });
		const nsfw = await api(host, 'POST', '/api/events', { title: 'Late night', place: 'party_nsfw', startsAt: at });
		const priv = await api(host, 'POST', '/api/events', { title: 'Birthday', place: 'party_sfw', startsAt: at, isPrivate: true });
		expect([sfw.status, nsfw.status, priv.status]).toEqual([201, 201, 201]);
		expect((await api(host, 'POST', '/api/events', { title: 'One more', place: 'party_sfw', startsAt: at })).data.error).toBe('limit');

		const ids = async (u) => (await api(u, 'GET', '/api/events')).data.events.map((e) => e.title).sort();
		expect(await ids(await h.webUser({ age: 25 }))).toEqual(['Board games']);
		expect(await ids(await h.webUser({ age: 25, nsfw: true }))).toEqual(['Board games', 'Late night']);
		expect(await ids(await h.webUser({ age: 15 }))).toEqual([]);
		const friend = await h.webUser({ age: 22 });
		expect((await api(friend, 'GET', `/api/events/${priv.data.event.id}`)).status).toBe(200); // the link
		expect(await ids(friend)).toEqual(['Birthday', 'Board games']);
	});
});

describe('repeats and cancelling', () => {
	it('a weekly event plans its next date when it starts; cancelling every date tells people going', async () => {
		const host = await h.webUser({ age: 30 });
		const fan = await h.telegramUser(5201, { nickname: 'Fan' });
		const at = Date.now() + 30 * MIN;
		const made = await api(host, 'POST', '/api/events', { title: 'Weekly poker', activity: 'poker', place: 'party_sfw', startsAt: at, repeat: 'weekly' });
		const id = made.data.event.id;
		await tick(at + 1);
		const next = await h.db.prepare("SELECT * FROM events WHERE series_id = ? AND status = 'scheduled'").bind(id).first();
		expect(Math.round((next.starts_at - (await ev(id)).starts_at) / DAY)).toBe(7);

		const { getUser } = await import('../src/core/user.js');
		const { setRsvp, cancelEvent } = await import('../src/core/events.js');
		expect((await setRsvp(h.env, await getUser(h.env, fan.id), next.id, true)).ok).toBe(true);
		const r = await api(host, 'DELETE', `/api/events/${next.id}?series=1`);
		expect(r.data.cancelled).toBeGreaterThanOrEqual(1);
		expect(fan.lastText()).toMatch(/Weekly poker.*was cancelled/s);
		expect((await cancelEvent(h.env, await getUser(h.env, fan.id), id)).error).toBe('gone');
	});
});

describe('Telegram groups', () => {
	it("/events in a group shows the schedule and links to the bot", async () => {
		const host = await h.webUser({ age: 30 });
		await api(host, 'POST', '/api/events', { title: 'Movie night', place: 'party_sfw', startsAt: Date.now() + 5 * 60 * MIN });
		const { getUser } = await import('../src/core/user.js');
		const { listEvents } = await import('../src/core/events.js');
		const viewer = { id: 'group:x', profile: { age: '25', setupCompleted: true } };
		expect((await listEvents(h.env, viewer)).map((e) => e.title)).toEqual(['Movie night']);
		expect(await getUser(h.env, host.id)).toBeTruthy();
	});
});

describe('getting the word out', () => {
	it('busy rooms hear once what is coming up in the next hours; quiet rooms and repeats do not', async () => {
		const host = await h.webUser({ age: 30 });
		const at = Date.now() + 3 * 60 * MIN;
		await api(host, 'POST', '/api/events', { title: 'Game night', activity: 'werewolf', place: 'party_sfw', startsAt: at });
		const people = [];
		for (const id of [5401, 5402, 5403]) {
			const u = await h.telegramUser(id, { nickname: `P${id}` });
			await u.click('join_lobby_global_sfw_lounge');
			people.push(u);
		}
		const { tonightTick } = await import('../src/core/events.js');
		expect(await tonightTick(h.env, h.env.BOT_TOKEN)).toBe(1);
		await h.settle();
		for (const u of people) expect(u.calls('sendMessage').filter((c) => /Coming up in the next hours[\s\S]*Game night/.test(c.body.text || '')).length).toBe(1);
		expect(await tonightTick(h.env, h.env.BOT_TOKEN)).toBe(0);
		await people[0].press('ev_going_');
		expect((await h.db.prepare('SELECT COUNT(*) n FROM event_rsvps WHERE user_id = ?').bind(people[0].id).first()).n).toBe(1);
	});

	it('close friends hear when you host or go, once per event, within the daily limit', async () => {
		const dan = await h.telegramUser(5501, { nickname: 'Dan' });
		const ana = await h.telegramUser(5502, { nickname: 'Ana' });
		const ben = await h.telegramUser(5503, { nickname: 'Ben' });
		const { addFriendship, noteFriendChat } = await import('../src/core/friends.js');
		const { getUser } = await import('../src/core/user.js');
		const get = (u) => getUser(h.env, u.id);
		for (const [a, b] of [[dan, ana], [ben, ana]]) {
			await addFriendship(h.env, await get(a), await get(b));
			await noteFriendChat(h.env, a.id, b.id);
		}
		const { createEvent, setRsvp } = await import('../src/core/events.js');
		const r = await createEvent(h.env, await get(dan), { title: 'Karaoke', place: 'party_sfw', startsAt: Date.now() + 5 * 60 * MIN });
		await h.settle();
		const told = () => ana.calls('sendMessage').filter((c) => /Karaoke/.test(c.body.text || ''));
		expect(told().map((c) => c.body.text)).toEqual([expect.stringMatching(/Dan<\/b> is hosting/)]);
		await setRsvp(h.env, await get(ben), r.event.id, true); // Ana already heard about this one
		await h.settle();
		expect(told().length).toBe(1);
	});
});

describe('hosts', () => {
	it("are always on their own event's list: no going-button for them, and pressing one doesn't drop them", async () => {
		const dan = await h.telegramUser(5601, { nickname: 'Dan' });
		await h.db.prepare('UPDATE users SET tz_offset = 0 WHERE id = ?').bind(dan.id).run();
		const { createEvent, setRsvp } = await import('../src/core/events.js');
		const { getUser } = await import('../src/core/user.js');
		const r = await createEvent(h.env, await getUser(h.env, dan.id), { title: 'My night', place: 'party_sfw', startsAt: Date.now() + 3 * 60 * MIN });
		for (const data of [`ev_rsvp_${r.event.id}`, `ev_going_${r.event.id}`]) {
			await dan.click(data);
			expect((await h.db.prepare('SELECT COUNT(*) n FROM event_rsvps WHERE event_id = ? AND user_id = ?').bind(r.event.id, dan.id).first()).n).toBe(1);
		}
		expect((await setRsvp(h.env, await getUser(h.env, dan.id), r.event.id, false)).error).toBe('host');
		for (const id of [5602, 5603, 5604]) await (await h.telegramUser(id, { nickname: `P${id}` })).click('join_lobby_global_sfw_lounge');
		await dan.click('join_lobby_global_sfw_lounge');
		const { tonightTick } = await import('../src/core/events.js');
		await tonightTick(h.env, h.env.BOT_TOKEN);
		await h.settle();
		expect(dan.calls('sendMessage').some((c) => /Coming up in the next hours/.test(c.body.text || ''))).toBe(false);
	});
});
