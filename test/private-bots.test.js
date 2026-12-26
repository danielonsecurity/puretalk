// Bots in 1-on-1 chats (src/platform/bots/private.js): a chat of two stays a chat of two.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

const RED = 'https://media.redgifs.com/Abc-def.mp4';
const GIF = 'https://media.giphy.com/media/abc/giphy.gif';

async function react({ allowed = true, triggers = true } = {}) {
	const { createBot } = await import('../src/platform/bots/index.js');
	const { setBotPrivate } = await import('../src/platform/bots/private.js');
	const { userId } = await createBot(h.env, { name: 'React', profile: { nsfwEnabled: true } });
	if (allowed) expect((await setBotPrivate(h.env, { id: 'admin', isAdmin: true }, userId, true)).ok).toBe(true);
	const events = [];
	h.hub.add(userId, { send: (s) => events.push(JSON.parse(s)) });
	const { handleWebFrame } = await import('../src/platform/web/inbound.js');
	const frame = (f) => handleWebFrame(h.env, userId, f, h.ctx, (e) => events.push(e)).then(() => h.settle());
	if (triggers) await frame({ type: 'private_triggers', commands: ['!gif', 'red'], words: ['lol', 'good night'], nsfw_words: ['kinky'] });
	let n = 0;
	return {
		userId,
		events,
		heard: () => events.filter((e) => e.type === 'message').map((e) => e.message),
		errors: () => events.filter((e) => e.type === 'error').map((e) => e.error),
		send: (room, f) => frame({ type: 'send', client_id: `r${n++}`, room, ...f }),
	};
}

/** A Telegram user and a web user in a 1-on-1. */
async function couple({ tgNsfw = false, webNsfw = false } = {}) {
	const tg = await h.telegramUser(5550001, { nickname: 'Tina', nsfwEnabled: tgNsfw });
	const web = await h.webUser({ nsfw: webNsfw, profile: { nickname: 'Wes' } });
	await rematch(tg, web);
	return { tg, web };
}
async function rematch(tg, web) {
	const { getUser, saveUser } = await import('../src/core/user.js');
	await saveUser(h.env, web.id, { ...(await getUser(h.env, web.id)), state: 'idle', partnerId: null }); // the last chat ended
	for (const [me, other] of [[tg, web], [web, tg]]) {
		const u = await getUser(h.env, me.id);
		await saveUser(h.env, me.id, { ...u, state: 'in_1v1', partnerId: other.id, groupId: null });
	}
}
const tgGot = (tg, re) => tg.calls().filter((c) => re.test(c.body.text || c.body.caption || ''));

describe('bots in 1-on-1s', () => {
	it('gives the bot only its commands and trigger words, without names, and shows its answer to both', async () => {
		const bot = await react();
		const { tg, web } = await couple();
		await tg.text('my secret is 1234');
		await tg.text('!weather Berlin'); // not one of its commands
		await tg.text('lollipop');
		expect(bot.heard()).toHaveLength(0);

		await tg.text('LOL my secret is 1234');
		await web.text('!gif dancing cat');
		expect(bot.heard().map((m) => m.text)).toEqual(['lol', '!gif dancing cat']);
		const [word, cmd] = bot.heard();
		expect(cmd.meta).toMatchObject({ kind: 'relay', scope: 'group', private: true, room_type: 'sfw', sender: { name: 'Someone' } });
		expect(cmd.meta.room_id).toMatch(/^dm_[0-9a-f]{32}$/);
		expect(word.meta.room_id).toBe(cmd.meta.room_id);
		const seen = JSON.stringify(bot.events);
		for (const secret of [tg.id, web.id, '5550001', 'Tina', 'Wes', '1234']) expect(seen).not.toContain(secret);
		const kept = await h.db.prepare('SELECT payload FROM web_messages WHERE user_id = ?').bind(bot.userId).all();
		expect(JSON.stringify(kept.results)).not.toContain('dancing');

		await bot.send(cmd.meta.room_id, { text: 'cats!', media: { kind: 'animation', url: GIF }, reply_to: cmd.message_id });
		expect(tgGot(tg, /React.*cats!/)).toHaveLength(1);
		expect(tgGot(tg, /React.*cats!/)[0].body.reply_to_message_id).toBeTruthy();
		expect(web.lastBot().text).toMatch(/🤖 React: cats!/);

		// Still a chat of two: the bot is in no room and is nobody's partner.
		expect(await h.db.prepare('SELECT state, group_id, partner_id FROM users WHERE id = ?').bind(bot.userId).first()).toEqual({ state: 'idle', group_id: null, partner_id: null });
		await tg.text('still just us');
		expect(web.lastBot().text).toMatch(/still just us/);
	});

	it('is 18+ only when both have NSFW on, checked again when the bot answers', async () => {
		const bot = await react();
		const { tg, web } = await couple({ tgNsfw: true, webNsfw: false });
		await tg.text('kinky');
		expect(bot.heard()).toHaveLength(0);
		await tg.text('!red cats');
		const sfw = bot.heard().at(-1);
		expect(sfw.meta.room_type).toBe('sfw');
		h.telegram.reset();
		await bot.send(sfw.meta.room_id, { media: { kind: 'animation', url: RED } });
		expect(bot.errors()).toEqual(['nsfw_off']);
		expect(tg.calls('sendAnimation')).toHaveLength(0);

		await h.db.prepare('UPDATE users SET nsfw_enabled = 1 WHERE id = ?').bind(web.id).run();
		await tg.text('!red cats');
		const both = bot.heard().at(-1);
		expect(both.meta.room_type).toBe('nsfw');
		await bot.send(both.meta.room_id, { media: { kind: 'animation', url: RED } });
		expect(tg.calls('sendAnimation')).toHaveLength(1);
		expect(tg.calls('sendAnimation')[0].body.has_spoiler).toBe(true);

		// One of them turns it off before the next answer arrives.
		await h.db.prepare('UPDATE users SET nsfw_enabled = 0 WHERE id = ?').bind(tg.id).run();
		await bot.send(both.meta.room_id, { media: { kind: 'animation', url: RED } });
		expect(tg.calls('sendAnimation')).toHaveLength(1);
	});

	it('only an admin lets a bot in, and a bot can’t speak first, flood, or use an old or foreign chat', async () => {
		const bot = await react({ allowed: false });
		const { setBotPrivate } = await import('../src/platform/bots/private.js');
		expect((await setBotPrivate(h.env, { id: 'x', isAdmin: false }, bot.userId, true)).ok).toBe(false);
		const { tg, web } = await couple();
		await tg.text('!gif cat');
		expect(bot.heard()).toHaveLength(0);

		await setBotPrivate(h.env, { id: 'admin', isAdmin: true }, bot.userId, true);
		await tg.text('!gif cat');
		const room = bot.heard().at(-1).meta.room_id;
		const other = await react();
		await other.send(room, { text: 'not mine' });
		expect(other.errors()).toEqual(['chat_closed']);
		for (let i = 0; i < 7; i++) await bot.send(room, { text: 'same' }); // no spam ban either
		expect(tgGot(tg, /React.*same/)).toHaveLength(5);
		expect(bot.errors()).toEqual(['too_many_replies', 'too_many_replies']);
		expect(await h.db.prepare('SELECT state FROM users WHERE id = ?').bind(bot.userId).first()).toEqual({ state: 'idle' });

		// The same two match again: a new id, and the old one is dead.
		await rematch(tg, web);
		await bot.send(room, { text: 'late' });
		await tg.text('!gif dog');
		expect(bot.heard().at(-1).meta.room_id).not.toBe(room);
		await bot.send(room, { text: 'late' });
		expect(tgGot(tg, /late/)).toHaveLength(0);
	});

	it('either person can switch a bot off, from /chatbots or the chat card', async () => {
		const bot = await react();
		const { tg, web } = await couple();
		await tg.click('back_chat'); // the chat card
		expect(tg.findButton('cbot_menu')).toBeTruthy();
		await tg.text('!gif cat');
		const room = bot.heard().at(-1).meta.room_id;

		await web.text('/chatbots');
		await web.press('cbot_t_');
		await bot.send(room, { text: 'too late' }); // off at once, even for an answer on its way
		await tg.text('!gif cat');
		await web.text('!gif cat');
		expect(bot.heard()).toHaveLength(1);
		expect(tgGot(tg, /too late/)).toHaveLength(0);
		await tg.text('/chatbots');
		expect(tg.lastText()).toMatch(/✅ <b>React<\/b> · off in this chat/);

		await web.press('cbot_t_');
		await tg.text('!gif cat');
		expect(bot.heard()).toHaveLength(2);
	});

	it('an owner lets their own bot into their own 1-on-1s without an admin, and the partner can switch it off', async () => {
		const bot = await react({ allowed: false });
		const { tg, web } = await couple();
		await h.db.prepare('UPDATE bots SET owner_id = ? WHERE user_id = ?').bind(web.id, bot.userId).run();
		(await import('../src/platform/bots/index.js')).forgetBots();
		await web.text('!gif cat');
		expect(bot.heard()).toHaveLength(0); // off until its owner says so
		await tg.text('/chatbots');
		expect(tg.lastText()).not.toMatch(/React/);
		await tg.click(`cbot_t_${bot.userId}`); // not theirs to switch on
		await web.text('!gif cat');
		expect(bot.heard()).toHaveLength(0);

		await web.text('/chatbots');
		expect(web.lastBot().text).toMatch(/🚫 React · your bot/);
		await web.press('cbot_t_');
		await tg.text('!gif cat');
		expect(bot.heard()).toHaveLength(1);
		const room = bot.heard()[0].meta.room_id;
		expect(JSON.stringify(bot.events)).not.toContain('Tina');
		await bot.send(room, { text: 'meow' });
		expect(tgGot(tg, /React.*your partner's bot.*meow/)).toHaveLength(1);
		expect(web.lastBot().text).toMatch(/🤖 React: meow/);

		// Someone else's chat: not there.
		const a = await h.telegramUser(5550002, { nickname: 'Ann' });
		const b = await h.webUser({ profile: { nickname: 'Bob' } });
		await rematch(a, b);
		await a.text('!gif dog');
		expect(bot.heard()).toHaveLength(1);

		// The partner's choice counts, at once.
		await tg.text('/chatbots');
		expect(tg.lastText()).toMatch(/✅ <b>React<\/b> · your partner's bot/);
		await tg.click(`cbot_t_${bot.userId}`);
		await bot.send(room, { text: 'too late' });
		await web.text('!gif cat');
		expect(bot.heard()).toHaveLength(1);
		expect(tgGot(tg, /too late/)).toHaveLength(0);
		await tg.click(`cbot_t_${bot.userId}`);
		await web.text('!gif cat');
		expect(bot.heard()).toHaveLength(2);

		// And the owner's.
		await web.text('/chatbots');
		await web.press('cbot_t_');
		await bot.send(room, { text: 'too late' });
		expect(tgGot(tg, /too late/)).toHaveLength(0);
		await tg.text('!gif cat');
		expect(bot.heard()).toHaveLength(2);
	});

	it('works for bots that declare nothing (every !command, no words), and admins manage it with /botprivate', async () => {
		const bot = await react({ allowed: false, triggers: false });
		const admin = await h.webUser();
		await h.db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').bind(admin.id).run();
		await admin.text(`/botprivate ${bot.userId} on`);
		expect(admin.lastBot().text).toMatch(/React answers in 1-on-1s now/);
		const { tg } = await couple();
		await tg.text('lol');
		await tg.text('!hangman');
		expect(bot.heard().map((m) => m.text)).toEqual(['!hangman']);
		await admin.text(`/botprivate ${bot.userId} off`);
		await tg.text('!hangman');
		expect(bot.heard()).toHaveLength(1);
	});
});
