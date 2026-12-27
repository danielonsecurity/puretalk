// test/harness.js
//
// An in-process PureTalk: real schema on SQLite (via the D1 adapter), a fake
// Telegram Bot API on top of fetch, and web clients connected through the
// in-memory realtime hub. Tests drive Telegram users with Telegram-shaped
// updates and web users with the same frames the browser sends.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { D1Sqlite } from '../src/platform/node/d1-sqlite.js';
import { migrate } from '../src/platform/node/migrate.js';
import { setRealtimeDriver, createMemoryHub } from '../src/platform/realtime.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const BOT_TOKEN = '123456:TEST-TOKEN-do-not-leak';

function loadSchema(db) {
	migrate(db, root); // schema.sql + every migration, like a fresh self-hosted install
}

/** Fake Telegram: records every Bot API call and answers like Telegram would. */
export function createFakeTelegram() {
	const calls = [];
	const counters = new Map();
	const files = new Map(); // file_id -> { path, bytes }
	const chatAdmins = new Map(); // group chat id -> Set of Telegram user ids (getChatMember)

	const nextId = (chatId) => {
		const n = (counters.get(String(chatId)) || 1000) + 1;
		counters.set(String(chatId), n);
		return n;
	};

	const filePathFor = (fileId) => {
		if (files.has(fileId)) return files.get(fileId).path;
		if (fileId.startsWith('sticker_tgs')) return `stickers/${fileId}.tgs`;
		if (fileId.startsWith('sticker_webm')) return `stickers/${fileId}.webm`;
		if (fileId.startsWith('sticker')) return `stickers/${fileId}.webp`;
		if (fileId.startsWith('video')) return `videos/${fileId}.mp4`;
		if (fileId.startsWith('anim')) return `animations/${fileId}.mp4`;
		return `photos/${fileId}.jpg`;
	};

	async function handle(url, init) {
		const u = new URL(url);
		const fileMatch = u.pathname.match(/^\/file\/bot([^/]+)\/(.+)$/);
		if (fileMatch) {
			return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { 'Content-Length': '4' } });
		}
		const m = u.pathname.match(/^\/bot([^/]+)\/(\w+)$/);
		if (!m) return new Response('not found', { status: 404 });
		const method = m[2];
		let body = {};
		let uploaded = null;
		if (init?.body && typeof init.body === 'string') body = JSON.parse(init.body);
		else if (init?.body instanceof FormData) {
			// A file upload: the file shows as { name, size } in its field.
			for (const [k, v] of init.body) {
				if (typeof v === 'string') body[k] = v;
				else {
					body[k] = { name: v.name, size: v.size };
					uploaded = k;
				}
			}
		}
		const call = { method, body, token: m[1] };
		calls.push(call);

		const chatId = body.chat_id;
		let result = true;
		if (method === 'getMe') {
			result = { id: Number(m[1].split(':')[0]) || 1, is_bot: true, first_name: 'Test bot', username: 'PureTalkTestBot' };
		} else if (method === 'getChatMember') {
			const admins = chatAdmins.get(String(chatId)) || new Set();
			result = { status: admins.has(String(body.user_id)) ? 'administrator' : 'member', user: { id: body.user_id } };
		} else if (method === 'getFile') {
			result = { file_id: body.file_id, file_path: filePathFor(body.file_id) };
		} else if (/^send|^copyMessage$/.test(method) && chatId !== undefined) {
			result = { message_id: nextId(chatId), chat: { id: Number(chatId), type: String(chatId).startsWith('-') ? 'supergroup' : 'private' }, date: Math.floor(Date.now() / 1000) };
			if (method === 'sendDice') result.dice = { emoji: body.emoji || '🎲', value: 4 };
			// A video sent by URL becomes a Telegram file; one sent by file id stays that file.
			if (method === 'sendVideo') result.video = { file_id: /^https?:/.test(String(body.video)) ? `vid_${result.message_id}_${chatId}` : body.video };
			if (uploaded) result[uploaded] = { file_id: `up_${result.message_id}_${chatId}` };
		} else if (method.startsWith('edit')) {
			result = { message_id: body.message_id, chat: { id: Number(chatId) } };
		}
		call.result = result;
		return new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: { 'Content-Type': 'application/json' } });
	}

	return {
		calls,
		handle,
		/** Calls addressed to a Telegram chat, optionally filtered by method. */
		to(chatId, method) {
			return calls.filter((c) => String(c.body.chat_id) === String(chatId) && (!method || c.method === method));
		},
		reset() {
			calls.length = 0;
		},
		/** Who Telegram says is an admin of a group (for getChatMember). */
		setAdmins(chatId, userIds) {
			chatAdmins.set(String(chatId), new Set(userIds.map(String)));
		},
	};
}

export async function createHarness(extraEnv = {}) {
	const db = new D1Sqlite(':memory:');
	loadSchema(db);

	const telegram = createFakeTelegram();
	const realFetch = globalThis.fetch;
	globalThis.fetch = async (input, init) => {
		const url = typeof input === 'string' ? input : input.url;
		if (url.startsWith('https://api.telegram.org/')) return telegram.handle(url, init);
		if (/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) return realFetch(input, init); // other local instances
		return new Response('offline in tests', { status: 503 });
	};

	const hub = createMemoryHub();
	setRealtimeDriver(hub.driver);

	const env = {
		DB: db,
		BOT_TOKEN,
		ADMIN_ID: '1',
		BOT_USERNAME: 'PureTalkTestBot',
		MEDIA_PUBLIC_URL: 'https://media.test',
		GREET_CARD_LATER: 'off', // no 20 s background wait per search; tests call greeterTick()
		...extraEnv,
	};
	globalThis.env = env;
	// Instance settings are cached per process: load this test's (empty) database's.
	await (await import('../src/config/instance.js')).ensureInstanceSettings(env, { force: true });

	const pending = [];
	const ctx = { waitUntil: (p) => pending.push(Promise.resolve(p)) };
	const settle = async () => {
		while (pending.length) await Promise.allSettled(pending.splice(0));
	};

	let updateId = 1;
	const h = {
		env,
		db,
		telegram,
		hub,
		ctx,
		settle,
		async close() {
			await settle();
			globalThis.fetch = realFetch;
			setRealtimeDriver(null);
			db.close();
		},
	};

	/** A Telegram user with a finished profile. */
	h.telegramUser = async (tgId, profile = {}) => {
		const { freshUser, saveUser, getUser } = await import('../src/core/user.js');
		const u = freshUser();
		Object.assign(u.profile, { setupCompleted: true, age: '25', gender: 'm', ...profile });
		await saveUser(env, String(tgId), u);
		const saved = await getUser(env, String(tgId));
		const id = saved.id;
		let msgId = 1;

		const send = async (fields) => {
			const { processUpdate } = await import('../src/handlers/update.js');
			const message = { message_id: msgId++, date: Math.floor(Date.now() / 1000), chat: { id: Number(tgId), type: 'private' }, from: { id: Number(tgId) }, ...fields };
			await processUpdate({ update_id: updateId++, message }, env, ctx);
			await settle();
			return message;
		};

		return {
			id,
			tgId: String(tgId),
			text: (text, extra = {}) => send({ text, ...extra }),
			send,
			async click(data, messageId = 1) {
				const { processUpdate } = await import('../src/handlers/update.js');
				await processUpdate(
					{
						update_id: updateId++,
						callback_query: {
							id: `cb${updateId}_${Math.random().toString(36).slice(2, 8)}`,
							from: { id: Number(tgId) },
							data,
							message: { message_id: messageId, chat: { id: Number(tgId), type: 'private' } },
						},
					},
					env,
					ctx,
				);
				await settle();
			},
			calls: (method) => telegram.to(tgId, method),
			/** Latest inline button (by callback_data prefix) the bot showed this chat. */
			findButton(prefix) {
				const calls = telegram.to(tgId);
				for (let i = calls.length - 1; i >= 0; i--) {
					const c = calls[i];
					const kb = c.body.reply_markup?.inline_keyboard;
					if (!kb) continue;
					const b = kb.flat().find((x) => x.callback_data?.replace(/^~/, '').startsWith(prefix)); // ~: sent by a server they visit
					if (b) return { callback_data: b.callback_data, message_id: c.body.message_id || c.result?.message_id || 1 };
				}
				return null;
			},
			async press(prefix) {
				const b = this.findButton(prefix);
				if (!b) throw new Error(`telegram user ${tgId} has no button ${prefix}`);
				await this.click(b.callback_data, b.message_id);
				return b.callback_data;
			},
			lastText: () => telegram.to(tgId).filter((c) => c.body.text || c.body.caption).at(-1)?.body.text,
		};
	};

	/** A web user: guest account via the real API, connected over the in-memory hub. */
	h.webUser = async ({ age = 25, nsfw = false, registered = true, profile = {} } = {}) => {
		const { handleApiRequest } = await import('../src/handlers/api/auth.js');
		const res = await handleApiRequest(
			new Request('https://puretalk.test/api/auth/guest', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': `10.0.0.${updateId++ % 250}` },
				body: JSON.stringify({ age, nsfwEnabled: nsfw }),
			}),
			env,
			ctx,
		);
		const auth = await res.json();
		const id = auth.user_id;
		if (registered) await db.prepare("UPDATE users SET account_status = 'registered' WHERE id = ?").bind(id).run();
		if (Object.keys(profile).length) {
			const { getUser, saveUser } = await import('../src/core/user.js');
			const u = await getUser(env, id);
			Object.assign(u.profile, profile);
			await saveUser(env, id, u);
		}

		const events = [];
		const socket = { send: (s) => events.push(JSON.parse(s)) };
		hub.add(id, socket);

		const frame = async (f) => {
			const { handleWebFrame } = await import('../src/platform/web/inbound.js');
			const replies = [];
			await handleWebFrame(env, id, f, ctx, (ev) => replies.push(ev));
			await settle();
			return replies;
		};

		const messages = () => {
			const byId = new Map();
			for (const e of events) {
				if (e.type === 'message') byId.set(e.message.message_id, e.message);
				if (e.type === 'delete') byId.delete(e.message_id);
			}
			return [...byId.values()];
		};

		return {
			id,
			session: auth.session_id,
			events,
			frame,
			text: (text, extra = {}) => frame({ type: 'send', client_id: `c${events.length}`, text, ...extra }),
			media: (kind, url, text = '') => frame({ type: 'send', client_id: 'm', text, media: { kind, url } }),
			click: (messageId, data) => frame({ type: 'callback', message_id: messageId, data }),
			messages,
			botMessages: () => messages().filter((m) => m.direction === 'out'),
			lastBot: () => messages().filter((m) => m.direction === 'out').at(-1),
			findButton(label) {
				for (const m of messages().reverse()) {
					for (const b of (m.reply_markup?.inline_keyboard || []).flat()) {
						if (b.callback_data && (b.callback_data.startsWith(label) || b.text.includes(label))) return { message: m, button: b };
					}
				}
				return null;
			},
			async press(prefix) {
				const found = this.findButton(prefix);
				if (!found) throw new Error(`web user has no button ${prefix}`);
				await this.click(found.message.message_id, found.button.callback_data);
				return found.button.callback_data;
			},
			/** Toasts / alerts from answerCallbackQuery. */
			answers: () => events.filter((e) => e.type === 'callback_answer'),
			state: () => events.filter((e) => e.type === 'state').at(-1),
			clear: () => (events.length = 0),
		};
	};

	return h;
}
