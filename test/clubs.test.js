// Clubs (src/core/clubs.js): opened by settled accounts, a free first visit,
// tickets split 80/20 into the treasury, owners withdraw, only owners manage,
// weekly prizes for the busiest clubs.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

const DAY = 24 * 3600 * 1000;
const coins = async (u) => (await h.db.prepare('SELECT coins FROM users WHERE id = ?').bind(u.id).first()).coins;
const setCoins = (u, n) => h.db.prepare('UPDATE users SET coins = ? WHERE id = ?').bind(n, u.id).run();
const age = (u, days) => h.db.prepare('UPDATE users SET created_at = ? WHERE id = ?').bind(Date.now() - days * DAY, u.id).run();
const clubOf = (ownerId) => h.db.prepare('SELECT * FROM clubs WHERE owner_id = ?').bind(ownerId).first();
const groupOf = async (u) => (await h.db.prepare('SELECT group_id FROM users WHERE id = ?').bind(u.id).first()).group_id;
const lastAnswer = () => h.telegram.calls.filter((c) => c.method === 'answerCallbackQuery').at(-1)?.body.text || '';

async function room(id, hostId, type) {
	const { saveRoom } = await import('../src/lib/db.js');
	await saveRoom(h.env, id, { createdAt: Date.now(), hostId, type, topic: id, status: 'live', lastActivityTs: Date.now() });
}

async function openClub(owner, name = 'Night Owls') {
	await age(owner, 10);
	await setCoins(owner, 1000);
	await owner.click('club_create_init');
	await owner.text(name);
	return clubOf(owner.id);
}

describe('opening a club', () => {
	it('needs a week-old account and 200 coins; the owner is the account, not the Telegram id', async () => {
		const ana = await h.telegramUser(6001, { nickname: 'Ana' });
		await setCoins(ana, 1000);
		await ana.click('club_create_init');
		expect(lastAnswer()).toMatch(/a week old/);
		const club = await openClub(ana);
		expect(club).toMatchObject({ title: 'Night Owls', owner_id: ana.id });
		expect((await h.db.prepare("SELECT amount FROM user_transactions WHERE user_id = ? AND type LIKE 'club_establishment_%'").bind(ana.id).first())?.amount).toBe(-200);
		expect(await groupOf(ana)).toBe(club.id);
	});
});

describe('getting in and paying', () => {
	it('one free visit, then a ticket: 80% to the treasury, the owner is told and withdraws it', async () => {
		const owner = await h.telegramUser(6101, { nickname: 'Owner' });
		const club = await openClub(owner);
		await h.db.prepare('UPDATE clubs SET price_day = 50 WHERE id = ?').bind(club.id).run();
		const guest = await h.telegramUser(6102, { nickname: 'Guest' });
		await setCoins(guest, 100);

		await guest.click(`club_join_select_${club.id}`);
		await guest.press(`club_trial_${club.id}`);
		expect(await groupOf(guest)).toBe(club.id);
		await guest.click('force_stop');
		await guest.click(`club_trial_${club.id}`);
		expect(lastAnswer()).toMatch(/already had your free visit/);

		await guest.click(`club_buy_${club.id}_day`);
		expect(await coins(guest)).toBe(50);
		expect((await clubOf(owner.id)).balance).toBe(40);
		expect(owner.calls('sendMessage').some((c) => /ticket to <b>Night Owls<\/b>: <b>\+40 🪙/.test(c.body.text || ''))).toBe(true);

		const before = await coins(owner);
		await owner.click(`club_withdraw_${club.id}`);
		await owner.text('30');
		expect((await clubOf(owner.id)).balance).toBe(10);
		expect(await coins(owner)).toBe(before + 30);
	});

	it('only the owner manages: panel, prices and withdrawals are refused to anyone else', async () => {
		const owner = await h.telegramUser(6201, { nickname: 'Owner' });
		const club = await openClub(owner);
		await h.db.prepare('UPDATE clubs SET balance = 500 WHERE id = ?').bind(club.id).run();
		const thief = await h.telegramUser(6202, { nickname: 'Thief' });
		for (const data of [`manage_club_${club.id}`, `club_withdraw_${club.id}`, `club_prompt_price_${club.id}_day`, `club_dissolve_do_${club.id}`]) {
			await thief.click(data);
				expect(lastAnswer()).toMatch(/Only the club owner/);
		}
		await h.db.prepare("UPDATE users SET awaiting_input = ? WHERE id = ?").bind(`club_withdraw_amount:${club.id}`, thief.id).run();
		await thief.text('500');
		expect((await clubOf(owner.id)).balance).toBe(500);
		expect(thief.lastText()).toMatch(/Only the club owner/);
	});

	it('older clubs stored the Telegram id as owner: still theirs', async () => {
		const owner = await h.telegramUser(6301, { nickname: 'Old' });
		await h.db.prepare("INSERT INTO clubs (id, owner_id, title, balance, created_at) VALUES ('club_1_old', '6301', 'Old Club', 0, ?)").bind(Date.now()).run();
		await room('club_1_old', '6301', 'sfw');
		await owner.click('manage_club_club_1_old');
		expect(owner.lastText()).toMatch(/Old Club<\/b>: your club/);
	});
});

describe('the directory', () => {
	it('shows 18+ clubs only to adults with NSFW on, with the free visit and the weekly ranking', async () => {
		const owner = await h.telegramUser(6401, { nickname: 'Owner' });
		const club = await openClub(owner, 'Chill Club');
		await h.db.prepare("INSERT INTO clubs (id, owner_id, title, balance, created_at) VALUES ('club_2_x', ?, 'Spicy', 0, ?)").bind(owner.id, Date.now()).run();
		await room('club_2_x', owner.id, 'nsfw');
		const { weekOf } = await import('../src/core/clubs.js');
		for (const u of ['a', 'b', 'c']) await h.db.prepare('INSERT INTO club_activity (club_id, user_id, week, messages) VALUES (?, ?, ?, 5)').bind(club.id, `u-${u}`, weekOf()).run();

		const teen = await h.telegramUser(6402, { nickname: 'Teen', age: '15' });
		await teen.click('view_clubs_board');
		expect(teen.lastText()).toMatch(/Chill Club/);
		expect(teen.lastText()).not.toMatch(/Spicy/);
		expect(teen.lastText()).toMatch(/This week[\s\S]*Chill Club · 3 active · 1000/);
		expect(teen.lastText()).toMatch(/free first visit/);
		const adult = await h.telegramUser(6403, { nickname: 'Adult', nsfwEnabled: true });
		await adult.click('view_clubs_board');
		expect(adult.lastText()).toMatch(/Spicy<\/b> 🔞/);
	});
});

describe('weekly prizes', () => {
	it('on Monday the busiest clubs of last week get prizes once; the owner and bots do not count', async () => {
		const o1 = await h.telegramUser(6501, { nickname: 'One' });
		const o2 = await h.telegramUser(6502, { nickname: 'Two' });
		const c1 = await openClub(o1, 'Busy');
		const c2 = await openClub(o2, 'Quiet');
		const { weekOf, weekStart, clubRewardsTick } = await import('../src/core/clubs.js');
		const last = weekOf() - 1;
		const add = (club, user, n) => h.db.prepare('INSERT INTO club_activity (club_id, user_id, week, messages) VALUES (?, ?, ?, ?)').bind(club, user, last, n).run();
		for (const u of ['p1', 'p2', 'p3', 'p4']) await add(c1.id, u, 10);
		await add(c1.id, o1.id, 500); // the owner doesn't count
		for (const u of ['p1', 'p2']) await add(c2.id, u, 10); // 2 people: too few for a prize
		await add(c2.id, 'p9', 1); // fewer than 3 messages isn't "active"

		const paid = await clubRewardsTick(h.env, h.env.BOT_TOKEN, weekStart(weekOf()) + 60000);
		await h.settle();
		expect(paid.map((p) => [p.title, p.score, p.amount])).toEqual([['Busy', 4, 1000]]);
		expect((await clubOf(o1.id)).balance).toBe(1000);
		expect((await clubOf(o2.id)).balance).toBe(0);
		expect(o1.calls('sendMessage').some((c) => /came 🥇/.test(c.body.text || ''))).toBe(true);
		expect(await clubRewardsTick(h.env, h.env.BOT_TOKEN, weekStart(weekOf()) + 120000)).toEqual([]);
		expect((await clubOf(o1.id)).balance).toBe(1000);
	});
});
