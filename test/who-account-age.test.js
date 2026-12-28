// Regression: the group /who member card used to omit createdAt, so every member read "joined today".
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';
import { getGroupMemberCardData } from '../src/ui/roster.js';
import { getUser } from '../src/lib/db.js';
import { getAccountAge } from '../src/lib/utils.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

describe('/who member card', () => {
	it('passes through the real account age instead of defaulting to today', async () => {
		const viewer = await h.webUser({ age: 30 });
		const target = await h.webUser({ age: 25 });
		const sixtyDaysAgo = Date.now() - 60 * 24 * 60 * 60 * 1000;
		await h.db.prepare('UPDATE users SET created_at = ? WHERE id = ?').bind(sixtyDaysAgo, target.id).run();

		const v = await getUser(h.env, viewer.id);
		const data = await getGroupMemberCardData(h.env, v, target.id, 'en');

		expect(data.target.createdAt).toBe(sixtyDaysAgo);
		expect(getAccountAge(data.target.createdAt, 'en')).not.toBe(getAccountAge(Date.now(), 'en')); // not "today"
	});
});
