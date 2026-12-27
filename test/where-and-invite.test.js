// Two small UX fixes:
//   1. /where in a room prints a join link to hand out (it had been club-only).
//   2. Inviting someone to a private chat from their /who card says plainly that
//      you're still in the room, and no longer re-shows their card (which looked
//      the same as a private chat and left people unsure where they were).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

const textsTo = (tgId) => h.telegram.to(tgId).filter((c) => c.body?.text).map((c) => c.body.text);

describe('/where room link', () => {
	it('prints a join link in /where, but not on the ordinary join welcome', async () => {
		const u = await h.telegramUser(1001);
		await u.click('join_lobby_global_sfw_lounge');

		// The welcome shown on joining must not carry the link.
		const afterJoin = textsTo(1001);
		expect(afterJoin.length).toBeGreaterThan(0);
		expect(afterJoin.some((t) => t.includes('/start/global_sfw_lounge'))).toBe(false);

		await u.text('/where');
		const fromWhere = textsTo(1001).slice(afterJoin.length);
		expect(fromWhere.some((t) => t.includes('🔗') && t.includes('/start/global_sfw_lounge'))).toBe(true);
	});
});

describe('private-chat invite from a /who card', () => {
	it('tells you that you stayed in the room, and does not re-show the member card', async () => {
		const a = await h.telegramUser(2001);
		const b = await h.telegramUser(2002);
		await a.click('join_lobby_global_sfw_lounge');

		await a.click(`ping_friend_${b.tgId}`);

		// The inviter is told they're still in the room and will only switch if accepted.
		const last = h.telegram.to(2001).at(-1);
		expect(last.body.text).toMatch(/only if they accept/i);
		// No /who card re-push: the notice is plain text, with no inline buttons.
		expect(last.body.reply_markup).toBeUndefined();

		// The invitee got an invitation they can accept.
		const gotInvite = h.telegram
			.to(2002)
			.some((c) => c.body.reply_markup?.inline_keyboard?.flat().some((x) => x.callback_data?.startsWith('accept_inbox_')));
		expect(gotInvite).toBe(true);
	});
});
