// Spending coins (core/shop.js, core/wallet.js): Premium for coins (once a
// month), monthly style, the match boost, tips, event prizes and featuring,
// the web shop, and bots charging and paying people without making coins.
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
const coins = async (id) => (await h.db.prepare('SELECT coins FROM users WHERE id = ?').bind(id).first()).coins;
const setCoins = (id, n) => h.db.prepare('UPDATE users SET coins = ? WHERE id = ?').bind(n, id).run();
const lastAnswer = () => h.telegram.calls.filter((c) => c.method === 'answerCallbackQuery').at(-1)?.body.text || '';
const wait = () => new Promise((r) => setTimeout(r, 850));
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

describe('the shop', () => {
	it('sells 7 days of Premium for 5,000 coins, once a month; not enough coins changes nothing', async () => {
		const ana = await h.telegramUser(8001, { nickname: 'Ana' });
		await setCoins(ana.id, 4000);
		await ana.click('shopx_buy_premium_coins');
		expect(lastAnswer()).toMatch(/5000/);
		expect(await coins(ana.id)).toBe(4000);
		await setCoins(ana.id, 6000);
		await ana.click('shopx_buy_premium_coins');
		const u = await h.db.prepare('SELECT coins, is_premium, premium_until FROM users WHERE id = ?').bind(ana.id).first();
		expect(u.coins).toBe(1000);
		expect(u.is_premium).toBe(1);
		expect(Math.round((u.premium_until - Date.now()) / (24 * 60 * MIN))).toBe(7);
		await setCoins(ana.id, 9000);
		await ana.click('shopx_buy_premium_coins');
		expect(lastAnswer()).toMatch(/again in 30 day/);
		expect(await coins(ana.id)).toBe(9000);
	});

	it('monthly style shows in rooms: a flair before your name and your own entrance line', async () => {
		const ana = await h.telegramUser(8101, { nickname: 'Ana' });
		const ben = await h.telegramUser(8102, { nickname: 'Ben' });
		await setCoins(ana.id, 1000);
		await ana.click('shopx_buy_flair:🦊');
		await ana.click('shopx_buy_entry:entry_royal');
		expect(await coins(ana.id)).toBe(300);
		await ben.click('join_lobby_global_sfw_lounge');
		await wait();
		await ana.click('join_lobby_global_sfw_lounge');
		expect(ben.lastText()).toMatch(/All rise for <b>.*Ana/);
		await wait();
		await ana.text('hello');
		expect(ben.lastText()).toMatch(/🦊 <b>Ana<\/b>: hello/);
	});

	it('the match boost really puts you first for 30 minutes', async () => {
		const ana = await h.telegramUser(8201, { nickname: 'Ana' });
		await setCoins(ana.id, 100);
		await ana.click('shopx_buy_boost_priority');
		const u = await h.db.prepare('SELECT coins, boost_until FROM users WHERE id = ?').bind(ana.id).first();
		expect(u.coins).toBe(60);
		expect(Math.round((u.boost_until - Date.now()) / MIN)).toBe(30);
	});

	it('on the web: the catalog, coin purchases, and Stars purchases pointing to the admin', async () => {
		const web = await h.webUser({ age: 30 });
		await setCoins(web.id, 1000);
		const shop = await api(web, 'GET', '/api/shop');
		expect(shop.data.sections.map((s) => s.id)).toEqual(['premium', 'style', 'noticed', 'titles', 'generous', 'coins']);
		expect((await api(web, 'POST', '/api/shop/buy', { item: 'title_t_hot' })).data.coins).toBe(800);
		const stars = await api(web, 'POST', '/api/shop/buy', { item: 'stars_premium_30' });
		expect(stars.status).toBe(402);
		expect(stars.data.message).toMatch(/Contact the admin/);
	});
});

describe('tips', () => {
	it('move coins from one person to another; 10% is destroyed; nobody can tip more than they have', async () => {
		const ana = await h.telegramUser(8301, { nickname: 'Ana' });
		const ben = await h.telegramUser(8302, { nickname: 'Ben' });
		await setCoins(ana.id, 150);
		await setCoins(ben.id, 0);
		const benAlias = (await h.db.prepare('SELECT bot_id FROM users WHERE id = ?').bind(ben.id).first()).bot_id;
		await ana.click(`tip_send_${benAlias}:100`);
		expect([await coins(ana.id), await coins(ben.id)]).toEqual([50, 90]);
		expect(ben.lastText()).toMatch(/Ana<\/b> tipped you <b>90 🪙/);
		await ana.click(`tip_send_${benAlias}:100`);
		expect([await coins(ana.id), await coins(ben.id)]).toEqual([50, 90]);
	});
});

describe('event prizes and featuring', () => {
	it('the host puts up a prize (held), gives it to someone who came, or gets it back if cancelled', async () => {
		const host = await h.telegramUser(8401, { nickname: 'Host' });
		const fan = await h.telegramUser(8402, { nickname: 'Fan' });
		await setCoins(host.id, 1000);
		const { getUser } = await import('../src/core/user.js');
		const ev = await import('../src/core/events.js');
		const made = await ev.createEvent(h.env, await getUser(h.env, host.id), { title: 'Quiz night', place: 'party_sfw', startsAt: Date.now() + 30 * MIN });
		const id = made.event.id;
		await host.click(`ev_prizeadd_${id}:250`);
		expect(await coins(host.id)).toBe(750);
		await ev.setRsvp(h.env, await getUser(h.env, fan.id), id, true);
		await host.click(`ev_prizeto_${id}:0`);
		expect(lastAnswer()).toMatch(/once the event has started/);
		await ev.eventsTick(h.env, h.env.BOT_TOKEN, Date.now() + 31 * MIN);
		const fanBefore = await coins(fan.id);
		await host.click(`ev_prizeto_${id}:0`);
		await host.click(`ev_prizeto_${id}:0`); // twice: only once
		expect(await coins(fan.id)).toBe(fanBefore + 250);
		expect((await h.db.prepare('SELECT prize_status, prize_winner FROM events WHERE id = ?').bind(id).first())).toEqual({ prize_status: 'given', prize_winner: fan.id });
		expect(fan.lastText()).toMatch(/You won the <b>250 🪙/);

		const other = await ev.createEvent(h.env, await getUser(h.env, host.id), { title: 'Later', place: 'party_sfw', startsAt: Date.now() + 60 * MIN });
		await host.click(`ev_prizeadd_${other.event.id}:100`);
		expect(await coins(host.id)).toBe(650);
		await ev.cancelEvent(h.env, await getUser(h.env, host.id), other.event.id);
		expect(await coins(host.id)).toBe(750);
	});

	it('featuring costs 300 once, puts it on top and tells the big rooms', async () => {
		const host = await h.telegramUser(8501, { nickname: 'Host' });
		const lou = await h.telegramUser(8502, { nickname: 'Lou' });
		await lou.click('join_lobby_global_sfw_lounge');
		await setCoins(host.id, 500);
		const { getUser } = await import('../src/core/user.js');
		const ev = await import('../src/core/events.js');
		const made = await ev.createEvent(h.env, await getUser(h.env, host.id), { title: 'Big party', place: 'party_sfw', startsAt: Date.now() + 60 * MIN });
		await host.click(`ev_feat_${made.event.id}`);
		await host.click(`ev_feat_${made.event.id}`);
		expect(await coins(host.id)).toBe(200);
		expect(lou.calls('sendMessage').filter((c) => /Featured event:.*Big party/.test(c.body.text || '')).length).toBe(1);
	});
});

describe('bots and coins', () => {
	async function setup() {
		const owner = await h.telegramUser(8601, { nickname: 'Owner' });
		const player = await h.telegramUser(8602, { nickname: 'Player' });
		const { createBot } = await import('../src/platform/bots/index.js');
		const bot = await createBot(h.env, { name: 'Casino', ownerId: owner.id });
		const events = [];
		h.hub.add(bot.userId, { send: (s) => events.push(JSON.parse(s)) });
		const { handleWebFrame } = await import('../src/platform/web/inbound.js');
		const frame = async (f) => {
			const replies = [];
			await handleWebFrame(h.env, bot.userId, f, h.ctx, (e) => replies.push(e));
			await h.settle();
			return replies;
		};
		await frame({ type: 'action', data: 'join_lobby_global_sfw_lounge' });
		await player.click('join_lobby_global_sfw_lounge');
		await owner.text('/mybots'); // today's daily bonus first, so balances below are exact
		await wait();
		await player.text('hi');
		await setCoins(owner.id, 1000);
		await setCoins(player.id, 100);
		return { owner, player, botId: bot.userId, events, frame };
	}
	const heard = (events, text) => events.filter((e) => e.type === 'message' && e.message.meta?.kind === 'relay' && (e.message.meta.text || '').includes(text)).at(-1)?.message;

	it('a bot charges someone only if they tap Pay, pays from its own wallet only, and its owner funds and withdraws', async () => {
		const { owner, player, botId, events, frame } = await setup();
		expect((await frame({ type: 'wallet' }))[0]).toMatchObject({ type: 'wallet', coins: 0 });

		await owner.text(`/botfund ${botId} 200`);
		expect([await coins(owner.id), await coins(botId)]).toEqual([800, 200]);

		await wait();
		await player.text('!play');
		const msg = heard(events, '!play');
		expect(msg).toBeTruthy();
		const charged = await frame({ type: 'charge', message_id: msg.message_id, amount: 30, reason: 'entry' });
		expect(charged[0].type).toBe('charge_ok');
		expect(await coins(player.id)).toBe(100); // nothing moves until they agree
		expect(player.lastText()).toMatch(/Casino.*asks you for <b>30 🪙<\/b>: <i>entry/s);
		await player.press('creq_pay_');
		await player.click(player.findButton('creq_pay_')?.callback_data || 'creq_pay_x'); // a second tap pays nothing
		expect([await coins(player.id), await coins(botId)]).toEqual([70, 230]);
		expect(events.some((e) => e.type === 'payment' && e.status === 'paid' && e.amount === 30)).toBe(true);

		expect((await frame({ type: 'pay', message_id: msg.message_id, amount: 500 }))[0]).toMatchObject({ type: 'error', error: 'coins' });
		expect((await frame({ type: 'pay', message_id: msg.message_id, amount: 50, reason: 'you won' }))[0]).toMatchObject({ type: 'pay_ok', coins: 180 });
		expect(await coins(player.id)).toBe(120);
		expect((await frame({ type: 'pay', message_id: 999999, amount: 1 }))[0].error).toBe('unknown_message');

		// A quick bot pays before the server has noted who wrote the message: it waits for the note.
		const note = await h.db.prepare('SELECT * FROM bot_senders WHERE bot_id = ? AND msg_id = ?').bind(botId, msg.message_id).first();
		await h.db.prepare('DELETE FROM bot_senders WHERE bot_id = ? AND msg_id = ?').bind(botId, msg.message_id).run();
		setTimeout(() => {
			h.db.prepare('INSERT INTO bot_senders (bot_id, msg_id, user_id, room_id, created_at) VALUES (?, ?, ?, ?, ?)')
				.bind(note.bot_id, note.msg_id, note.user_id, note.room_id, note.created_at)
				.run();
		}, 200);
		expect((await frame({ type: 'pay', message_id: msg.message_id, amount: 10 }))[0]).toMatchObject({ type: 'pay_ok', coins: 170 });
		expect(await coins(player.id)).toBe(130);

		await owner.text(`/botwithdraw ${botId} 170`);
		expect([await coins(owner.id), await coins(botId)]).toEqual([970, 0]);
		await player.text(`/botwithdraw ${botId} 1`);
		expect(player.lastText()).toMatch(/isn't one of your bots/);
	});

	it('bots get no free coins and cannot play the house games; people cannot use the bot frames', async () => {
		const { botId, frame, player } = await setup();
		const { getUser, applyDailyStreak } = await import('../src/core/user.js');
		await applyDailyStreak(h.env, botId, await getUser(h.env, botId), h.env.BOT_TOKEN);
		expect(await coins(botId)).toBe(0);
		await setCoins(botId, 100);
		await wait();
		await frame({ type: 'callback', message_id: 0, data: 'throw_dice_dice' });
		expect(await coins(botId)).toBe(100);
		const { handleWebFrame } = await import('../src/platform/web/inbound.js');
		const replies = [];
		await handleWebFrame(h.env, player.id, { type: 'pay', message_id: 1, amount: 5 }, h.ctx, (e) => replies.push(e));
		expect(replies[0]).toMatchObject({ type: 'error', error: 'bots_only' });
	});
});
