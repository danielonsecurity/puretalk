// Games work for web users and in rooms that mix Telegram and web players.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness, BOT_TOKEN } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

async function makeLounge(id = 'game_lounge') {
	const { saveRoom } = await import('../src/lib/db.js');
	await saveRoom(h.env, id, { id, type: 'sfw', topic: 'Games', status: 'live', isLobby: true, lastActivityTs: Date.now(), createdAt: Date.now() });
	return id;
}

async function joinLounge(roomId, chatId) {
	const { handleGroupPayload } = await import('../src/handlers/message.js');
	const { getUser } = await import('../src/core/user.js');
	await handleGroupPayload(roomId, chatId, await getUser(h.env, chatId), h.env, BOT_TOKEN, h.ctx);
	await h.settle();
}

async function setCoins(id, coins) {
	await h.db.prepare('UPDATE users SET coins = ? WHERE id = ?').bind(coins, id).run();
}

describe('arcade', () => {
	it('rolls a real dice message for a web player and shares it with Telegram lounge members', async () => {
		const room = await makeLounge();
		const tg = await h.telegramUser(6660001);
		const web = await h.webUser();
		await joinLounge(room, tg.tgId);
		await joinLounge(room, web.id);
		await setCoins(web.id, 1000);
		h.telegram.reset();
		web.clear();

		const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
		await dispatchCallback(h.env, web.id, 'throw_dice_dice');
		await h.settle();

		const dice = web.botMessages().find((m) => m.dice);
		expect(dice).toBeTruthy();
		expect(dice.dice.emoji).toBe('🎲');
		expect(dice.dice.value).toBeGreaterThanOrEqual(1);

		const wager = await h.db.prepare("SELECT amount FROM user_transactions WHERE user_id = ? AND type = 'arcade_wager_dice'").bind(web.id).first();
		expect(wager.amount).toBeLessThan(0);

		// The Telegram member sees the outcome and the roll (as text: Telegram can't replay a fixed dice value).
		const texts = tg.calls('sendMessage').map((c) => c.body.text);
		expect(texts.some((t) => t.includes(String(dice.dice.value)))).toBe(true);
		expect(tg.calls('sendDice')).toHaveLength(0);
	});
});

describe('werewolf', () => {
	it('runs a lobby with Telegram and web players and hands out roles to everyone', async () => {
		const room = await makeLounge('ww_lounge');
		const tg1 = await h.telegramUser(6660011);
		const tg2 = await h.telegramUser(6660012);
		const web1 = await h.webUser();
		const web2 = await h.webUser();
		for (const id of [tg1.tgId, tg2.tgId, web1.id, web2.id]) await joinLounge(room, id);
		for (const u of [tg1, tg2, web1, web2]) await setCoins(u.id, 1000);

		const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
		await dispatchCallback(h.env, web1.id, `ww_init_sfw_${room}`);
		await h.settle();

		// Everyone got a lobby card with a join button.
		const webJoin = web2.findButton(`ww_join_${room}`);
		expect(webJoin).toBeTruthy();
		expect(tg1.calls().some((c) => JSON.stringify(c.body.reply_markup || {}).includes(`ww_join_${room}`))).toBe(true);

		await web2.click(webJoin.message.message_id, `ww_join_${room}`);
		await tg1.click(`ww_join_${room}`);
		await tg2.click(`ww_join_${room}`);
		const hostJoin = web1.findButton(`ww_join_${room}`);
		if (hostJoin) await web1.click(hostJoin.message.message_id, `ww_join_${room}`);

		const { getWwGame } = await import('../src/games/werewolf.js');
		let game = await getWwGame(h.db, room);
		expect(game.lobbyPlayers.length).toBe(4);

		// Web clients see the lobby card edited in place as players join.
		const card = web2.messages().find((m) => m.message_id === webJoin.message.message_id);
		expect(card.rev).toBeGreaterThan(webJoin.message.rev);

		web1.clear();
		web2.clear();
		await dispatchCallback(h.env, web1.id, `ww_start_${room}`);
		await h.settle();

		game = await getWwGame(h.db, room);
		expect(game.status).toBe('playing');

		// Each web player received their secret role privately.
		for (const w of [web1, web2]) {
			expect(w.botMessages().length).toBeGreaterThan(0);
		}
		const roles = Object.values(game.players).map((p) => p.role);
		expect(roles).toContain('werewolf');

		// Night action buttons work from whichever platform the wolf is on.
		const wolfId = Object.keys(game.players).find((id) => game.players[id].role === 'werewolf');
		const webWolf = [web1, web2].find((w) => w.id === wolfId);
		const tgWolf = [tg1, tg2].find((u) => u.id === wolfId);
		if (webWolf) {
			const { message, button } = webWolf.findButton('ww_kill_');
			await webWolf.click(message.message_id, button.callback_data);
		} else {
			const call = tgWolf.calls().find((c) => JSON.stringify(c.body.reply_markup || {}).includes('ww_kill_'));
			const button = call.body.reply_markup.inline_keyboard.flat().find((b) => b.callback_data?.startsWith('ww_kill_'));
			await tgWolf.click(button.callback_data, call.result.message_id);
		}
		const { results } = await h.db.prepare('SELECT * FROM werewolf_actions WHERE group_id = ?').bind(room).all();
		expect(results.some((r) => r.voter_id === wolfId)).toBe(true);
	});
});
