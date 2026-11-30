// Room housekeeping: the leave notice counts against the right limit, and
// abandoned rooms are removed while lobbies, organizations and events stay.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

describe('leaving a room', () => {
	it('says how full the room is against its real size (100 in the Lounge, not 5)', async () => {
		const a = await h.webUser();
		const b = await h.webUser();
		await a.frame({ type: 'action', data: 'join_lobby_global_sfw_lounge' });
		await b.frame({ type: 'action', data: 'join_lobby_global_sfw_lounge' });
		await b.text('🚪 Leave Room');
		await h.settle();
		const notice = a.botMessages().find((m) => m.meta?.room_event === 'leave');
		expect(notice?.text).toMatch(/left \(1\/100\)/);
	});
});

describe('sweepIdleRooms', () => {
	const HOUR = 60 * 60 * 1000;
	async function room(id, meta) {
		const { saveRoom } = await import('../src/lib/db.js');
		await saveRoom(h.env, id, { topic: 'x', type: 'sfw', ...meta });
	}
	const ids = async () => (await h.db.prepare('SELECT id FROM rooms ORDER BY id').all()).results.map((r) => r.id);

	it('removes empty temporary groups and parties, keeps lobbies, organizations, upcoming events and new groups', async () => {
		const now = Date.now();
		await room('party_old', { isParty: true, createdAt: now - 48 * HOUR, lastActivityTs: now - 48 * HOUR });
		await room('group_old', { createdAt: now - 3 * HOUR, lastActivityTs: now - 3 * HOUR });
		await room('group_new', { createdAt: now - 60 * 1000, lastActivityTs: now - 60 * 1000 });
		await room('party_event', { isParty: true, status: 'scheduled', startTime: now + 24 * HOUR, createdAt: now - 48 * HOUR, lastActivityTs: now - 48 * HOUR });
		await room('club_acme', { createdAt: now - 48 * HOUR, lastActivityTs: now - 48 * HOUR });
		await room('global_sfw_lounge', { createdAt: now - 48 * HOUR, lastActivityTs: now - 48 * HOUR });

		const { sweepIdleRooms } = await import('../src/core/groups.js');
		expect(await sweepIdleRooms(h.env, h.env.BOT_TOKEN, now)).toBe(2);
		expect(await ids()).toEqual(['club_acme', 'global_sfw_lounge', 'group_new', 'party_event']);
	});

	it('ends parties that went silent, and drops members who already left', async () => {
		const now = Date.now();
		const guest = await h.webUser();
		const ghost = await h.webUser();
		await room('party_quiet', { isParty: true, createdAt: now - 8 * HOUR, lastActivityTs: now - 7 * HOUR });
		await room('group_busy', { createdAt: now - 8 * HOUR, lastActivityTs: now - 60 * 1000 });
		const add = (roomId, userId, joinedAt) =>
			h.db.prepare('INSERT INTO room_members (room_id, user_id, joined_at) VALUES (?, ?, ?)').bind(roomId, userId, joinedAt).run();
		await add('party_quiet', guest.id, now - 8 * HOUR);
		await h.db.prepare("UPDATE users SET group_id = 'party_quiet', state = 'in_group' WHERE id = ?").bind(guest.id).run();
		await add('group_busy', ghost.id, now - 8 * HOUR); // left long ago, but the row stayed

		const { sweepIdleRooms } = await import('../src/core/groups.js');
		await sweepIdleRooms(h.env, h.env.BOT_TOKEN, now);
		expect(await ids()).toEqual(['group_busy']); // the party ended; the busy group was active a minute ago
		expect((await h.db.prepare("SELECT COUNT(*) AS n FROM room_members WHERE room_id = 'group_busy'").first()).n).toBe(0);
		const u = await h.db.prepare('SELECT state, group_id FROM users WHERE id = ?').bind(guest.id).first();
		expect(u).toEqual({ state: 'idle', group_id: null });
	});
});
