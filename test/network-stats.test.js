// Network stats for the admin dashboard: message counts over time, active users, per-instance rows.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';
import { recordMessage, localStats, networkStats } from '../src/platform/federation/network.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

const DAY = 24 * 60 * 60 * 1000;

describe('localStats', () => {
	it('counts messages by the hour, and active/registered people', async () => {
		const now = Date.now();
		await recordMessage(h.env, now);
		await recordMessage(h.env, now);
		await recordMessage(h.env, now - 2 * DAY); // older than 24h, still within 7 days

		const u = await h.webUser({ age: 25 });
		await h.db.prepare("UPDATE users SET last_action_ts = ?, account_status = 'registered', created_at = ?, msg_sent = 42 WHERE id = ?").bind(now, now, u.id).run();

		const s = await localStats(h.env, now);
		expect(s.msgs.h24).toBe(2); // just the two recent ones
		expect(s.msgs.d7).toBe(3); // the older one too
		expect(s.active24h).toBeGreaterThanOrEqual(1);
		expect(s.registered).toBeGreaterThanOrEqual(1);
		expect(s.users).toBeGreaterThanOrEqual(1);
		expect(s.msgsTotal).toBeGreaterThanOrEqual(42); // all-time, from the per-user counter
		expect(s.new24h).toBeGreaterThanOrEqual(1);
	});
});

describe('networkStats', () => {
	it('returns totals, a per-instance breakdown (this server first), and a 24h series', async () => {
		const now = Date.now();
		await recordMessage(h.env, now);

		// A user who joined two days ago must land in userGrowth on that day (from created_at history).
		const old = await h.webUser({ age: 22 });
		const twoDaysAgo = now - 2 * DAY;
		await h.db.prepare('UPDATE users SET created_at = ? WHERE id = ?').bind(twoDaysAgo, old.id).run();

		const s = await networkStats(h.env, now);
		const bucket = new Date(twoDaysAgo).toISOString().slice(0, 10);
		const day2 = s.series.userGrowth.find((d) => d.date === bucket);
		expect(day2 && day2.new).toBeGreaterThanOrEqual(1); // historical account shows on its real day
		expect(s.series.userGrowth.at(-1).total).toBeGreaterThanOrEqual(1); // running total non-empty
		expect(s.totals && typeof s.totals.msgs24h).toBe('number');
		expect(Array.isArray(s.instances)).toBe(true);
		expect(s.instances[0].here).toBe(true);
		expect(s.series.msgsHourly.length).toBe(24);
		expect(s.series.msgsHourly.at(-1).n).toBeGreaterThanOrEqual(1); // this hour has a message
		// user growth series: 30 days, each with a running total
		expect(s.series.userGrowth.length).toBe(30);
		expect(s.series.userGrowth.at(-1)).toHaveProperty("total");
		expect(typeof s.totals.users).toBe("number");
		expect(typeof s.totals.msgsTotal).toBe("number");
		// legacy fields the older dashboard reads still exist
		expect(typeof s.online).toBe('number');
		expect(s.week && typeof s.week.matches).toBe('number');
	});
});
