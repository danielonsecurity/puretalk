// The web app's native buttons (report, block, add friend) and live numbers.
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
		new Request(`https://puretalk.test${path}`, { method, headers: { Authorization: `Bearer ${user.session}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }),
		h.env,
		h.ctx,
	);
	await h.settle();
	return { status: res.status, data: await res.json().catch(() => null) };
}
const reports = (target) => h.db.prepare('SELECT reporter_id, reason FROM user_reports WHERE target_id = ?').bind(target).all().then((r) => r.results);

describe('native chat actions', () => {
	it('reports and blocks a 1-on-1 partner', async () => {
		const a = await h.webUser({ age: 30 });
		const b = await h.webUser({ age: 30 });
		const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
		await dispatchCallback(h.env, a.id, 'search_global');
		await dispatchCallback(h.env, b.id, 'search_global');
		await h.settle();

		const live = await api(a, 'GET', '/api/live');
		expect(live.data).toMatchObject({ chatting: 2, searching: 0 });

		expect((await api(a, 'POST', '/api/chat/action', { action: 'report', reason: 'nope' })).status).toBe(400);
		const r = await api(a, 'POST', '/api/chat/action', { action: 'report', reason: 'harass' });
		expect(r.data).toMatchObject({ ok: true, alreadyReported: false });
		expect(await reports(b.id)).toEqual([{ reporter_id: a.id, reason: 'harass' }]);
		expect((await api(a, 'POST', '/api/chat/action', { action: 'report', reason: 'spam' })).data.alreadyReported).toBe(true);

		await api(a, 'POST', '/api/chat/action', { action: 'block' });
		const rows = (await h.db.prepare('SELECT id, state FROM users WHERE id IN (?, ?)').bind(a.id, b.id).all()).results;
		expect(rows.every((u) => u.state === 'idle')).toBe(true);
		expect((await api(a, 'POST', '/api/chat/action', { action: 'report', reason: 'spam' })).status).toBe(400); // nobody to report now
	});

	it('reports someone in your room, but only someone who is in it', async () => {
		const a = await h.webUser({ age: 30 });
		const b = await h.webUser({ age: 30 });
		const outsider = await h.webUser({ age: 30 });
		await a.frame({ type: 'action', data: 'join_lobby_global_sfw_lounge' });
		await b.frame({ type: 'action', data: 'join_lobby_global_sfw_lounge' });
		expect((await api(a, 'POST', '/api/chat/action', { action: 'report', reason: 'spam', target: outsider.id })).status).toBe(400);
		expect((await api(a, 'POST', '/api/chat/action', { action: 'report', reason: 'spam', target: a.id })).status).toBe(400);
		expect((await api(a, 'POST', '/api/chat/action', { action: 'report', reason: 'spam', target: b.id })).data.ok).toBe(true);
		expect(await reports(b.id)).toEqual([{ reporter_id: a.id, reason: 'spam' }]);
		const lobbies = await api(a, 'GET', '/api/rooms/lobbies');
		expect(lobbies.data.lobbies.find((l) => l.id === 'global_sfw_lounge')).toMatchObject({ members: 2, staffOnly: false });
		expect(lobbies.data.lobbies.every((l) => !String(l.emoji).startsWith('icon_'))).toBe(true);
	});
});
