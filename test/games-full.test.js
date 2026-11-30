// Whole games played to the end with a mix of Telegram and web players.
// Each player presses the buttons the bot showed them, whatever platform they are on.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness, BOT_TOKEN } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

async function makeLounge(id) {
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

async function coins(id) {
	return (await h.db.prepare('SELECT coins FROM users WHERE id = ?').bind(id).first()).coins;
}

/** Two Telegram and two web players, all in one lounge with 1000 coins. */
async function mixedTable(room) {
	await makeLounge(room);
	const players = [
		await h.telegramUser(7770001, { nickname: 'TgAlice' }),
		await h.webUser({ profile: { nickname: 'WebBob' } }),
		await h.telegramUser(7770002, { nickname: 'TgCarol' }),
		await h.webUser({ profile: { nickname: 'WebDan' } }),
	];
	for (const p of players) {
		await joinLounge(room, p.tgId || p.id);
		await h.db.prepare('UPDATE users SET coins = 1000 WHERE id = ?').bind(p.id).run();
	}
	return players;
}

const byId = (players, id) => players.find((p) => p.id === id);

describe('werewolf, played to a result', () => {
	it('keeps night actions through the phase warning and kills the chosen target', async () => {
		const room = 'ww_full';
		const players = await mixedTable(room);
		const [host] = players;

		await host.click(`ww_init_sfw_${room}`);
		for (const p of players.slice(1)) await p.press(`ww_join_${room}`);
		const { getWwGame } = await import('../src/games/werewolf.js');
		expect((await getWwGame(h.db, room)).lobbyPlayers).toHaveLength(4);

		await host.press(`ww_start_${room}`);
		let game = await getWwGame(h.db, room);
		expect(game.status).toBe('playing');
		expect(game.phase).toBe('night');
		// Names come from profiles, never "undefined".
		expect(Object.values(game.players).map((p) => p.name).sort()).toEqual(['TgAlice', 'TgCarol', 'WebBob', 'WebDan']);

		const wolfId = Object.keys(game.players).find((id) => game.players[id].role === 'werewolf');
		const wolf = byId(players, wolfId);
		const kill = wolf.findButton('ww_kill_');
		const victimId = (kill.callback_data || kill.button.callback_data).split('_').pop();
		await wolf.press('ww_kill_');

		// One minute before the end of the night the bot warns everyone; that save
		// used to wipe the wolf's choice.
		await h.db.prepare('UPDATE werewolf_games SET phase_end_ts = ? WHERE group_id = ?').bind(Date.now() + 30000, room).run();
		const { tickWerewolfGames } = await import('../src/games/werewolf.js');
		await tickWerewolfGames(h.env, BOT_TOKEN);
		const kept = await h.db.prepare("SELECT target_id FROM werewolf_actions WHERE group_id = ? AND action_type = 'kill'").bind(room).first();
		expect(kept?.target_id).toBe(victimId);

		await h.db.prepare('UPDATE werewolf_games SET phase_end_ts = ? WHERE group_id = ?').bind(Date.now() - 1000, room).run();
		await tickWerewolfGames(h.env, BOT_TOKEN);
		await h.settle();

		game = await getWwGame(h.db, room);
		expect(game.phase).toBe('day');
		// The victim isn't killed outright: they get a truth-or-dare challenge to survive.
		expect(game.players[victimId].pendingChallenge).toBeTruthy();
		const victim = byId(players, victimId);
		expect(victim.findButton(`ww_complete_${room}_${victimId}`)).toBeTruthy();
		await victim.press(`ww_complete_${room}_${victimId}`);
		// Everyone else gets a jury card with yes/no buttons, on either platform.
		for (const p of players.filter((p) => p.id !== victimId)) expect(p.findButton('ww_vyes_')).toBeTruthy();
		await players.find((p) => p.id !== victimId).press('ww_vyes_');
		const jury = await h.db.prepare("SELECT 1 FROM werewolf_actions WHERE group_id = ? AND action_type = 'verify_yes'").bind(room).first();
		expect(jury).toBeTruthy();

		// Day: every survivor votes from their own platform.
		const alive = Object.keys(game.players).filter((id) => game.players[id].alive);
		for (const id of alive) {
			const p = byId(players, id);
			if (p.findButton('ww_vote_')) await p.press('ww_vote_');
		}
		// The last vote ends the day early: the lynch is resolved and night begins (or the game ends).
		const before = game;
		game = await getWwGame(h.db, room);
		// Either night falls, or the lynch ended the game (which then cleans up the table).
		expect(game === null || game.phase === 'night' || game.status === 'ended').toBe(true);
		const tally = {};
		for (const p of players) {
			const seen = p.tgId ? p.calls().map((c) => c.body.text || '') : p.botMessages().map((m) => m.text || '');
			const named = Object.values(before.players).filter((x) => seen.some((t) => t.includes(x.name) && /lynch|hanged|executed|voted|wins|won|🏆/i.test(t)));
			tally[p.id] = named.length;
		}
		// Every player, on either platform, was told the outcome.
		expect(Object.values(tally).every((n) => n > 0)).toBe(true);
	});
});

describe('poker, played with buttons', () => {
	it('plays hands to the end across platforms, editing one table card per player', async () => {
		const room = 'poker_full';
		const players = await mixedTable(room);
		const [host] = players;
		const { getPokerTable } = await import('../src/games/poker.js');
		const { chipTotal } = await import('../src/games/poker_rules.js');

		await host.click(`poker_init_${room}`);
		for (const p of players.slice(1)) await p.press(`poker_join_${room}`);
		let table = await getPokerTable(h.db, room);
		expect(Object.keys(table.players)).toHaveLength(4);
		for (const p of players) expect(await coins(p.id)).toBe(970);
		const total = chipTotal(table);

		for (let hand = 1; hand <= 2; hand++) {
			await host.press(`poker_start_${room}`);
			table = await getPokerTable(h.db, room);
			expect(table.status).toBe('preflop');
			expect(table.handNo).toBe(hand);

			// Whoever is prompted presses check or call on their own platform.
			for (let i = 0; i < 40; i++) {
				table = await getPokerTable(h.db, room);
				if (table.status === 'lobby') break;
				const actor = byId(players, table.turnUserId);
				// Newest prompt: its first button is check or call.
				const pressed = actor.findButton('poker_play_c');
				expect(pressed, `turn prompt for ${actor.id}`).toBeTruthy();
				await actor.press(pressed.callback_data || pressed.button.callback_data);
			}
			table = await getPokerTable(h.db, room);
			expect(table.status).toBe('lobby');
			// Everyone stayed in to the river: the showdown reveals all four hands.
			for (const p of players) {
				const seen = p.tgId ? p.calls('sendMessage').map((c) => c.body.text) : p.botMessages().map((m) => m.text || '');
				expect(seen.some((t) => t.includes('Showdown') && t.includes('TgAlice') && t.includes('WebDan'))).toBe(true);
			}
			const rake = Math.floor(8 * 0.05);
			expect(chipTotal(table)).toBe(total - rake * hand);
		}

		// The table card is edited in place: a web player has one live table card, not one per action.
		const web = players[1];
		const cards = web.botMessages().filter((m) => (m.text || '').startsWith("🎰 Texas Hold'em"));
		expect(cards.length).toBe(1);

		// Leaving returns the stack to the wallet.
		const stack = (await getPokerTable(h.db, room)).players[web.id].stack;
		await new Promise((r) => setTimeout(r, 850)); // the router ignores double taps within 800 ms
		await web.press(`poker_leave_${room}`);
		expect(await coins(web.id)).toBe(970 + stack);
	});

	it('answers /poker in a room on both platforms', async () => {
		const room = 'poker_cmd';
		const [tg, web] = await mixedTable(room);
		await tg.text('/poker');
		await web.text('/poker');
		expect(tg.lastText()).toContain('Poker');
		expect(web.findButton(`poker_init_${room}`)).toBeTruthy();
	});
});

describe('masquerade', () => {
	it('starts with mixed players and accepts votes from both platforms', async () => {
		const room = 'masq_full';
		const players = await mixedTable(room);
		const [host] = players;

		await host.click(`masq_init_${room}`);
		for (const p of players.slice(1)) await p.press(`masq_join_${room}`);
		const { getMasqGame } = await import('../src/lib/db.js');
		let game = await getMasqGame(h.db, room);
		expect(Object.keys(game.players)).toHaveLength(4);

		await host.press(`masq_start_${room}`);
		game = await getMasqGame(h.db, room);
		expect(game.status).toBe('playing');

		// The 90s chat phase ends and the bot hands every player a private ballot.
		const voters = players.filter((p) => p.id !== game.currentTargetId);
		await voters[0].text('/guess');
		expect(voters[0].lastText?.() ?? voters[0].lastBot().text).toMatch(/Chat phase/);
		await h.db.prepare('UPDATE masquerade_games SET last_action_ts = ? WHERE room_id = ?').bind(Date.now() - 91000, room).run();
		const { tickMasqueradeGames } = await import('../src/games/masquerade.js');
		await tickMasqueradeGames(h.env, BOT_TOKEN);
		await h.settle();
		expect((await getMasqGame(h.db, room)).status).toBe('voting');

		for (const p of voters.slice(0, 2)) await p.press(`masq_cast_${room}_`);
		const { getMasqVotes } = await import('../src/lib/db.js');
		const votes = await getMasqVotes(h.db, room, game.currentTargetId);
		expect(votes.map((v) => v.voter_id).sort()).toEqual(voters.slice(0, 2).map((p) => p.id).sort());

		// /guess during voting re-sends the ballot.
		await voters[2].text('/guess');
		expect(voters[2].findButton(`masq_cast_${room}_`)).toBeTruthy();
	});
});

describe('solo games', () => {
	for (const kind of ['telegram', 'web']) {
		it(`plays blackjack to the end on ${kind}`, async () => {
			const p = kind === 'web' ? await h.webUser() : await h.telegramUser(7770100);
			await h.db.prepare('UPDATE users SET coins = 1000 WHERE id = ?').bind(p.id).run();
			if (kind === 'web') {
				const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
				await dispatchCallback(h.env, p.id, 'play_blackjack');
				await h.settle();
			} else {
				await p.click('play_blackjack');
			}
			// A natural 21 settles the hand at once; otherwise stand.
			const natural = !(await h.db.prepare('SELECT 1 FROM blackjack_games WHERE user_id = ?').bind(p.id).first());
			if (!natural) {
				expect(p.findButton('bj_stand')).toBeTruthy();
				await p.press('bj_stand');
			}
			const game = await h.db.prepare('SELECT * FROM blackjack_games WHERE user_id = ?').bind(p.id).first();
			expect(game == null || game.status !== 'playing').toBe(true);
			const wager = await h.db.prepare("SELECT amount FROM user_transactions WHERE user_id = ? AND type = 'blackjack_wager'").bind(p.id).first();
			expect(wager?.amount).toBeLessThan(0);
		});
	}

	it('spins the bottle in a mixed lounge and both platforms see the result', async () => {
		const room = 'spin_full';
		const players = await mixedTable(room);
		const [tg, web] = players;
		const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
		h.telegram.reset();
		for (const p of players) if (p.clear) p.clear();
		await dispatchCallback(h.env, web.id, 'game_spin');
		await h.settle();
		const sawSpin = (s) => /bottle|🍾|spin/i.test(s || '');
		expect(tg.calls().some((c) => sawSpin(c.body.text || c.body.caption))).toBe(true);
		expect(players[3].botMessages().some((m) => sawSpin(m.text))).toBe(true);
	});
});
