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

	it('opens a party at a chosen size, clamping it to 2–100', async () => {
		const host = await h.webUser({ age: 30 });
		const roomy = await api(host, 'POST', '/api/parties', { topic: 'Big Room', capacity: 25, startIn: 30 });
		expect(roomy.data.party.max).toBe(25);

		const tooBig = await api(host, 'POST', '/api/parties', { topic: 'Huge', capacity: 500, startIn: 30 });
		expect(tooBig.data.party.max).toBe(100);
		const tooSmall = await api(host, 'POST', '/api/parties', { topic: 'Tiny', capacity: 1, startIn: 30 });
		expect(tooSmall.data.party.max).toBe(2);

		const plain = await api(host, 'POST', '/api/parties', { topic: 'Default', startIn: 30 });
		expect(plain.data.party.max).toBe(10);
	});

	it('drops a sized private party host straight in, with a shareable link, off the public board', async () => {
		const host = await h.webUser({ age: 30 });
		const made = await api(host, 'POST', '/api/parties', { topic: 'Pop-up chat', private: true, capacity: 20, startIn: 0 });
		expect(made.status).toBe(200);
		expect(made.data).toMatchObject({ joined: true, party: { status: 'live', isHost: true, inside: true, members: 1, max: 20, isPrivate: true } });
		expect(made.data.party.link).toContain(`/start/${made.data.party.id}`);

		// Private, so it stays off everyone else's board, but the link still lets a guest in.
		const guest = await h.webUser({ age: 22 });
		expect((await api(guest, 'GET', '/api/parties')).data.parties).toEqual([]);
		const joined = await api(guest, 'POST', `/api/parties/${made.data.party.id}/join`);
		expect(joined.data).toMatchObject({ joined: true, party: { members: 2 } });
	});

	it('honours the chosen size as the hard capacity', async () => {
		const host = await h.webUser({ age: 30 });
		const a = await h.webUser({ age: 24 });
		const b = await h.webUser({ age: 26 });
		const made = await api(host, 'POST', '/api/parties', { topic: 'Just us', capacity: 2, startIn: 0 });
		expect(made.data).toMatchObject({ joined: true, party: { members: 1, max: 2 } });

		const first = await api(a, 'POST', `/api/parties/${made.data.party.id}/join`);
		expect(first.data).toMatchObject({ joined: true, party: { members: 2 } });

		// Full now: the third person is turned away and stays out.
		const second = await api(b, 'POST', `/api/parties/${made.data.party.id}/join`);
		expect(second.data.joined).toBe(false);
		expect(second.data.party.members).toBe(2);
		expect(await stateOf(b)).toEqual({ state: 'idle', group_id: null });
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
