// Telegram groups as PureTalk rooms (src/platform/telegram-groups): safety, connecting,
// light accounts, bots in the group, who may talk across, joining from PureTalk,
// bans, the posting limit, and disconnecting.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h;
let updateId = 900000;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

const GROUP = -1001234567;
const ROOM = 'tg_n1001234567';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function update(payload) {
	const { processUpdate } = await import('../src/handlers/update.js');
	await processUpdate({ update_id: updateId++, ...payload }, h.env, h.ctx);
	await h.settle();
}
const chat = { id: GROUP, type: 'supergroup', title: 'Chess Club' };
const from = (id, first = `User${id}`) => ({ id, is_bot: false, first_name: first, language_code: 'en' });
let msgId = 1;
const say = (userId, text, extra = {}) => update({ message: { message_id: msgId++, date: Math.floor(Date.now() / 1000), chat, from: from(userId), text, ...extra } });
const press = (userId, data, messageId = 1) => update({ callback_query: { id: `cbg${updateId}`, from: from(userId), data, message: { message_id: messageId, chat } } });
const groupPosts = () => h.telegram.to(GROUP).filter((c) => /^send|copyMessage/.test(c.method));
const lastGroupText = () => groupPosts().at(-1)?.body.text || '';

async function connected() {
	h.telegram.setAdmins(GROUP, [7001]);
	await say(7001, '/puretalk');
	await press(7001, 'tgg_connect');
	return h.db.prepare('SELECT * FROM tg_groups WHERE chat_id = ?').bind(String(GROUP)).first();
}
async function botIn(room) {
	const { createBot } = await import('../src/platform/bots/index.js');
	const { userId } = await createBot(h.env, { name: 'HangBot' });
	const events = [];
	h.hub.add(userId, { send: (s) => events.push(JSON.parse(s)) });
	const { handleWebFrame } = await import('../src/platform/web/inbound.js');
	const frame = (f) => handleWebFrame(h.env, userId, f, h.ctx, (e) => events.push(e)).then(() => h.settle());
	await frame({ type: 'action', data: `join_lobby_${room}` });
	return { userId, frame, texts: () => events.filter((e) => e.type === 'message').map((e) => e.message.text || '') };
}

describe('safety', () => {
	it('never treats a group as a person, and removing the bot from a group touches no account', async () => {
		const tom = await h.telegramUser(7101, { nickname: 'Tom' });
		await say(7101, 'hello group');
		expect(await h.db.prepare('SELECT 1 FROM identities WHERE telegram_id = ?').bind(String(GROUP)).first()).toBeFalsy();
		expect(groupPosts()).toHaveLength(0); // not connected: quiet

		await update({ my_chat_member: { chat, from: from(7101), date: 0, old_chat_member: { status: 'member' }, new_chat_member: { status: 'kicked', user: { id: 1, is_bot: true } } } });
		expect(await h.db.prepare('SELECT id FROM users WHERE id = ?').bind(tom.id).first()).toBeTruthy();
	});
});

describe('connecting a group', () => {
	it('only group admins can connect; the group gets a room, a quiet seat, and a note', async () => {
		h.telegram.setAdmins(GROUP, [7001]);
		await say(7002, '/puretalk');
		expect(lastGroupText()).toMatch(/Only this group's admins/);
		const g = await connected();
		expect(g).toMatchObject({ room_id: ROOM, status: 'active', visibility: 'private', audience: 'adults', bots_allowed: 1 });
		expect(lastGroupText()).toMatch(/Chess Club is connected to PureTalk/);
		const seat = await h.db.prepare('SELECT state, group_id FROM users WHERE id = ?').bind(g.seat_id).first();
		expect(seat).toEqual({ state: 'in_group', group_id: ROOM });
		expect(groupPosts().some((c) => /Welcome to/.test(c.body.text || ''))).toBe(false);
	});

	it("a group admin adds their own bot; it plays with everyone, even light accounts, and its replies land in the group", async () => {
		await connected();
		const { createBot } = await import('../src/platform/bots/index.js');
		const adminAcc = await h.db.prepare('SELECT id FROM identities WHERE telegram_id = ?').bind('7001').first();
		const mine = await createBot(h.env, { name: 'HangBot', ownerId: adminAcc.id });
		const stranger = await botIn(ROOM); // nobody added it, its owner isn't in the group
		expect((await h.db.prepare('SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ?').bind(ROOM, stranger.userId).first())).toBeFalsy();

		await press(7001, 'tgg_botsmenu');
		const screen = h.telegram.to(GROUP, 'editMessageText').at(-1).body;
		expect(screen.text).toMatch(/Bots in Chess Club/);
		expect(screen.text).toMatch(new RegExp(`room=\\"${ROOM}\\"|room="${ROOM}"`));
		expect(screen.reply_markup.inline_keyboard.flat().map((b) => b.callback_data)).toContain(`tgg_badd_${mine.userId}`);
		await press(7001, `tgg_badd_${mine.userId}`);
		expect(await h.db.prepare('SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ?').bind(ROOM, mine.userId).first()).toBeTruthy();

		// The bot's program (it lives in the Lounge too) hears the group, even a light account…
		const events = [];
		h.hub.add(mine.userId, { send: (x) => events.push(JSON.parse(x)) });
		const { handleWebFrame } = await import('../src/platform/web/inbound.js');
		const frame = (f) => handleWebFrame(h.env, mine.userId, f, h.ctx, (e) => events.push(e)).then(() => h.settle());
		await frame({ type: 'action', data: 'join_lobby_global_sfw_lounge' });
		const before = groupPosts().length;
		await say(7050, '!hangman');
		const light = await h.db.prepare('SELECT u.group_only, u.setup_completed FROM users u JOIN identities i ON i.id = u.id WHERE i.telegram_id = ?').bind('7050').first();
		expect(light).toEqual({ group_only: 1, setup_completed: 0 });
		const heard = events.filter((e) => e.type === 'message' && /!hangman/.test(e.message.text || '')).at(-1);
		expect(heard).toBeTruthy();
		expect(groupPosts().length).toBe(before); // the member's own message isn't posted back

		// …and answers it without saying which room: it goes to the group, not the Lounge.
		await frame({ type: 'send', client_id: 'b1', text: 'Guess a letter: _ _ _ _', reply_to: heard.message.message_id });
		expect(lastGroupText()).toMatch(/HangBot.*Guess a letter/s);

		await press(7001, `tgg_brm_${mine.userId}`);
		expect(await h.db.prepare('SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ?').bind(ROOM, mine.userId).first()).toBeFalsy();
	});
});

describe('PureTalk people in a group room', () => {
	it('private by default; invite link lets fitting people in, with a notice; only profiled members reach them', async () => {
		await connected();
		const web = await h.webUser({ age: 30, nsfw: true, profile: { nickname: 'Kenji' } }); // adults rooms allow NSFW
		const { handleGroupPayload } = await import('../src/handlers/message.js');
		await handleGroupPayload(ROOM, web.id, (await (await import('../src/core/user.js')).getUser(h.env, web.id)), h.env, h.env.BOT_TOKEN, h.ctx);
		await h.settle();
		expect(web.lastBot().text).toMatch(/private/);

		await press(7001, 'tgg_vis'); // private -> invite
		const { getUser } = await import('../src/core/user.js');
		await handleGroupPayload(ROOM, web.id, await getUser(h.env, web.id), h.env, h.env.BOT_TOKEN, h.ctx);
		await h.settle();
		expect((await h.db.prepare('SELECT group_id FROM users WHERE id = ?').bind(web.id).first()).group_id).toBe(ROOM);
		expect(web.botMessages().some((m) => /Chess Club is a Telegram group/.test(m.text || ''))).toBe(true);

		await web.text('hi Chess Club!');
		expect(lastGroupText()).toMatch(/Kenji.*hi Chess Club!/s);

		// A member without a profile: PureTalk people don't see them (they're nudged once).
		await say(7060, 'who is this?');
		expect(web.botMessages().some((m) => /who is this/.test(m.text || ''))).toBe(false);
		expect(lastGroupText()).toMatch(/set up your profile/i);

		// A member with an adult profile: shown as "Name · 👥 Chess Club".
		const ana = await h.telegramUser(7061, { nickname: 'Ana', age: '26' });
		await say(7061, 'welcome Kenji');
		expect(web.botMessages().some((m) => /Ana.*Chess Club/s.test(m.text || '') && /welcome Kenji/.test(m.text || ''))).toBe(true);
		// …and her own chat with the bot is untouched by the group.
		expect((await h.db.prepare('SELECT group_id FROM users WHERE id = ?').bind(ana.id).first()).group_id).toBeNull();
	});

	it('changing the audience moves people who no longer fit out; /ptban removes and keeps out', async () => {
		await connected();
		await press(7001, 'tgg_vis');
		await press(7001, 'tgg_vis'); // -> open
		const web = await h.webUser({ age: 30, nsfw: true, profile: { nickname: 'Kenji' } }); // adults rooms allow NSFW
		const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
		await dispatchCallback(h.env, web.id, `join_lobby_${ROOM}`);
		await h.settle();
		expect((await h.db.prepare('SELECT group_id FROM users WHERE id = ?').bind(web.id).first()).group_id).toBe(ROOM);
		const { getUser } = await import('../src/core/user.js');
		const { openGroupsFor } = await import('../src/platform/telegram-groups/index.js');
		expect((await openGroupsFor(h.env, await getUser(h.env, web.id))).map((g) => g.roomId)).toEqual([ROOM]);

		await web.text('anyone up for blitz?');
		const post = groupPosts().at(-1);
		await say(7001, '/ptban', { reply_to_message: { message_id: post.result.message_id, chat, text: post.body.text } });
		expect(lastGroupText()).toMatch(/Kenji.*can't come back/s);
		expect((await h.db.prepare('SELECT group_id FROM users WHERE id = ?').bind(web.id).first()).group_id).not.toBe(ROOM);
		await sleep(850);
		await dispatchCallback(h.env, web.id, `join_lobby_${ROOM}`);
		await h.settle();
		expect((await h.db.prepare('SELECT group_id FROM users WHERE id = ?').bind(web.id).first()).group_id).not.toBe(ROOM);

		// Teens room: an adult visitor can't join.
		await h.db.prepare('DELETE FROM tg_group_bans').run();
		await press(7001, 'tgg_aud'); // adults -> teens
		const { checkJoin } = await import('../src/platform/telegram-groups/index.js');
		expect((await checkJoin(h.env, await getUser(h.env, web.id), ROOM)).ok).toBe(false);
	});
});

describe('limits and leaving', () => {
	it('posts at most 15 a minute into the group and bundles the rest', async () => {
		const g = await connected();
		const { sendMessageHTML } = await import('../src/lib/telegram.js');
		h.telegram.reset();
		await h.db.prepare('UPDATE tg_groups SET post_window_start = 0, post_window_count = 0').run(); // a fresh minute
		for (let i = 0; i < 20; i++) await sendMessageHTML(g.seat_id, `line ${i}`, h.env.BOT_TOKEN);
		expect(groupPosts()).toHaveLength(15);
		const waiting = await h.db.prepare('SELECT COUNT(*) n FROM tg_group_outbox').first();
		expect(waiting.n).toBe(5);
		const { groupsTick } = await import('../src/platform/telegram-groups/index.js');
		await h.db.prepare('UPDATE tg_groups SET post_window_start = 0').run(); // a minute later
		await groupsTick(h.env);
		expect(groupPosts()).toHaveLength(16);
		expect(lastGroupText()).toMatch(/line 15[\s\S]*line 19/);
	});

	it('removing the bot disconnects the group and moves PureTalk people out', async () => {
		await connected();
		await press(7001, 'tgg_vis');
		await press(7001, 'tgg_vis');
		const web = await h.webUser({ age: 30, nsfw: true });
		const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
		await dispatchCallback(h.env, web.id, `join_lobby_${ROOM}`);
		await h.settle();
		await update({ my_chat_member: { chat, from: from(7001), date: 0, old_chat_member: { status: 'member' }, new_chat_member: { status: 'left', user: { id: 1, is_bot: true } } } });
		expect((await h.db.prepare('SELECT status FROM tg_groups').first()).status).toBe('disconnected');
		expect((await h.db.prepare('SELECT group_id FROM users WHERE id = ?').bind(web.id).first()).group_id).not.toBe(ROOM);
	});

	it('shows the room id where bots are made: the group, /roomid, /rooms and /newbot', async () => {
		await connected();
		expect(groupPosts().some((c) => c.body.text?.includes(`<code>${ROOM}</code>`))).toBe(true); // the connected note
		await say(7001, '/roomid');
		expect(lastGroupText()).toContain(`<code>${ROOM}</code>`);
		const dan = await h.telegramUser(7001, { nickname: 'Dan', age: '33' });
		await dan.text('/rooms');
		expect(dan.lastText()).toMatch(new RegExp(`Chess Club: <code>${ROOM}</code>`));
		await h.db.prepare("UPDATE users SET account_status = 'registered' WHERE id = ?").bind(dan.id).run();
		await dan.text('/newbot QuizBot');
		expect(dan.lastText()).toMatch(/QuizBot<\/b> is ready[\s\S]*Rooms for your bots[\s\S]*Chess Club/);
	});

	it('a light account becomes a normal one when they open the bot privately', async () => {
		await connected();
		await say(7070, 'hi');
		const row = () => h.db.prepare('SELECT u.group_only FROM users u JOIN identities i ON i.id = u.id WHERE i.telegram_id = ?').bind('7070').first();
		expect((await row()).group_only).toBe(1);
		await update({ message: { message_id: 1, date: Math.floor(Date.now() / 1000), chat: { id: 7070, type: 'private' }, from: from(7070), text: '/start' } });
		expect((await row()).group_only).toBe(0);
	});
});

describe('a bot in every group (/boteverywhere)', () => {
	it('joins every group, teens too, only while it runs; SFW media only there; group admins can still remove it', async () => {
		await connected();
		await press(7001, 'tgg_aud'); // adults -> teens
		const bots = await import('../src/platform/bots/index.js');
		const { placeEverywhereBots } = await import('../src/platform/bots/rooms.js');
		const { userId } = await bots.createBot(h.env, { name: 'React' }); // an adult account
		const inRoom = async () => !!(await h.db.prepare('SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ?').bind(ROOM, userId).first());
		const events = [];
		h.hub.add(userId, { send: (x) => events.push(JSON.parse(x)) });
		const { handleWebFrame } = await import('../src/platform/web/inbound.js');
		const frame = (f) => handleWebFrame(h.env, userId, f, h.ctx, (e) => events.push(e)).then(() => h.settle());

		// Normally an adult bot can't go into a teens group.
		await frame({ type: 'action', data: `bot_join_${ROOM}` });
		expect(await inRoom()).toBe(false);

		// Only admins may put a bot everywhere. Its program isn't running yet: not placed.
		expect((await bots.setBotEverywhere(h.env, { id: 'x', isAdmin: false }, userId, true)).ok).toBe(false);
		await h.db.prepare('UPDATE bots SET last_seen = 1 WHERE user_id = ?').bind(userId).run();
		expect((await bots.setBotEverywhere(h.env, { id: 'admin', isAdmin: true }, userId, true)).changed).toBe(0);
		expect(await inRoom()).toBe(false);

		// Running (its heartbeat; a ping just now was within the write throttle): the next tick puts it in.
		await h.db.prepare('UPDATE bots SET last_seen = ? WHERE user_id = ?').bind(Date.now(), userId).run();
		await placeEverywhereBots(h.env);
		expect(await inRoom()).toBe(true);

		// A teens room is SFW: 18+ media is refused, GIPHY goes through.
		const before = groupPosts().length;
		await frame({ type: 'send', client_id: 'r1', room: ROOM, media: { kind: 'animation', url: 'https://media.redgifs.com/Abc-def.mp4' } });
		expect(groupPosts().length).toBe(before);
		await frame({ type: 'send', client_id: 'g1', room: ROOM, media: { kind: 'animation', url: 'https://media.giphy.com/media/abc/giphy.gif' } });
		expect(groupPosts().length).toBe(before + 1);

		// The group's admins remove it: it stays out, until they add it back or unban everyone.
		await press(7001, `tgg_brm_${userId}`);
		expect(await inRoom()).toBe(false);
		await placeEverywhereBots(h.env);
		expect(await inRoom()).toBe(false);
		await press(7001, 'tgg_unbanall'); // people only: a bot switched off stays off
		await placeEverywhereBots(h.env);
		expect(await inRoom()).toBe(false);
		await press(7001, 'tgg_botsmenu');
		const row = h.telegram.to(GROUP, 'editMessageText').at(-1).body.reply_markup.inline_keyboard.flat().find((b) => b.text === '🚫 React');
		expect(row.callback_data).toBe(`tgg_badd_${userId}`);
		await press(7002, row.callback_data); // not a group admin
		expect(await inRoom()).toBe(false);
		await press(7001, row.callback_data);
		expect(await inRoom()).toBe(true);

		// Off: it leaves the groups it could only be in because of this.
		await bots.setBotEverywhere(h.env, { id: 'admin', isAdmin: true }, userId, false);
		expect(await inRoom()).toBe(false);
	});
});

const buttons = () => h.telegram.to(GROUP, 'editMessageText').at(-1).body.reply_markup.inline_keyboard.flat().map((b) => b.text);

describe('what a group’s admins switch', () => {
	it('sees only bots in use: offered by PureTalk’s admin, or their own; and a chosen one comes back when it runs again', async () => {
		await connected();
		const bots = await import('../src/platform/bots/index.js');
		const { botJoin, botLeave, placeGroupBots } = await import('../src/platform/bots/rooms.js');
		const mine = (await h.db.prepare("SELECT id FROM identities WHERE telegram_id = '7001'").first()).id;
		const other = await h.webUser({ age: 40 });
		const make = async (name, ownerId, seen = Date.now()) => {
			const { userId } = await bots.createBot(h.env, { name, ownerId });
			await h.db.prepare('UPDATE bots SET last_seen = ?, created_at = 1 WHERE user_id = ?').bind(seen, userId).run();
			return userId;
		};
		const chess = await make('Chess', other.id);
		await make('Hidden', other.id);
		await make('MyBot', mine);
		await make('MyDeadBot', mine, null);
		const gone = await make('GoneGame', other.id, Date.now() - 3 * 86400000);
		const admin = { id: 'a', isAdmin: true };
		expect((await bots.setBotOffered(h.env, { id: 'x' }, chess, true)).ok).toBe(false);
		await bots.handleBotAdmin(h.env, admin, `botoffer_${chess}`);
		await bots.setBotOffered(h.env, admin, gone, true);

		await press(7001, 'tgg_botsmenu');
		expect(buttons().filter((b) => /Chess|Hidden|MyBot|MyDead|Gone/.test(b))).toEqual(['🚫 Chess', '➕ Add MyBot']);

		// Offered isn't in: nobody hears it until an admin here switches it on.
		const seated = async () => !!(await h.db.prepare('SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ?').bind(ROOM, chess).first());
		expect((await botJoin(h.env, chess, ROOM)).ok).toBe(false);
		await placeGroupBots(h.env);
		expect(await seated()).toBe(false);
		await press(7001, `tgg_badd_${chess}`);
		expect(await seated()).toBe(true);

		// Taken out for being away, it returns once its program runs, without asking for the room.
		await botLeave(h.env, chess, ROOM);
		await h.db.prepare('UPDATE bots SET last_seen = 1 WHERE user_id = ?').bind(chess).run();
		await placeGroupBots(h.env);
		expect(await seated()).toBe(false);
		await h.db.prepare('UPDATE bots SET last_seen = ? WHERE user_id = ?').bind(Date.now(), chess).run();
		await placeGroupBots(h.env);
		expect(await seated()).toBe(true);
	});

	it('conversation prompts: on by default, off when an admin says so', async () => {
		await connected();
		await botIn('global_sfw_lounge');
		const { createBot } = await import('../src/platform/bots/index.js');
		const adminAcc = await h.db.prepare('SELECT id FROM identities WHERE telegram_id = ?').bind('7001').first();
		const mine = await createBot(h.env, { name: 'HangBot', ownerId: adminAcc.id });
		await press(7001, `tgg_badd_${mine.userId}`);
		const { handleGroupHeartbeat } = await import('../src/core/groups.js');
		let before = groupPosts().length;
		await handleGroupHeartbeat(h.env, true);
		expect(groupPosts().length).toBe(before + 1);

		await press(7001, 'tgg_prompts');
		expect(h.telegram.to(GROUP, 'editMessageText').at(-1).body.text).toMatch(/Conversation prompts: <b>off<\/b>/);
		before = groupPosts().length;
		await handleGroupHeartbeat(h.env, true);
		expect(groupPosts().length).toBe(before);
	});

	it('a bot switched off can’t come back by itself; the admin switches it on again', async () => {
		await connected();
		const { createBot } = await import('../src/platform/bots/index.js');
		const { botJoin } = await import('../src/platform/bots/rooms.js');
		const owner = await h.telegramUser(7055, { nickname: 'Olga' }); // a member of the group with a bot
		const { userId } = await createBot(h.env, { name: 'OlgaBot', ownerId: owner.id });
		// It can't walk in, but the group's admins now see it, switched off.
		expect((await botJoin(h.env, userId, ROOM)).ok).toBe(false);
		await press(7001, 'tgg_botsmenu');
		expect(buttons()).toContain('🚫 OlgaBot');
		await press(7001, `tgg_badd_${userId}`);
		expect((await botJoin(h.env, userId, ROOM)).already).toBe(true);
		await press(7001, `tgg_brm_${userId}`);
		expect((await botJoin(h.env, userId, ROOM)).ok).toBe(false);
		await press(7001, `tgg_badd_${userId}`);
		expect((await botJoin(h.env, userId, ROOM)).already).toBe(true);
	});
});
