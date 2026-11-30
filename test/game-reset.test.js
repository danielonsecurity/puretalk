// Stuck or abandoned games can always be cleared, and fees come back.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

const coins = async (id) => (await h.db.prepare('SELECT coins FROM users WHERE id = ?').bind(id).first()).coins;

async function inLounge(...users) {
	const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
	for (const u of users) {
		await h.db.prepare('UPDATE users SET coins = 100 WHERE id = ?').bind(u.id).run();
		if (u.tgId) await u.click('join_lobby_global_sfw_lounge');
		else await dispatchCallback(h.env, u.id, 'join_lobby_global_sfw_lounge');
	}
	await h.settle();
}
const ago = (min) => Date.now() - min * 60 * 1000;

describe('resetting games', () => {
	it('shows the open game with Join/Reset instead of a dead end, and only lets the host reset a fresh one', async () => {
		const host = await h.webUser({ profile: { nickname: 'Hosty' } });
		const other = await h.webUser();
		await inLounge(host, other);
		const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
		await dispatchCallback(h.env, host.id, 'ww_init_sfw_global_sfw_lounge');
		await h.settle();

		await dispatchCallback(h.env, other.id, 'ww_init_sfw_global_sfw_lounge');
		await h.settle();
		const notice = other.botMessages().find((m) => /already open/.test(m.text || ''));
		expect(notice.text).toMatch(/Hosty/);
		expect(other.findButton('ww_join_global_sfw_lounge')).toBeTruthy();
		expect(other.findButton('game_reset_werewolf')).toBeTruthy();

		await other.press('game_reset_werewolf');
		expect(other.answers().some((a) => /Still running/.test(a.text))).toBe(true);
		expect(await h.db.prepare("SELECT 1 FROM werewolf_games WHERE group_id = 'global_sfw_lounge'").first()).toBeTruthy();

		await host.text('/start'); // first message of the day pays a daily bonus; keep it out of the sum
		const before = await coins(host.id);
		await host.text('/wwreset');
		expect(host.lastBot().text).toMatch(/Reset: 🐺 Werewolf/);
		expect(await h.db.prepare("SELECT 1 FROM werewolf_games WHERE group_id = 'global_sfw_lounge'").first()).toBeFalsy();
		const { ENTRY_COST } = await import('../src/games/werewolf.js');
		expect(await coins(host.id)).toBe(before + ENTRY_COST);
	});

	it('lets anyone reset a game that went idle, and /wwreset leaves poker alone', async () => {
		const host = await h.webUser();
		const other = await h.telegramUser(6100001);
		await inLounge(host, other);
		const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
		await dispatchCallback(h.env, host.id, 'ww_init_sfw_global_sfw_lounge');
		await dispatchCallback(h.env, host.id, 'poker_init_global_sfw_lounge');
		await h.settle();
		await h.db.prepare("UPDATE werewolf_games SET last_action_ts = ? WHERE group_id = 'global_sfw_lounge'").bind(ago(20)).run();

		await other.text('/wwreset');
		expect(other.lastText()).toMatch(/Reset: 🐺 Werewolf/);
		expect(await h.db.prepare("SELECT 1 FROM poker_tables WHERE room_id = 'global_sfw_lounge'").first()).toBeTruthy();
	});

	it('clears lobbies nobody started and refunds their players (cron)', async () => {
		const a = await h.webUser();
		const b = await h.webUser();
		await inLounge(a, b);
		const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
		await dispatchCallback(h.env, a.id, 'masq_init_global_sfw_lounge');
		await h.settle();
		await new Promise((r) => setTimeout(r, 850));
		await b.press('masq_join_global_sfw_lounge');
		const { ENTRY_COST } = await import('../src/games/masquerade.js');
		expect(await coins(b.id)).toBe(100 - ENTRY_COST);

		const { sweepStaleGames } = await import('../src/games/reset.js');
		expect(await sweepStaleGames(h.env)).toBe(0); // still fresh
		await h.db.prepare("UPDATE masquerade_games SET last_action_ts = ? WHERE room_id = 'global_sfw_lounge'").bind(ago(16)).run();
		expect(await sweepStaleGames(h.env)).toBe(1);
		await h.settle();
		expect(await h.db.prepare("SELECT 1 FROM masquerade_games WHERE room_id = 'global_sfw_lounge'").first()).toBeFalsy();
		expect(await coins(b.id)).toBe(100);
		expect(b.botMessages().some((m) => /Masquerade cleared/.test(m.text || ''))).toBe(true);
	});
});
