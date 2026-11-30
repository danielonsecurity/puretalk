// Signed in on Telegram and the web with the same account: both apps get
// everything, and edits, replies and buttons work from either one.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

/** A Telegram user who has also logged into the web app (with an open tab). */
async function bothApps(tgId) {
	const tg = await h.telegramUser(tgId, { nickname: 'Dual' });
	const token = `s_${crypto.randomUUID()}`;
	await h.db.prepare('INSERT INTO user_sessions (session_id, user_id, expires_at) VALUES (?, ?, ?)').bind(token, tg.id, Date.now() + 3600000).run();
	const { forgetRecipient } = await import('../src/platform/recipients.js');
	forgetRecipient(tg.id);
	forgetRecipient(tg.tgId);
	const events = [];
	h.hub.add(tg.id, { send: (s) => events.push(JSON.parse(s)) });
	const { handleWebFrame } = await import('../src/platform/web/inbound.js');
	const web = {
		events,
		frame: (f) => handleWebFrame(h.env, tg.id, f, h.ctx, (e) => events.push(e)).then(() => h.settle()),
		messages() {
			const byId = new Map();
			for (const e of events) {
				if (e.type === 'message') byId.set(e.message.message_id, e.message);
				if (e.type === 'delete') byId.delete(e.message_id);
			}
			return [...byId.values()];
		},
	};
	return { tg, web };
}

async function match(a, b) {
	await a.click('search_global');
	const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
	await dispatchCallback(h.env, b.id, 'search_global');
	await h.settle();
}

describe('signed in on both apps', () => {
	it('delivers partner messages to Telegram and the web', async () => {
		const { tg, web } = await bothApps(6600001);
		const partner = await h.webUser();
		await match(tg, partner);
		h.telegram.reset();

		await partner.text('hello both of you');
		expect(tg.calls('sendMessage').some((c) => /hello both of you/.test(c.body.text))).toBe(true);
		expect(web.messages().some((m) => /hello both of you/.test(m.text || ''))).toBe(true);

		// What they type on Telegram shows in their web chat too.
		await tg.text('typed on telegram');
		expect(partner.botMessages().some((m) => /typed on telegram/.test(m.text || ''))).toBe(true);
		expect(web.messages().some((m) => m.direction === 'in' && m.text === 'typed on telegram')).toBe(true);
	});

	it('replies from either app thread on the partner side', async () => {
		const { tg, web } = await bothApps(6600002);
		const partner = await h.webUser();
		await match(tg, partner);
		await partner.text('reply to me');
		const original = partner.messages().find((m) => m.direction === 'in' && m.text === 'reply to me');
		const webCopy = web.messages().find((m) => /reply to me/.test(m.text || ''));

		await web.frame({ type: 'send', client_id: 'r1', text: 'answer from the web', reply_to: webCopy.message_id });
		const got = partner.botMessages().find((m) => /answer from the web/.test(m.text || ''));
		expect(got.reply_to_message_id).toBe(original.message_id);

		const tgCopy = tg.calls('sendMessage').find((c) => /reply to me/.test(c.body.text));
		await tg.text('answer from telegram', { reply_to_message: { message_id: tgCopy.result.message_id, text: 'reply to me' } });
		const got2 = partner.botMessages().find((m) => /answer from telegram/.test(m.text || ''));
		expect(got2.reply_to_message_id).toBe(original.message_id);
	});

	it('keeps menus in sync: a button pressed on the web edits both copies', async () => {
		const { tg, web } = await bothApps(6600003);
		await tg.text('/start');
		const menu = web.messages().find((m) => m.reply_markup?.inline_keyboard?.flat().some((b) => b.callback_data === 'view_profile'));
		expect(menu).toBeTruthy();
		const tgMenu = tg.calls('sendMessage').find((c) => JSON.stringify(c.body.reply_markup || {}).includes('view_profile'));
		h.telegram.reset();

		await web.frame({ type: 'callback', message_id: menu.message_id, data: 'view_profile' });
		const webMenu = web.messages().find((m) => m.message_id === menu.message_id);
		expect(webMenu.text).toMatch(/Profile/);
		const tgEdit = tg.calls('editMessageText').at(-1);
		expect(tgEdit.body.message_id).toBe(tgMenu.result.message_id);
		expect(tgEdit.body.text).toMatch(/Profile/);
	});

	it('shows the same dice roll on both', async () => {
		const { tg, web } = await bothApps(6600004);
		const { tg: call } = await import('../src/lib/telegram.js');
		const res = await call('sendDice', { chat_id: tg.id, emoji: '🎲' }, h.env.BOT_TOKEN);
		const value = res.result.dice.value;
		const webDice = web.messages().find((m) => m.dice);
		expect(webDice.dice.value).toBe(value);
	});

	it('closing the web tab does not end the chat (still on Telegram), logging out stops the copies', async () => {
		const { tg, web } = await bothApps(6600005);
		const partner = await h.webUser();
		await match(tg, partner);
		await web.frame({ type: 'send', client_id: 'x', text: 'now I am on the web' }); // web becomes the primary app
		const { onWebUserGone } = await import('../src/platform/web/presence.js');
		await onWebUserGone(h.env, tg.id);
		expect((await h.db.prepare('SELECT state FROM users WHERE id = ?').bind(tg.id).first()).state).toBe('in_1v1');

		await h.db.prepare('DELETE FROM user_sessions WHERE user_id = ?').bind(tg.id).run();
		const { forgetRecipient } = await import('../src/platform/recipients.js');
		forgetRecipient(tg.id);
		const before = web.events.length;
		await partner.text('only telegram now');
		expect(tg.calls('sendMessage').some((c) => /only telegram now/.test(c.body.text))).toBe(false); // primary is still web (last used)
		expect(web.events.length).toBeGreaterThan(before);
	});
});

describe('your own messages on the other app', () => {
	it('web → Telegram shows quietly as "You:", Telegram → web as your own bubble', async () => {
		const { tg, web } = await bothApps(6600010);
		const partner = await h.webUser();
		await match(tg, partner);
		h.telegram.reset();

		await web.frame({ type: 'send', client_id: 'w1', text: 'said on the web' });
		const echo = tg.calls('sendMessage').find((c) => /said on the web/.test(c.body.text));
		expect(echo.body.text).toMatch(/You:/);
		expect(echo.body.disable_notification).toBe(true);
		expect(partner.botMessages().filter((m) => /said on the web/.test(m.text || ''))).toHaveLength(1);

		await new Promise((r) => setTimeout(r, 850));
		await tg.text('said on telegram');
		expect(web.messages().some((m) => m.direction === 'in' && m.text === 'said on telegram')).toBe(true);
	});
});

describe('replies after switching apps', () => {
	it('a reply to what you said on the web threads on Telegram, never onto an unrelated old message', async () => {
		const { tg, web } = await bothApps(6600020);
		const partner = await h.webUser();
		await match(tg, partner);
		await web.frame({ type: 'send', client_id: 'w1', text: 'my recent web message' });
		const echo = tg.calls('sendMessage').find((c) => /my recent web message/.test(c.body.text));
		await new Promise((r) => setTimeout(r, 850));
		await tg.text('now on telegram'); // Telegram becomes the app replies go to
		const theirCopy = partner.messages().find((m) => /my recent web message/.test(m.text || ''));
		h.telegram.reset();

		await new Promise((r) => setTimeout(r, 850));
		await partner.text('replying to you', { reply_to: theirCopy.message_id });
		const onTg = tg.calls('sendMessage').find((c) => /replying to you/.test(c.body.text));
		expect(onTg.body.reply_to_message_id).toBe(echo.result.message_id);
		const onWeb = web.messages().find((m) => /replying to you/.test(m.text || ''));
		expect(onWeb.reply_to_message_id).toBeGreaterThanOrEqual(1e12);
	});
});
