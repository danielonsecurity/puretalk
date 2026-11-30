// @Name in a room alerts that person (🔔), on Telegram and the web.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

async function inLounge(...users) {
	const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
	for (const u of users) {
		if (u.tgId) await u.click('join_lobby_global_sfw_lounge');
		else await dispatchCallback(h.env, u.id, 'join_lobby_global_sfw_lounge');
	}
	await h.settle();
}

describe('@mentions', () => {
	it('alerts the mentioned member and stops Telegram linking the name', async () => {
		const alice = await h.telegramUser(6700001, { nickname: 'Alice' });
		const bob = await h.webUser({ profile: { nickname: 'Bob' } });
		const carol = await h.telegramUser(6700002, { nickname: 'Carol' });
		await inLounge(alice, bob, carol);
		h.telegram.reset();

		await bob.text('hey @alice and @Carol, also @nobody');
		const toAlice = alice.calls('sendMessage').find((c) => /hey/.test(c.body.text));
		expect(toAlice.body.text.startsWith('🔔')).toBe(true);
		expect(toAlice.body.text).toContain('<b>@⁠alice</b>');
		expect(toAlice.body.text).toContain('@nobody'); // not a member: left alone
		expect(carol.calls('sendMessage').find((c) => /hey/.test(c.body.text)).body.text.startsWith('🔔')).toBe(true);

		h.telegram.reset();
		await new Promise((r) => setTimeout(r, 850));
		await alice.text('@Bob welcome!');
		const toBob = bob.botMessages().find((m) => /welcome/.test(m.text || ''));
		expect(toBob.meta.mention).toBe(true);
		const toCarol = carol.calls('sendMessage').find((c) => /welcome/.test(c.body.text));
		expect(toCarol.body.text.startsWith('🔔')).toBe(false);
	});

	it('works for ghosts by the Ghost_N name the sender sees', async () => {
		const alice = await h.telegramUser(6700010, { nickname: 'Alice' });
		const ghost = await h.webUser({ profile: { nickname: 'Hidden' } });
		await h.db.prepare('UPDATE users SET ghost_enabled = 1, ghost_until = ? WHERE id = ?').bind(Date.now() + 3600000, ghost.id).run();
		await inLounge(alice, ghost);
		const { getObserverGhostIndex } = await import('../src/lib/db.js');
		const { getUser } = await import('../src/core/user.js');
		const g = await getUser(h.env, ghost.id);
		const idx = getObserverGhostIndex('global_sfw_lounge', ghost.id, alice.id, g.ghostSalt || 0);

		await alice.text('@Hidden hi'); // real name doesn't reveal or reach a ghost
		await new Promise((r) => setTimeout(r, 850));
		await alice.text(`@Ghost_${idx} hello ghost`);
		const msgs = ghost.botMessages();
		expect(msgs.find((m) => /@Hidden hi/.test(m.text || ''))?.meta.mention).toBeFalsy();
		expect(msgs.find((m) => /hello ghost/.test(m.text || '')).meta.mention).toBe(true);
	});
});
