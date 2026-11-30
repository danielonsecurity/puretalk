// Parties and events from the web app's own panel (REST), same rooms and rules
// as the Telegram flow.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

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
const stateOf = (u) => h.db.prepare('SELECT state, group_id FROM users WHERE id = ?').bind(u.id).first();

describe('parties on the web', () => {
	it('hosts a party that starts now, lists it, and lets someone else join', async () => {
		const host = await h.webUser({ age: 30 });
		const guest = await h.webUser({ age: 28 });
		const made = await api(host, 'POST', '/api/parties', { topic: 'Friday Movie Night', type: 'sfw', private: false, startIn: 0 });
		expect(made.status).toBe(200);
		expect(made.data).toMatchObject({ joined: true, party: { name: 'Friday Movie Night', status: 'live', isHost: true, inside: true } });
		expect(await stateOf(host)).toEqual({ state: 'in_group', group_id: made.data.party.id });

		const list = await api(guest, 'GET', '/api/parties');
		expect(list.data.parties.map((p) => p.name)).toContain('Friday Movie Night');
		expect(list.data.startOptions.length).toBeGreaterThan(3);

		const joined = await api(guest, 'POST', `/api/parties/${made.data.party.id}/join`);
		expect(joined.data).toMatchObject({ joined: true, party: { members: 2 } });
		expect(host.botMessages().some((m) => /joined \(2\/10\)/.test(m.text || ''))).toBe(true);
	});

	it('schedules an event: others RSVP, and private ones stay off the board', async () => {
		const host = await h.webUser({ age: 30 });
		const fan = await h.webUser({ age: 25 });
		const event = await api(host, 'POST', '/api/parties', { topic: 'Quiz Night', startIn: 30 });
		expect(event.data.party).toMatchObject({ status: 'scheduled', isHost: true });
		expect(event.data.joined).toBe(false);
		expect(event.data.party.startsAt).toBeGreaterThan(Date.now() + 29 * 60 * 1000);
		await api(host, 'POST', '/api/parties', { topic: 'Secret Club', private: true, startIn: 30 });

		const board = await api(fan, 'GET', '/api/parties');
		expect(board.data.parties.map((p) => p.name)).toEqual(['Quiz Night']);
		expect((await api(host, 'GET', '/api/parties')).data.mine.map((p) => p.name).sort()).toEqual(['Quiz Night', 'Secret Club']);

		const rsvp = await api(fan, 'POST', `/api/parties/${event.data.party.id}/join`);
		expect(rsvp.data).toMatchObject({ joined: false, party: { rsvped: true, rsvps: 2 } });
		expect(fan.lastBot().text).toMatch(/RSVP Confirmed/);
	});

	it('keeps 18+ parties for adults who turned NSFW on', async () => {
		const sfw = await h.webUser({ age: 30, nsfw: false });
		const res = await api(sfw, 'POST', '/api/parties', { topic: 'Spicy', type: 'nsfw' });
		expect(res.status).toBe(403);
		const adult = await h.webUser({ age: 30, nsfw: true });
		const ok = await api(adult, 'POST', '/api/parties', { topic: 'Spicy', type: 'nsfw', startIn: 30 });
		expect(ok.data.party.type).toBe('nsfw');
		expect((await api(sfw, 'GET', '/api/parties')).data.parties).toEqual([]);
	});
});
