// Joining a room: a short welcome that points to /rules, where the details are.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

describe('room welcome', () => {
	it('is short and points to /rules, which has the rules and the room policy', async () => {
		const tg = await h.telegramUser(6660001, { nickname: 'Rita' });
		await tg.click('join_lobby_global_sfw_lounge');
		const welcome = tg.calls('sendMessage').find((c) => /Welcome to/.test(c.body.text || '')).body.text;
		expect(welcome).toMatch(/Members: <b>1\/100<\/b>/);
		expect(welcome).toMatch(/\/rules/);
		expect(welcome).not.toMatch(/Global Rules|Zero History|Shareable Link/);
		expect(welcome.length).toBeLessThan(250);

		await tg.text('/rules');
		const rules = tg.lastText();
		expect(rules).toMatch(/Global Rules/);
		expect(rules).toMatch(/STRICT SFW POLICY/);
	});
});
