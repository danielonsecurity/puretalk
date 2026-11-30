// Telegram <-> web parity: the same features work across both platforms.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness, BOT_TOKEN } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

async function matchTelegramWithWeb(tgProfile = {}, webOpts = {}) {
	const tg = await h.telegramUser(5550001, tgProfile);
	const web = await h.webUser(webOpts);
	await tg.click('search_global');
	// Same callback the web shell's "Start 1v1" sends.
	const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
	await dispatchCallback(h.env, web.id, 'search_global');
	await h.settle();
	return { tg, web };
}

describe('1v1 between a Telegram user and a web user', () => {
	it('matches them and both get the matched card', async () => {
		const { tg, web } = await matchTelegramWithWeb();
		const { getUser } = await import('../src/core/user.js');
		const a = await getUser(h.env, tg.id);
		const b = await getUser(h.env, web.id);

		expect(a.state).toBe('in_1v1');
		expect(a.partnerId).toBe(b.id);
		expect(b.partnerId).toBe(a.id);
		expect(web.state().state).toBe('in_1v1');
		expect(web.state().partner).toBeTruthy();
		expect(tg.calls('sendMessage').length).toBeGreaterThan(0);
		expect(web.botMessages().length).toBeGreaterThan(0);
	});

	it('relays text both ways', async () => {
		const { tg, web } = await matchTelegramWithWeb();
		h.telegram.reset();
		web.clear();

		await tg.text('hello from telegram');
		const got = web.botMessages().find((m) => m.text?.includes('hello from telegram'));
		expect(got).toBeTruthy();
		expect(got.meta).toMatchObject({ kind: 'relay', scope: '1v1' });

		await web.text('hi from the web');
		const sent = tg.calls('sendMessage').find((c) => c.body.text.includes('hi from the web'));
		expect(sent).toBeTruthy();
		expect(sent.body.chat_id).toBe(tg.tgId);
		expect(sent.body._meta).toBeUndefined(); // internal hints never reach Telegram
	});

	it('shows Telegram-only message types to the web as readable text', async () => {
		const { tg, web } = await matchTelegramWithWeb();
		web.clear();
		await tg.send({ location: { latitude: 52.37, longitude: 4.89 } });
		await tg.send({ poll: { question: 'Pizza or pasta?', options: [{ text: 'Pizza' }, { text: 'Pasta' }] } });
		const texts = web.botMessages().map((m) => m.html || '');
		expect(texts.some((t) => t.includes('openstreetmap.org/?mlat=52.37'))).toBe(true);
		expect(texts.some((t) => t.includes('Pizza or pasta?') && t.includes('Pasta'))).toBe(true);
		expect(texts.some((t) => t.includes('📎'))).toBe(false);
	});

	it('ends the chat and tells the partner when the web user disappears', async () => {
		const { tg, web } = await matchTelegramWithWeb();
		h.telegram.reset();
		const { onWebUserGone } = await import('../src/platform/web/presence.js');
		await onWebUserGone(h.env, web.id);
		await h.settle();
		const { getUser } = await import('../src/core/user.js');
		expect((await getUser(h.env, web.id)).state).toBe('idle');
		expect((await getUser(h.env, tg.tgId)).state).not.toBe('in_1v1');
		expect(tg.calls('sendMessage').length).toBeGreaterThan(0);
	});

	it('bans a web user who floods the partner with the same message, but not for repeating commands', async () => {
		const web = await h.webUser();
		for (let i = 0; i < 6; i++) await web.text('/start');
		const { isUserBanned } = await import('../src/lib/db.js');
		expect(await isUserBanned(h.env, web.id)).toBeFalsy();

		const { tg, web: chatter } = await matchTelegramWithWeb();
		for (let i = 0; i < 5; i++) await chatter.text('buy my stuff');
		expect(await isUserBanned(h.env, chatter.id)).toBeTruthy();
		expect(chatter.events.some((e) => e.type === 'session_terminated')).toBe(true);
		expect(tg.calls('sendMessage').filter((c) => c.body.text.includes('buy my stuff')).length).toBeLessThanOrEqual(3);
	});

	it('maps replies onto the recipient’s own message ids', async () => {
		const { tg, web } = await matchTelegramWithWeb();
		const original = await tg.text('reply to me');
		const relayed = web.botMessages().find((m) => m.text?.includes('reply to me'));

		h.telegram.reset();
		await web.text('this is a reply', { reply_to: relayed.message_id });
		const sent = tg.calls('sendMessage').find((c) => c.body.text.includes('this is a reply'));
		expect(sent.body.reply_to_message_id).toBe(original.message_id);

		// The Telegram user replies to that relayed copy, using the id Telegram gave it ...
		const ownWebMsg = web.messages().find((m) => m.direction === 'in' && m.text === 'this is a reply');
		// The server no longer holds its text (delivered = forgotten), only the id.
		const { listSince } = await import('../src/platform/web/store.js');
		expect((await listSince(h.env, web.id, 0)).messages.some((m) => m.text === 'this is a reply')).toBe(false);
		web.clear();
		await tg.text('and back', { reply_to_message: { message_id: sent.result.message_id, text: 'this is a reply' } });

		// ... and the web user sees it threaded onto their own message.
		const back = web.botMessages().find((m) => m.text?.includes('and back'));
		expect(back.reply_to_message_id).toBe(ownWebMsg.message_id);
	});

	it('sends Telegram photos and stickers to the web through the signed proxy, never with the bot token', async () => {
		const { tg, web } = await matchTelegramWithWeb();
		web.clear();

		await tg.send({ photo: [{ file_id: 'photo_small' }, { file_id: 'photo_big' }], caption: 'look' });
		await tg.send({ sticker: { file_id: 'sticker_tgs_1', emoji: '😀', is_animated: true, thumbnail: { file_id: 'thumb_1' } } });
		await tg.send({ sticker: { file_id: 'sticker_webm_1', emoji: '🔥', is_video: true } });
		await tg.send({ animation: { file_id: 'anim_1' } });

		const media = web.botMessages().filter((m) => m.media);
		const photo = media.find((m) => m.media.kind === 'photo');
		expect(photo.media.tg_file_id).toBe('photo_big');
		expect(photo.media.url).toMatch(/^\/api\/media\/tg\/photo_big\?s=/);
		expect(photo.text).toBe('look');

		const tgs = media.find((m) => m.media.kind === 'sticker' && m.media.format === 'tgs');
		expect(tgs).toBeTruthy();
		expect(tgs.media.thumb_url).toMatch(/^\/api\/media\/tg\/thumb_1/);
		expect(media.find((m) => m.media.kind === 'sticker' && m.media.format === 'webm')).toBeTruthy();
		expect(media.find((m) => m.media.kind === 'animation')).toBeTruthy();

		expect(JSON.stringify(web.events)).not.toContain(BOT_TOKEN);
	});

	it('sends web media to Telegram natively, blurred', async () => {
		const { tg, web } = await matchTelegramWithWeb();
		h.telegram.reset();

		await web.media('photo', 'https://media.test/abc.jpg', 'caption here');
		const photo = tg.calls('sendPhoto')[0];
		expect(photo.body.photo).toBe('https://media.test/abc.jpg');
		expect(photo.body.has_spoiler).toBe(true);
		expect(photo.body.caption).toContain('caption here');

		await web.media('animation', 'https://media.giphy.com/media/abcdefghijkl1234/giphy.gif');
		expect(tg.calls('sendAnimation')[0].body.animation).toBe('https://media.giphy.com/media/abcdefghijkl1234/giphy.mp4');
	});

	it('rejects media from unverified web accounts and from untrusted hosts', async () => {
		const { tg, web } = await matchTelegramWithWeb({}, {});
		h.telegram.reset();

		await web.media('photo', 'https://evil.example/x.jpg');
		expect(tg.calls('sendPhoto')).toHaveLength(0);
		expect(web.lastBot().text).toMatch(/not allowed/);

		await h.db.prepare("UPDATE users SET account_status = 'guest' WHERE id = ?").bind(web.id).run();
		await web.media('photo', 'https://media.test/ok.jpg');
		expect(tg.calls('sendPhoto')).toHaveLength(0);
		expect(web.lastBot().text).toMatch(/verified account/);
	});

	it('allows RedGIFs only in 18+ rooms', async () => {
		const gif = 'https://media.redgifs.com/PoshBeigeGazelle-mobile.mp4';
		const lounger = await h.webUser({ age: 30, nsfw: true });
		await lounger.frame({ type: 'action', data: 'join_lobby_global_sfw_lounge' });
		await lounger.media('animation', gif);
		expect(lounger.lastBot().text).toMatch(/only work in 18\+ rooms/);

		const a = await h.webUser({ age: 30, nsfw: true });
		const b = await h.webUser({ age: 31, nsfw: true });
		await a.frame({ type: 'action', data: 'join_lobby_global_nsfw_den' });
		await b.frame({ type: 'action', data: 'join_lobby_global_nsfw_den' });
		await a.media('animation', gif);
		await a.media('animation', 'https://media.redgifs.com/../evil.mp4');
		await a.media('animation', 'https://www.redgifs.com/watch/poshbeigegazelle');
		const got = b.botMessages().filter((m) => m.media?.url?.includes('redgifs'));
		expect(got.map((m) => m.media.url)).toEqual([gif]);
	});

	it('stops the chat from the web and tells the Telegram partner', async () => {
		const { tg, web } = await matchTelegramWithWeb();
		h.telegram.reset();

		const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
		await dispatchCallback(h.env, web.id, 'confirm_stop_yes');
		await h.settle();

		const { getUser } = await import('../src/core/user.js');
		expect((await getUser(h.env, tg.id)).state).toBe('idle');
		expect((await getUser(h.env, web.id)).state).toBe('idle');
		expect(web.state().state).toBe('idle');
		expect(tg.calls('sendMessage').length).toBeGreaterThan(0);
	});
});

describe('bot UI on the web', () => {
	it('lets web users press inline buttons, and edits update the same message', async () => {
		const web = await h.webUser();
		await web.text('/start');
		const found = web.findButton('view_profile');
		expect(found).toBeTruthy();

		const before = web.messages().map((m) => `${m.message_id}:${m.rev}`);
		await web.click(found.message.message_id, 'view_profile');
		const changed = web.messages().filter((m) => !before.includes(`${m.message_id}:${m.rev}`));
		// The profile screen arrives as an edit of the menu or as a new message, with its own buttons.
		expect(changed.length).toBeGreaterThan(0);
		expect(changed.some((m) => m.text && m.text !== found.message.text)).toBe(true);
	});

	it('ignores callback data that was never offered as a button', async () => {
		const web = await h.webUser();
		await web.text('/start');
		const menu = web.findButton('view_profile').message;
		const count = web.events.length;
		await web.click(menu.message_id, 'admin_secret_action');
		expect(web.events.length).toBe(count);
	});

	it('replays history and later changes on sync', async () => {
		const web = await h.webUser();
		await web.text('/start');
		const first = await web.frame({ type: 'sync', after_rev: 0 });
		const sync = first.find((e) => e.type === 'sync');
		expect(sync.full).toBe(true);
		// Bot messages are replayed; the user's own (already delivered) messages are not kept.
		expect(sync.messages.length).toBe(web.botMessages().length);
		expect(sync.messages.some((m) => m.direction === 'in')).toBe(false);

		await web.text('/start');
		const second = (await web.frame({ type: 'sync', after_rev: sync.rev })).find((e) => e.type === 'sync');
		expect(second.messages.length).toBeGreaterThan(0);
		expect(second.messages.every((m) => m.rev > sync.rev)).toBe(true);
	});

	it('emulates dice with real values and supports delete', async () => {
		const web = await h.webUser();
		const { tg } = await import('../src/lib/telegram.js');
		const res = await tg('sendDice', { chat_id: web.id, emoji: '🎰' }, BOT_TOKEN);
		expect(res.ok).toBe(true);
		expect(res.result.dice.value).toBeGreaterThanOrEqual(1);
		expect(res.result.dice.value).toBeLessThanOrEqual(64);

		const del = await tg('deleteMessage', { chat_id: web.id, message_id: res.result.message_id }, BOT_TOKEN);
		expect(del.ok).toBe(true);
		expect(web.messages().find((m) => m.message_id === res.result.message_id)).toBeUndefined();

		const missing = await tg('editMessageText', { chat_id: web.id, message_id: 9999, text: 'x' }, BOT_TOKEN);
		expect(missing.ok).toBe(false);
	});

	it('renders legacy Markdown menus as HTML', async () => {
		const web = await h.webUser();
		const { sendMenu } = await import('../src/lib/telegram.js');
		await sendMenu(web.id, '*Bold* and _italic_ and `code` <script>', [[{ text: 'A', callback_data: 'a' }]], BOT_TOKEN);
		const m = web.lastBot();
		expect(m.html).toBe('<b>Bold</b> and <i>italic</i> and <code>code</code> &lt;script&gt;');
		expect(m.reply_markup.inline_keyboard[0][0].callback_data).toBe('a');
	});
});

describe('groups with Telegram and web members', () => {
	it('relays lounge messages and join notices across platforms', async () => {
		const tg = await h.telegramUser(5550002);
		const web = await h.webUser();
		const { handleGroupPayload } = await import('../src/handlers/message.js');
		const { getUser } = await import('../src/core/user.js');
		const { saveRoom } = await import('../src/lib/db.js');
		await saveRoom(h.env, 'test_lounge', {
			id: 'test_lounge',
			type: 'sfw',
			topic: 'Test',
			status: 'live',
			isLobby: true,
			lastActivityTs: Date.now(),
			createdAt: Date.now(),
		});

		await handleGroupPayload('test_lounge', tg.tgId, await getUser(h.env, tg.tgId), h.env, BOT_TOKEN, h.ctx);
		await h.settle();
		web.clear();
		await handleGroupPayload('test_lounge', web.id, await getUser(h.env, web.id), h.env, BOT_TOKEN, h.ctx);
		await h.settle();

		expect(web.state().state).toBe('in_group');
		expect(web.state().room.id).toBe('test_lounge');
		// Telegram member was told someone joined
		expect(tg.calls('sendMessage').length).toBeGreaterThan(0);

		h.telegram.reset();
		await web.text('hello lounge');
		await h.settle();
		const relayed = tg.calls('sendMessage').find((c) => c.body.text.includes('hello lounge'));
		expect(relayed).toBeTruthy();

		web.clear();
		await tg.text('hi web');
		await h.settle();
		const got = web.botMessages().find((m) => m.text?.includes('hi web'));
		expect(got).toBeTruthy();
		expect(got.meta).toMatchObject({ kind: 'relay', scope: 'group', room_id: 'test_lounge' });
		expect(got.meta.sender.name).toBeTruthy();
	});
});

describe('safety', () => {
	it('never matches a minor with an NSFW-enabled user', async () => {
		const adult = await h.telegramUser(5550003, { age: '30', nsfwEnabled: true });
		const minor = await h.webUser({ age: 15 });
		await adult.click('search_global');
		const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
		await dispatchCallback(h.env, minor.id, 'search_global');
		await h.settle();

		const { getUser } = await import('../src/core/user.js');
		expect((await getUser(h.env, minor.id)).state).toBe('searching');
		expect((await getUser(h.env, adult.id)).partnerId).toBeFalsy();
	});
});

describe('users on both platforms', () => {
	it('delivers to whichever app a Telegram-linked user used last', async () => {
		const tg = await h.telegramUser(5550099);
		const events = [];
		h.hub.add(tg.id, { send: (s) => events.push(JSON.parse(s)) });
		const { handleWebFrame } = await import('../src/platform/web/inbound.js');

		// The same account opens the web app (e.g. Telegram login) and sends /start there.
		h.telegram.reset();
		await handleWebFrame(h.env, tg.id, { type: 'send', client_id: 'x', text: '/start' }, h.ctx, () => {});
		await h.settle();
		expect(events.some((e) => e.type === 'message' && e.message.direction === 'out')).toBe(true);
		expect(tg.calls('sendMessage')).toHaveLength(0);

		// Back on Telegram: replies go to Telegram again.
		events.length = 0;
		await tg.text('/start');
		expect(tg.calls('sendMessage').length).toBeGreaterThan(0);
		expect(events.filter((e) => e.type === 'message' && e.message.direction === 'out')).toHaveLength(0);
	});
});

describe('REST endpoints run the bot logic', () => {
	it('joins permanent lobbies through the same callback as the Telegram hub', async () => {
		const web = await h.webUser();
		const { handleApiRequest } = await import('../src/handlers/api/auth.js');
		const res = await handleApiRequest(
			new Request('https://puretalk.test/api/rooms/join', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${web.session}` },
				body: JSON.stringify({ roomId: 'global_sfw_lounge' }),
			}),
			h.env,
			h.ctx,
		);
		await h.settle();
		expect(res.status).toBe(200);
		expect(web.state().state).toBe('in_group');
		expect(web.state().room.id).toBe('global_sfw_lounge');
		expect(web.findButton('Leave') || web.botMessages().length).toBeTruthy();
	});

	it('rejects the old unauthenticated /api/ws broadcast', async () => {
		const worker = (await import('../src/index.js')).default;
		const res = await worker.fetch(
			new Request('https://puretalk.test/api/ws?roomId=global_sfw_lounge', { method: 'POST', body: '{"type":"group_message","text":"spoof"}' }),
			h.env,
			h.ctx,
		);
		expect(res.status).toBe(426);
	});
});

describe('paid packs', () => {
	it('sends a Stars invoice on Telegram and an admin request on the web', async () => {
		const { SHOP_CATEGORIES } = await import('../src/config/shop.js');
		const pack = SHOP_CATEGORIES.PREMIUM_PACKS[0];
		const tg = await h.telegramUser(5550001);
		await tg.click(`stars_${pack.id}`);
		expect(tg.calls('sendInvoice')).toHaveLength(1);
		expect(tg.calls('sendInvoice')[0].body.currency).toBe('XTR');

		const web = await h.webUser();
		const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
		await dispatchCallback(h.env, web.id, `stars_${pack.id}`);
		await h.settle();
		expect(web.lastBot().text).toMatch(/aren't available yet/);
		await web.press(`stars_request_${pack.id}`);
		expect(web.lastBot().text).toMatch(/Request sent/);
		const toAdmin = h.telegram.to(h.env.ADMIN_ID, 'sendMessage').at(-1);
		expect(toAdmin.body.text).toContain('Pack request');
		expect(h.telegram.calls.filter((c) => c.method === 'sendInvoice')).toHaveLength(1);
	});
});

describe('rate limit', () => {
	it('slows down a flood across separate requests, on both platforms', async () => {
		const { t } = await import('../src/config/locales.js');
		const slow = t('en', 'err_slow_down');
		const tg = await h.telegramUser(5550101);
		const web = await h.webUser();
		// 41 messages: even if a window boundary falls mid-test, one window gets more than 20.
		for (let i = 0; i < 41; i++) {
			await tg.text(`hello ${i}`);
			await web.text(`hello ${i}`);
		}
		expect(tg.calls('sendMessage').some((c) => c.body.text === slow)).toBe(true);
		expect(web.botMessages().some((m) => m.text === slow)).toBe(true);
	});
});

describe('ephemeral storage', () => {
	it('keeps no copy of chat text once delivered, and purges old id maps', async () => {
		const { tg, web } = await matchTelegramWithWeb();
		await tg.text('secret words');
		await web.text('more secret words');
		expect(web.botMessages().some((m) => m.text?.includes('secret words'))).toBe(true);
		const { results } = await h.db.prepare("SELECT payload FROM web_messages WHERE payload LIKE '%secret words%'").all();
		expect(results).toHaveLength(0);

		// An offline web user still gets the message when they come back.
		const sockets = [...h.hub.sockets.get(web.id)];
		for (const s of sockets) h.hub.remove(web.id, s);
		await tg.text('while you were away');
		const replay = (await web.frame({ type: 'sync', after_rev: 0 })).find((e) => e.type === 'sync');
		expect(replay.messages.some((m) => m.text?.includes('while you were away'))).toBe(true);

		// Id maps older than 48 h go.
		const old = `gmsg_${Date.now() - 49 * 3600 * 1000}_abcd`;
		await h.db.prepare('INSERT INTO message_maps (room_id, user_id, msg_id, global_id) VALUES (?, ?, ?, ?)').bind('r', 'u', 1, old).run();
		const { purgeEphemeral } = await import('../src/lib/retention.js');
		const out = await purgeEphemeral(h.env);
		expect(out.message_maps).toBeGreaterThanOrEqual(1);
		expect(await h.db.prepare('SELECT 1 FROM message_maps WHERE global_id = ?').bind(old).first()).toBeFalsy();
	});
});

describe('logging out of the web', () => {
	it('ends the session and sends a Telegram-linked account back to Telegram', async () => {
		const tg = await h.telegramUser(5559001);
		const token = `s_${crypto.randomUUID()}`;
		await h.db.prepare('INSERT INTO user_sessions (session_id, user_id, expires_at) VALUES (?, ?, ?)').bind(token, tg.id, Date.now() + 3600000).run();
		await h.db.prepare("UPDATE users SET active_transport = 'web' WHERE id = ?").bind(tg.id).run();
		const { forgetRecipient, resolveRecipient } = await import('../src/platform/recipients.js');
		forgetRecipient(tg.id);
		expect((await resolveRecipient(h.env, tg.id)).kind).toBe('web');

		const worker = (await import('../src/index.js')).default;
		const res = await worker.fetch(new Request('https://puretalk.test/api/auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${token}` } }), h.env, h.ctx);
		expect(res.status).toBe(200);
		expect(await h.db.prepare('SELECT 1 FROM user_sessions WHERE session_id = ?').bind(token).first()).toBeFalsy();
		expect((await resolveRecipient(h.env, tg.id)).kind).toBe('telegram');
	});
});
