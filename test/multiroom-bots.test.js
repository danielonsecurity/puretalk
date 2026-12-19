// Bots in several rooms at once, and the built-in WelcomeBot.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

const frame = async (userId, f) => {
	const { handleWebFrame } = await import('../src/platform/web/inbound.js');
	await handleWebFrame(h.env, userId, f, h.ctx, () => {});
	await h.settle();
};
const roomsOf = async (id) => (await h.db.prepare('SELECT room_id FROM room_members WHERE user_id = ? ORDER BY room_id').bind(id).all()).results.map((r) => r.room_id);

describe('bots in several rooms', () => {
	it('joins the Lounge and the Den at once, hears both, and speaks to the room it names', async () => {
		const { createBot } = await import('../src/platform/bots/index.js');
		const { userId: bot } = await createBot(h.env, { name: 'GifBot', profile: { age: '25', nsfwEnabled: true, ageMin: 18 } });
		const lounger = await h.webUser({ age: 30 });
		const denizen = await h.webUser({ age: 30, nsfw: true });
		await lounger.frame({ type: 'action', data: 'join_lobby_global_sfw_lounge' });
		await denizen.frame({ type: 'action', data: 'join_lobby_global_nsfw_den' });

		await frame(bot, { type: 'action', data: 'bot_join_global_sfw_lounge' });
		await frame(bot, { type: 'action', data: 'bot_join_global_nsfw_den' });
		expect(await roomsOf(bot)).toEqual(['global_nsfw_den', 'global_sfw_lounge']);

		await lounger.text('hello lounge');
		await denizen.text('hello den');

		// Speaking to one room reaches only that room.
		await frame(bot, { type: 'send', client_id: 'b1', text: 'gif for the den', room: 'global_nsfw_den' });
		await frame(bot, { type: 'send', client_id: 'b2', text: 'gif for the lounge', room: 'global_sfw_lounge' });
		expect(denizen.botMessages().some((m) => /gif for the den/.test(m.text))).toBe(true);
		expect(denizen.botMessages().some((m) => /gif for the lounge/.test(m.text))).toBe(false);
		expect(lounger.botMessages().some((m) => /gif for the lounge/.test(m.text))).toBe(true);
		expect(lounger.botMessages().some((m) => /gif for the den/.test(m.text))).toBe(false);
		// The relayed messages say which kind of room it is.
		expect(denizen.botMessages().find((m) => /gif for the den/.test(m.text)).meta).toMatchObject({ room_id: 'global_nsfw_den', room_type: 'nsfw' });

		// 18+ media (RedGIFs) goes by the room it's sent to, not the bot's first room (the Lounge).
		const clip = 'https://media.redgifs.com/PoshBeigeGazelle-mobile.mp4';
		await frame(bot, { type: 'send', client_id: 'r1', text: '', media: { kind: 'animation', url: clip }, room: 'global_nsfw_den' });
		expect(denizen.botMessages().some((m) => m.media?.url === clip)).toBe(true);
		await frame(bot, { type: 'send', client_id: 'r2', text: '', media: { kind: 'animation', url: clip }, room: 'global_sfw_lounge' });
		expect(lounger.botMessages().some((m) => m.media?.url === clip)).toBe(false);

		// Not a member: refused. Leaving one room keeps the other.
		await frame(bot, { type: 'send', client_id: 'b3', text: 'sneaky', room: 'lobby_casino_sfw' });
		expect(lounger.botMessages().some((m) => /sneaky/.test(m.text))).toBe(false);
		await frame(bot, { type: 'action', data: 'bot_leave_global_sfw_lounge' });
		expect(await roomsOf(bot)).toEqual(['global_nsfw_den']);

		// People can't do this: a person stays in one room.
		await frame(lounger.id, { type: 'action', data: 'bot_join_global_nsfw_den' });
		expect(await roomsOf(lounger.id)).toEqual(['global_sfw_lounge']);

		// The room sweep leaves a bot's extra rooms alone.
		await frame(bot, { type: 'action', data: 'bot_join_global_sfw_lounge' });
		await h.db.prepare('UPDATE room_members SET joined_at = 1 WHERE user_id = ?').bind(bot).run();
		const { sweepIdleRooms } = await import('../src/core/groups.js');
		await sweepIdleRooms(h.env, h.env.BOT_TOKEN);
		expect(await roomsOf(bot)).toEqual(['global_nsfw_den', 'global_sfw_lounge']);
	});
});

describe('a jailed bot', () => {
	it('stays in jail until released, then goes back to its rooms', async () => {
		const { createBot } = await import('../src/platform/bots/index.js');
		const { userId: bot } = await createBot(h.env, { name: 'GifBot', profile: { age: '25', nsfwEnabled: true, ageMin: 18 } });
		const lounger = await h.webUser({ age: 30 });
		await lounger.frame({ type: 'action', data: 'join_lobby_global_sfw_lounge' });
		await frame(bot, { type: 'action', data: 'bot_join_global_sfw_lounge' });
		await frame(bot, { type: 'action', data: 'bot_join_global_nsfw_den' });

		const jail = await import('../src/core/jail.js');
		expect((await jail.imprison(h.env, bot, { durationMs: 0, roomType: 'sfw' })).ok).toBe(true);
		expect(await roomsOf(bot)).not.toContain('global_sfw_lounge');

		// Its program keeps asking for its rooms: refused while the sentence lasts.
		await frame(bot, { type: 'action', data: 'bot_join_global_sfw_lounge' });
		expect(await roomsOf(bot)).not.toContain('global_sfw_lounge');
		await frame(bot, { type: 'send', client_id: 'j1', text: 'jailbreak gif', room: 'global_sfw_lounge' });
		expect(lounger.botMessages().some((m) => /jailbreak gif/.test(m.text))).toBe(false);

		// Released: it joins its rooms again and is heard there.
		await jail.release(h.env, bot);
		await frame(bot, { type: 'action', data: 'bot_join_global_sfw_lounge' });
		await frame(bot, { type: 'action', data: 'bot_join_global_nsfw_den' });
		expect(await roomsOf(bot)).toEqual(['global_nsfw_den', 'global_sfw_lounge']);
		await frame(bot, { type: 'send', client_id: 'j2', text: 'free gif', room: 'global_sfw_lounge' });
		expect(lounger.botMessages().some((m) => /free gif/.test(m.text))).toBe(true);
	});
});

describe('WelcomeBot', () => {
	it('sits in the lobbies and greets people who join, SFW or cheeky by room', async () => {
		const { runBuiltinBots } = await import('../src/platform/bots/index.js');
		await runBuiltinBots(h.env);
		const row = await h.db.prepare("SELECT user_id FROM bots WHERE kind = 'welcome'").first();
		expect(row).toBeTruthy();
		const rooms = await roomsOf(row.user_id);
		expect(rooms).toContain('global_sfw_lounge');
		expect(rooms).toContain('global_nsfw_den');

		const sam = await h.webUser({ age: 30, profile: { nickname: 'Sam' } });
		await sam.frame({ type: 'action', data: 'join_lobby_global_sfw_lounge' });
		await h.settle();
		const greet = () => sam.botMessages().filter((m) => m.meta?.kind === 'relay' && /WelcomeBot/.test(m.meta?.sender?.name || ''));
		expect(greet().length).toBe(1);
		expect(greet()[0].text).toMatch(/Sam/);

		const kim = await h.webUser({ age: 30, nsfw: true, profile: { nickname: 'Kim' } });
		await kim.frame({ type: 'action', data: 'join_lobby_global_nsfw_den' });
		await h.settle();
		const kimGreet = kim.botMessages().find((m) => /WelcomeBot/.test(m.meta?.sender?.name || ''));
		expect(kimGreet?.text).toMatch(/Kim/);
		expect(kimGreet.meta.room_type).toBe('nsfw');

		// Another bot joining isn't greeted.
		const { createBot } = await import('../src/platform/bots/index.js');
		const { userId: other } = await createBot(h.env, { name: 'GifBot', profile: { age: '25' } });
		const before = sam.botMessages().filter((m) => /WelcomeBot/.test(m.meta?.sender?.name || '')).length;
		await frame(other, { type: 'action', data: 'bot_join_global_sfw_lounge' });
		await new Promise((r) => setTimeout(r, 50));
		expect(sam.botMessages().filter((m) => /WelcomeBot/.test(m.meta?.sender?.name || '')).length).toBe(before);
	});

	it('leaves its rooms and stops greeting when the admin turns it off', async () => {
		const { runBuiltinBots } = await import('../src/platform/bots/index.js');
		await runBuiltinBots(h.env);
		const row = await h.db.prepare("SELECT user_id FROM bots WHERE kind = 'welcome'").first();
		expect((await roomsOf(row.user_id)).length).toBeGreaterThan(0);
		const { saveInstanceSettings } = await import('../src/config/instance.js');
		await saveInstanceSettings(h.env, { welcomeBot: false });
		await runBuiltinBots(h.env);
		expect(await roomsOf(row.user_id)).toEqual([]);
		const pat = await h.webUser({ age: 30, profile: { nickname: 'Pat' } });
		await pat.frame({ type: 'action', data: 'join_lobby_global_sfw_lounge' });
		expect(pat.botMessages().some((m) => /WelcomeBot/.test(m.meta?.sender?.name || ''))).toBe(false);
	});

	it('can be turned off', async () => {
		h.env.WELCOME_BOT = 'off';
		const { runBuiltinBots } = await import('../src/platform/bots/index.js');
		await runBuiltinBots(h.env);
		expect(await h.db.prepare("SELECT 1 FROM bots WHERE kind = 'welcome'").first()).toBeNull();
	});
});
