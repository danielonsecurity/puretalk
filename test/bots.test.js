// Bots: anyone verified can create and run their own, over the web protocol.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness, BOT_TOKEN } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

/** Connects a bot by token the way an external program would (via the in-memory hub). */
async function connectBot(userId) {
	const events = [];
	h.hub.add(userId, { send: (s) => events.push(JSON.parse(s)) });
	const { handleWebFrame } = await import('../src/platform/web/inbound.js');
	const frame = (f) => handleWebFrame(h.env, userId, f, h.ctx, (e) => events.push(e)).then(() => h.settle());
	return { events, frame, texts: () => events.filter((e) => e.type === 'message').map((e) => e.message.text || '') };
}

describe('creating bots', () => {
	it('lets a verified user create bots with /newbot, up to a limit, and manage them', async () => {
		const owner = await h.webUser({ profile: { nickname: 'Builder' } });
		await owner.text('/newbot WeatherBot');
		const created = owner.lastBot().text;
		expect(created).toMatch(/WeatherBot is ready/);
		const token = created.match(/bot_[0-9a-f]{32}/)[0];
		const botId = created.match(/ID: ([0-9a-f-]{36})/)[1];
		const { sessionUserId } = await import('../src/index.js');
		expect(await sessionUserId(h.env, token)).toBe(botId);

		await owner.text('/newbot Two');
		await owner.text('/newbot Three');
		await owner.text('/newbot Four');
		expect(owner.lastBot().text).toMatch(/maximum number of bots/);
		await owner.text('/newbot PureTalk Official');
		expect(owner.lastBot().text).toMatch(/reserved/);

		await owner.text('/mybots');
		expect(owner.lastBot().text).toMatch(/WeatherBot[\s\S]*Two[\s\S]*Three/);

		// New token: the old one stops working.
		await owner.text(`/bottoken ${botId}`);
		const fresh = owner.lastBot().text.match(/bot_[0-9a-f]{32}/)[0];
		expect(await sessionUserId(h.env, token)).toBe(null);
		expect(await sessionUserId(h.env, fresh)).toBe(botId);

		// Someone else can't touch it.
		const other = await h.webUser();
		await other.text(`/deletebot ${botId}`);
		expect(other.lastBot().text).toMatch(/not your bot/);

		await owner.text(`/deletebot ${botId}`);
		expect(owner.lastBot().text).toMatch(/deleted/);
		expect(await sessionUserId(h.env, fresh)).toBe(null);
	});

	it('refuses unverified accounts', async () => {
		const guest = await h.webUser({ registered: false });
		await guest.text('/newbot Sneaky');
		expect(guest.lastBot().text).toMatch(/Verify your account/);
	});

	it('gives a bot its owner’s NSFW setting and no age, whatever its program asks for', async () => {
		const { createUserBot } = await import('../src/platform/bots/index.js');
		const { getUser } = await import('../src/core/user.js');
		const teen = await h.webUser({ age: 16 });
		const adult = await h.webUser({ age: 30, nsfw: true });
		const a = await createUserBot(h.env, await getUser(h.env, teen.id), 'TeenBot');
		const b = await createUserBot(h.env, await getUser(h.env, adult.id), 'AdultBot');
		expect((await getUser(h.env, a.userId)).profile.nsfwEnabled).toBeFalsy();
		expect((await getUser(h.env, b.userId)).profile.nsfwEnabled).toBe(true);

		for (const bot of [a, b]) expect((await getUser(h.env, bot.userId)).profile.age ?? null).toBe(null);

		// With its token it can't give itself an age or 18+ either.
		const { handleApiRequest } = await import('../src/handlers/api/auth.js');
		const headers = { Authorization: `Bearer ${a.token}`, 'Content-Type': 'application/json' };
		await handleApiRequest(new Request('https://puretalk.test/api/profile/update', { method: 'POST', headers, body: JSON.stringify({ age: 40, nsfwEnabled: true }) }), h.env, h.ctx);
		expect(await h.db.prepare('SELECT age, nsfw_enabled FROM users WHERE id = ?').bind(a.userId).first()).toEqual({ age: null, nsfw_enabled: 0 });

		// Someone reads what a bot hears: only a teen's bot gets into the Teens Lounge.
		const { botJoin } = await import('../src/platform/bots/rooms.js');
		expect((await botJoin(h.env, a.userId, 'lobby_teens_sfw')).ok).toBe(true);
		expect(await botJoin(h.env, b.userId, 'lobby_teens_sfw')).toMatchObject({ error: 'no_access' });

		// The teen's bot can't get into the NSFW Den.
		const teenBot = await connectBot(a.userId);
		await teenBot.frame({ type: 'action', data: 'join_lobby_global_nsfw_den' });
		expect((await h.db.prepare('SELECT group_id FROM users WHERE id = ?').bind(a.userId).first()).group_id).not.toBe('global_nsfw_den');
	});

	it('keeps a bot in step when its owner turns NSFW on or off later', async () => {
		const { createUserBot } = await import('../src/platform/bots/index.js');
		const { getUser } = await import('../src/core/user.js');
		const owner = await h.webUser({ age: 28, nsfw: false });
		const made = await createUserBot(h.env, await getUser(h.env, owner.id), 'TetrisDen');
		const bot = await connectBot(made.userId);
		const room = async () => (await h.db.prepare('SELECT group_id FROM users WHERE id = ?').bind(made.userId).first()).group_id;
		const updateProfile = async (body) => {
			const { handleApiRequest } = await import('../src/handlers/api/auth.js');
			const res = await handleApiRequest(
				new Request('https://puretalk.test/api/profile/update', {
					method: 'POST',
					headers: { Authorization: `Bearer ${owner.session}`, 'Content-Type': 'application/json' },
					body: JSON.stringify(body),
				}),
				h.env,
				h.ctx,
			);
			expect(res.status).toBe(200);
			await h.settle();
		};

		await bot.frame({ type: 'action', data: 'join_lobby_global_nsfw_den' });
		expect(await room()).not.toBe('global_nsfw_den');

		// The owner turns NSFW on: the bot can go into the Den now, without being recreated.
		await updateProfile({ nsfwEnabled: true });
		expect((await getUser(h.env, made.userId)).profile.nsfwEnabled).toBe(true);
		await new Promise((r) => setTimeout(r, 850)); // the router ignores a second join within 800 ms
		await bot.frame({ type: 'action', data: 'join_lobby_global_nsfw_den' });
		expect(await room()).toBe('global_nsfw_den');

		// And off again: the bot leaves the 18+ room.
		await updateProfile({ nsfwEnabled: false });
		expect((await getUser(h.env, made.userId)).profile.nsfwEnabled).toBeFalsy();
		expect(await room()).not.toBe('global_nsfw_den');
		const inDen = await h.db.prepare("SELECT 1 FROM room_members WHERE user_id = ? AND room_id = 'global_nsfw_den'").bind(made.userId).first();
		expect(inDen).toBeFalsy();
	});

	it('has a REST API for the same', async () => {
		const owner = await h.webUser();
		const worker = (await import('../src/index.js')).default;
		const call = (method, path, body) =>
			worker.fetch(
				new Request(`https://puretalk.test${path}`, {
					method,
					headers: { Authorization: `Bearer ${owner.session}`, 'Content-Type': 'application/json' },
					body: body ? JSON.stringify(body) : undefined,
				}),
				h.env,
				h.ctx,
			);
		const created = await (await call('POST', '/api/bots', { name: 'RestBot' })).json();
		expect(created.token).toMatch(/^bot_/);
		expect((await (await call('GET', '/api/bots')).json()).bots.map((b) => b.name)).toEqual(['RestBot']);
		const rotated = await (await call('POST', `/api/bots/${created.id}/token`)).json();
		expect(rotated.token).not.toBe(created.token);
		expect((await call('DELETE', `/api/bots/${created.id}`)).status).toBe(200);
		expect((await call('POST', `/api/bots/${created.id}/token`)).status).toBe(404);
	});
});

describe('running bots', () => {
	it('joins a lounge and chats with Telegram and web users, labelled as a bot', async () => {
		const { createBot } = await import('../src/platform/bots/index.js');
		const { userId } = await createBot(h.env, { name: 'EchoBot' });
		const bot = await connectBot(userId);

		const tg = await h.telegramUser(3330010);
		await tg.click('join_lobby_global_sfw_lounge');
		const web = await h.webUser();
		const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
		await dispatchCallback(h.env, web.id, 'join_lobby_global_sfw_lounge');
		await bot.frame({ type: 'action', data: 'join_lobby_global_sfw_lounge' });

		await web.text('ping bot');
		expect(bot.texts().some((t) => /ping bot/.test(t))).toBe(true);

		await bot.frame({ type: 'send', client_id: 'b1', text: 'pong from bot' });
		expect(web.botMessages().some((m) => /🤖/.test(m.text) && /EchoBot/.test(m.text) && /pong from bot/.test(m.text))).toBe(true);
		expect(tg.calls('sendMessage').some((c) => /🤖/.test(c.body.text) && /pong from bot/.test(c.body.text))).toBe(true);
	});

	it('shows bots as bots in /who and the web member list, after the people', async () => {
		const { createBot } = await import('../src/platform/bots/index.js');
		const { userId } = await createBot(h.env, { name: 'QuizBot' });
		const bot = await connectBot(userId);
		const tg = await h.telegramUser(3330020, { nickname: 'Tina' });
		await tg.click('join_lobby_global_sfw_lounge');
		const web = await h.webUser({ profile: { nickname: 'Wes' } });
		const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
		await dispatchCallback(h.env, web.id, 'join_lobby_global_sfw_lounge');
		await bot.frame({ type: 'action', data: 'join_lobby_global_sfw_lounge' });

		await tg.click('group_who');
		const who = tg.calls('sendMessage').concat(tg.calls('editMessageText')).at(-1).body;
		expect(who.text).toMatch(/People: <b>2<\/b> · 🤖 Bots: <b>1<\/b>/); // Telegram's list includes the viewer
		expect(who.text).toMatch(/🤖 <b>QuizBot<\/b> <i>\(bot\)<\/i>/);
		expect(who.text.indexOf('Wes')).toBeLessThan(who.text.indexOf('QuizBot'));
		expect(who.reply_markup.inline_keyboard.flat().some((b) => b.text === '🤖 QuizBot')).toBe(true);

		const { handleApiRequest } = await import('../src/handlers/api/auth.js');
		const res = await handleApiRequest(new Request('https://puretalk.test/api/rooms/roster', { headers: { Authorization: `Bearer ${web.session}` } }), h.env, h.ctx);
		const { roster } = await res.json();
		expect(roster.map((m) => [m.name, !!m.isBot])).toEqual([
			['Tina', false],
			['QuizBot', true],
		]);

		const card = await handleApiRequest(
			new Request(`https://puretalk.test/api/rooms/member?targetId=${userId}`, { headers: { Authorization: `Bearer ${web.session}` } }),
			h.env,
			h.ctx,
		);
		expect((await card.json()).cardData.target.isBot).toBe(true);
	});

	it('lists a bot in /who in every room it is in, not only its current one', async () => {
		const { createBot } = await import('../src/platform/bots/index.js');
		const { botJoin } = await import('../src/platform/bots/rooms.js');
		const { userId } = await createBot(h.env, { name: 'TwoRoomBot' });
		expect((await botJoin(h.env, userId, 'global_sfw_lounge', { home: true })).ok).toBe(true);
		// Its current room is another one now (a Telegram group's admins added it there, say).
		const { getUser, saveUser } = await import('../src/lib/db.js');
		const u = await getUser(h.env, userId);
		await saveUser(h.env, userId, { ...u, groupId: 'tg_n100200300' });
		const tg = await h.telegramUser(3330030, { nickname: 'Lou' });
		await tg.click('join_lobby_global_sfw_lounge');
		await tg.click('group_who');
		const who = tg.calls('sendMessage').concat(tg.calls('editMessageText')).at(-1).body;
		expect(who.text).toMatch(/🤖 <b>TwoRoomBot<\/b>/);
	});

	it('keeps bots out of random 1-on-1 matching', async () => {
		const { createBot } = await import('../src/platform/bots/index.js');
		const { userId } = await createBot(h.env, { name: 'Lonely' });
		const bot = await connectBot(userId);
		await bot.frame({ type: 'action', data: 'search_global' });
		expect((await h.db.prepare('SELECT state FROM users WHERE id = ?').bind(userId).first()).state).not.toBe('searching');
		expect(bot.events.some((e) => e.type === 'callback_answer' && /cannot use random/.test(e.text))).toBe(true);
	});

	it('is not swept out of rooms for inactivity', async () => {
		const { createBot } = await import('../src/platform/bots/index.js');
		const { userId } = await createBot(h.env, { name: 'Sleepy' });
		const bot = await connectBot(userId);
		await bot.frame({ type: 'action', data: 'join_lobby_global_sfw_lounge' });
		await h.db.prepare('UPDATE users SET last_action_ts = 1 WHERE id = ?').bind(userId).run();
		const { sweepInactiveRoomMembers } = await import('../src/core/groups.js');
		await sweepInactiveRoomMembers(h.env, BOT_TOKEN);
		expect((await h.db.prepare('SELECT group_id FROM users WHERE id = ?').bind(userId).first()).group_id).toBe('global_sfw_lounge');
	});

	it('leaves its rooms when its program has not been connected for days, and its owner is told', async () => {
		const { sweepSilentBots, BEAT_WRITE_MS } = await import('../src/platform/bots/index.js');
		const { botJoin, botRooms } = await import('../src/platform/bots/rooms.js');
		const owner = await h.webUser({ profile: { nickname: 'Maker' } });
		await owner.text('/newbot Ghost');
		const ghost = owner.lastBot().text.match(/ID: ([0-9a-f-]{36})/)[1];
		await owner.text('/newbot Alive');
		const alive = owner.lastBot().text.match(/ID: ([0-9a-f-]{36})/)[1];
		for (const id of [ghost, alive]) {
			expect((await botJoin(h.env, id, 'global_sfw_lounge', { home: true })).ok).toBe(true);
			expect((await botJoin(h.env, id, 'lobby_casino_sfw')).ok).toBe(true);
		}

		const DAY = 24 * 60 * 60 * 1000;
		const now = Date.now();
		// Alive's program is connected and quiet: its socket's heartbeat keeps it in.
		await h.db.prepare('UPDATE bots SET last_seen = ? WHERE user_id = ?').bind(now - 3 * DAY, ghost).run();
		await h.db.prepare('UPDATE bots SET last_seen = ? WHERE user_id = ?').bind(now - BEAT_WRITE_MS, alive).run();
		// Not long enough yet: nobody goes.
		expect(await sweepSilentBots(h.env, BOT_TOKEN, now - 1.5 * DAY)).toBe(0);
		expect(await sweepSilentBots(h.env, BOT_TOKEN, now)).toBe(1);

		expect(await botRooms(h.env, ghost)).toEqual([]);
		expect((await h.db.prepare('SELECT state, group_id FROM users WHERE id = ?').bind(ghost).first()).group_id).toBeNull();
		expect((await botRooms(h.env, alive)).sort()).toEqual(['global_sfw_lounge', 'lobby_casino_sfw']);
		expect(owner.lastBot().text).toMatch(/Ghost left its 2 room\(s\).*2 days/);

		// Its program comes back: it is alive again and can rejoin.
		const back = await connectBot(ghost);
		await back.frame({ type: 'ping' });
		expect((await h.db.prepare('SELECT last_seen FROM bots WHERE user_id = ?').bind(ghost).first()).last_seen).toBeGreaterThan(now - 60000);
		await back.frame({ type: 'action', data: 'bot_join_global_sfw_lounge' });
		expect(await botRooms(h.env, ghost)).toEqual(['global_sfw_lounge']);
		expect(await sweepSilentBots(h.env, BOT_TOKEN)).toBe(0);
	});

	it('never sweeps built-in bots, and /mybots shows which bots are running', async () => {
		const { createBot, sweepSilentBots } = await import('../src/platform/bots/index.js');
		const { botJoin, botRooms } = await import('../src/platform/bots/rooms.js');
		const { userId: inside } = await createBot(h.env, { name: 'Inside', kind: 'welcome' });
		expect((await botJoin(h.env, inside, 'global_sfw_lounge')).ok).toBe(true);
		await h.db.prepare('UPDATE bots SET last_seen = 1, created_at = 1 WHERE user_id = ?').bind(inside).run();
		expect(await sweepSilentBots(h.env, BOT_TOKEN)).toBe(0);
		expect(await botRooms(h.env, inside)).toEqual(['global_sfw_lounge']);

		const owner = await h.webUser({ profile: { nickname: 'Watcher' } });
		await owner.text('/newbot Never');
		await owner.text('/newbot Running');
		const running = owner.lastBot().text.match(/ID: ([0-9a-f-]{36})/)[1];
		await (await connectBot(running)).frame({ type: 'ping' });
		await h.db.prepare("UPDATE bots SET last_seen = NULL WHERE name = 'Never'").run();
		await owner.text('/mybots');
		const list = owner.lastBot().text;
		expect(list).toMatch(/Never .*never connected/);
		expect(list).toMatch(/Running .*🟢 running/);
	});

	it('in every room (/boteverywhere): joins each permanent room past its entry rules, never the jails', async () => {
		const { createBot, setBotEverywhere } = await import('../src/platform/bots/index.js');
		const { botRooms, placeEverywhereBots } = await import('../src/platform/bots/rooms.js');
		const { PERMANENT_LOBBIES } = await import('../src/config/lobbies.js');
		const { userId } = await createBot(h.env, { name: 'React', profile: { age: '30', nsfwEnabled: true, ageMin: 18 } });
		const { userId: sfwOnly } = await createBot(h.env, { name: 'Tame', profile: { age: '30', nsfwEnabled: false, ageMin: 18 } });
		await h.db.prepare('UPDATE bots SET last_seen = ?').bind(Date.now()).run(); // both programs run
		const admin = { id: 'admin', isAdmin: true };
		await setBotEverywhere(h.env, admin, userId, true);
		await setBotEverywhere(h.env, admin, sfwOnly, true);
		await placeEverywhereBots(h.env);

		const rooms = new Set(await botRooms(h.env, userId));
		const jails = ['sfw_jail', 'nsfw_jail'];
		for (const l of PERMANENT_LOBBIES) expect(rooms.has(l.id)).toBe(!jails.includes(l.id));
		expect(rooms.has('lobby_casino_sfw') && rooms.has('lobby_casino_nsfw') && rooms.has('lobby_tech_sfw')).toBe(true);
		const tame = new Set(await botRooms(h.env, sfwOnly));
		for (const l of PERMANENT_LOBBIES) expect(tame.has(l.id)).toBe(l.type === 'sfw' && !jails.includes(l.id));

		// Nothing more to do on the next tick; off: back to only the rooms anyone may enter.
		expect(await placeEverywhereBots(h.env)).toBe(0);
		await setBotEverywhere(h.env, admin, userId, false);
		const after = new Set(await botRooms(h.env, userId));
		expect(after.has('lobby_casino_sfw') && after.has('global_nsfw_den')).toBe(true);
		expect(after.has('lobby_tech_sfw') || after.has('lobby_teens_sfw')).toBe(false);
	});

	it('/cleanbots shows abandoned bots and deletes them only on a tap, never one with coins', async () => {
		const { createBot } = await import('../src/platform/bots/index.js');
		await h.telegramUser(1);
		const member = await h.webUser({ age: 30 });
		const make = async (name, ownerId, days, coins = 0) => {
			const { userId } = await createBot(h.env, { name, ownerId });
			await h.db.prepare('UPDATE bots SET created_at = ? WHERE user_id = ?').bind(Date.now() - days * 86400000, userId).run();
			await h.db.prepare('UPDATE users SET coins = ? WHERE id = ?').bind(coins, userId).run();
			return userId;
		};
		const adminId = (await h.db.prepare("SELECT id FROM identities WHERE telegram_id = '1'").first()).id;
		const [old, theirs, rich, fresh] = [await make('OldOne', adminId, 20), await make('Theirs', member.id, 20), await make('Rich', adminId, 20, 5), await make('Fresh', adminId, 3)];
		const { handleBotAdmin, cleanupScreen } = await import('../src/platform/bots/index.js');
		const left = async () => (await Promise.all([old, theirs, rich, fresh].map((id) => h.db.prepare('SELECT 1 FROM bots WHERE user_id = ?').bind(id).first()))).map(Boolean);
		const screen = await cleanupScreen(h.env, { id: adminId });
		expect(screen.txt).toMatch(/OldOne/);
		expect(screen.txt).toMatch(/Theirs.*member/);
		expect(screen.txt).not.toMatch(/Rich|Fresh/);
		expect(await handleBotAdmin(h.env, { id: member.id }, 'botclean_all')).toBe(null);
		expect(await left()).toEqual([true, true, true, true]);
		await handleBotAdmin(h.env, { id: adminId, isAdmin: true }, 'botclean_mine');
		expect(await left()).toEqual([false, true, true, true]);
		await handleBotAdmin(h.env, { id: adminId, isAdmin: true }, 'botclean_all');
		expect(await left()).toEqual([false, false, true, true]);
	});

	it('confirms each message a bot sends, and ignores one resent after a reconnect (no repeat, no spam ban)', async () => {
		const { createBot } = await import('../src/platform/bots/index.js');
		const { userId } = await createBot(h.env, { name: 'Flaky' });
		const bot = await connectBot(userId);
		await bot.frame({ type: 'action', data: 'join_lobby_global_sfw_lounge' });
		const lou = await h.webUser({ age: 30 });
		await lou.frame({ type: 'action', data: 'join_lobby_global_sfw_lounge' });

		const heard = () => lou.botMessages().filter((m) => /are you still there/.test(m.text)).length;
		const acks = () => bot.events.filter((e) => e.type === 'ack' && e.client_id === 'c1');
		for (let i = 0; i < 4; i++) await bot.frame({ type: 'send', client_id: 'c1', text: 'are you still there?' });
		expect(heard()).toBe(1);
		expect(acks().map((a) => !!a.duplicate)).toEqual([false, true, true, true]);
		expect(await h.db.prepare('SELECT 1 FROM banned_users WHERE user_id = ?').bind(userId).first()).toBeFalsy();
		// A refused message is confirmed too, so the bot doesn't keep resending it.
		await bot.frame({ type: 'send', client_id: 'c2', room: 'global_sfw_lounge', media: { kind: 'animation', url: 'https://media.redgifs.com/Abc-def.mp4' } });
		expect(bot.events.some((e) => e.type === 'ack' && e.client_id === 'c2')).toBe(true);
	});

	it('still supports built-in bots that run inside the server', async () => {
		const { BUILTIN, runBuiltinBots } = await import('../src/platform/bots/index.js');
		const seen = [];
		BUILTIN.testkind = {
			name: 'Inside',
			async tick(bot) {
				await bot.action('join_lobby_global_sfw_lounge');
			},
			async onEvents(_bot, events) {
				seen.push(...events);
			},
		};
		try {
			await runBuiltinBots(h.env);
			const row = await h.db.prepare("SELECT user_id FROM bots WHERE kind = 'testkind'").first();
			expect((await h.db.prepare('SELECT group_id FROM users WHERE id = ?').bind(row.user_id).first()).group_id).toBe('global_sfw_lounge');
			expect(seen.some((e) => e.type === 'message')).toBe(true);
		} finally {
			delete BUILTIN.testkind;
		}
	});
});

describe('what bots see', () => {
	it('gets the text exactly as typed, even from premium users (who get ✨ styling)', async () => {
		const { createBot } = await import('../src/platform/bots/index.js');
		const { userId } = await createBot(h.env, { name: 'Matcher' });
		const bot = await connectBot(userId);
		await bot.frame({ type: 'action', data: 'join_lobby_global_sfw_lounge' });
		const vip = await h.telegramUser(3330099, { nickname: 'Vip' });
		await h.db.prepare('UPDATE users SET is_premium = 1, premium_until = ? WHERE id = ?').bind(Date.now() + 86400000, vip.id).run();
		await vip.click('join_lobby_global_sfw_lounge');
		await new Promise((r) => setTimeout(r, 850));
		await vip.text('!hangman');
		const got = bot.events.filter((e) => e.type === 'message').map((e) => e.message).find((m) => m.meta?.kind === 'relay');
		expect(got.text).toMatch(/✨/);
		expect(got.meta.text).toBe('!hangman');
	});
});

describe('bots in Truth or Dare', () => {
	it('when the bottle lands on a bot, PureTalk picks for it and asks it in the room; its answer goes to the room', async () => {
		const { createBot } = await import('../src/platform/bots/index.js');
		const { userId } = await createBot(h.env, { name: 'Melissa' });
		const bot = await connectBot(userId);
		await bot.frame({ type: 'action', data: 'join_lobby_global_sfw_lounge' });
		const dan = await h.telegramUser(7301, { nickname: 'Dan' });
		await dan.click('join_lobby_global_sfw_lounge');
		await h.db.prepare('UPDATE users SET coins = 500, last_action_ts = ? WHERE id IN (?, ?)').bind(Date.now(), dan.id, userId).run();
		const { getRoom, saveRoom } = await import('../src/lib/db.js');
		const meta = await getRoom(h.env, 'global_sfw_lounge');
		meta.lastVictimId = dan.id; // so it lands on the bot
		await saveRoom(h.env, 'global_sfw_lounge', meta);

		await new Promise((r) => setTimeout(r, 850)); // taps within 800 ms of the join are ignored
		await dan.click('game_spin');
		await h.settle();
		const ask = bot.events.filter((e) => e.type === 'message' && e.message.meta?.kind === 'relay' && /Spin the bottle/.test(e.message.meta?.sender?.name || '')).at(-1);
		expect(ask).toBeTruthy();
		expect(ask.message.meta.text).toMatch(/^Melissa, (truth|dare): /);
		expect(ask.message.meta.room_id).toBe('global_sfw_lounge');
		expect(dan.calls('sendMessage').some((c) => /Melissa/.test(c.body.text || '') && /(Truth|Dare)/i.test(c.body.text || ''))).toBe(true);

		await bot.frame({ type: 'send', client_id: 'a1', text: 'My answer: pineapple pizza.', reply_to: ask.message.message_id });
		expect(dan.calls('sendMessage').some((c) => /pineapple pizza/.test(c.body.text || ''))).toBe(true);
	});
});
