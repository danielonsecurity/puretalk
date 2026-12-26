// src/lib/telegram.js

import { resolveRecipient } from '../platform/recipients.js';

const API_BASE = 'https://api.telegram.org/bot';

// Methods whose target is body.chat_id.
const CHAT_METHODS = new Set([
	'sendMessage',
	'sendPhoto',
	'sendVideo',
	'sendAnimation',
	'sendSticker',
	'sendDocument',
	'sendVoice',
	'sendAudio',
	'sendVideoNote',
	'sendDice',
	'sendChatAction',
	'sendInvoice',
	'sendMediaGroup',
	'sendLocation',
	'sendPoll',
	'editMessageText',
	'editMessageCaption',
	'editMessageReplyMarkup',
	'editMessageMedia',
	'deleteMessage',
	'deleteMessages',
	'pinChatMessage',
	'unpinChatMessage',
	'setMessageReaction',
	'getChat',
	'forwardMessage',
]);

/**
 * Centralized Bot API caller and transport router.
 *
 * Every outbound call names its recipient by chat_id, which may be a Telegram id
 * or a PureTalk user id. Web recipients are served by the Bot API emulator in
 * platform/web/botapi.js, so callers never need to know which platform a user is on.
 *
 * Keys starting with "_" (e.g. _meta) are PureTalk hints for the web client and
 * are stripped before anything is sent to Telegram.
 */
export async function tg(method, body, token) {
	const env = globalThis.env;
	body = body ? { ...body } : {};

	// The web admin runs staff commands with a capture chat (src/admin/runner.js):
	// what they would send is collected and shown on the page instead.
	const captureTo = String(body.chat_id ?? body.callback_query_id ?? '');
	if (captureTo.startsWith('capture:')) return captureCall(captureTo, method, body);

	// A stand-in for someone on another server (federation/match.js): their own server talks to them.
	const target = body.chat_id ?? body.user_id;
	if (target !== undefined && String(target).startsWith('fedfed') && env?.DB) {
		const { standInOf } = await import('../platform/federation/match.js');
		if (await standInOf(env, target)) {
			return { ok: true, result: { message_id: 0, chat: { id: String(target) }, date: Math.floor(Date.now() / 1000) } };
		}
	}

	if (method === 'answerCallbackQuery') {
		const id = String(body.callback_query_id ?? '');
		if (id.startsWith('web:')) {
			const { answerWebCallback } = await import('../platform/web/botapi.js');
			return answerWebCallback(env, id, body);
		}
		if (!id || id === '0') return { ok: true, result: true }; // synthetic callback, nothing to answer
	}

	if (method === 'copyMessage') {
		const [to, from] = await Promise.all([resolveRecipient(env, body.chat_id), resolveRecipient(env, body.from_chat_id)]);
		if (!to) return { ok: false, error: 'chat not found' };
		if (from?.kind === 'web' || to.kind === 'web') {
			const botapi = await import('../platform/web/botapi.js');
			if (from?.kind === 'web') {
				return botapi.copyFromWeb(env, from.userId, body.message_id, to, body, (m, b) => tg(m, b, token));
			}
			// Telegram -> web: the Bot API cannot read a Telegram message back, so callers
			// that know the content pass it along (e.g. _dice); otherwise a placeholder.
			if (body._dice) {
				return botapi.callWebBotApi(env, to.userId, 'sendDice', { emoji: body._dice.emoji, _value: body._dice.value });
			}
			return botapi.callWebBotApi(env, to.userId, 'sendMessage', {
				text: body._fallback_html || body.caption || '📎',
				parse_mode: body._fallback_html ? 'HTML' : body.parse_mode,
				reply_to_message_id: body.reply_to_message_id,
				_meta: body._meta,
			});
		}
		body.chat_id = to.chatId;
		body.from_chat_id = from?.chatId ?? body.from_chat_id;
	} else if (body.chat_id !== undefined && CHAT_METHODS.has(method)) {
		const to = await resolveRecipient(env, body.chat_id);
		if (!to) return { ok: false, error: 'chat not found' };
		// _only: 'telegram' | 'web' sends to that app alone (e.g. showing a user their own message on the other app).
		if (body._only) {
			const target = to.kind === body._only ? to : to.mirror?.kind === body._only ? to.mirror : null;
			return target ? deliverTo(method, body, token, env, target) : { ok: false, error: `not on ${body._only}` };
		}
		if (to.mirror && MIRRORED.has(method)) return deliverMirrored(method, body, token, env, to);
		return deliverTo(method, body, token, env, to);
	}

	if (body.user_id !== undefined) {
		const to = await resolveRecipient(env, body.user_id);
		if (to?.kind === 'web') return { ok: false, webUser: true, error: 'Telegram-only method' };
		if (to) body.user_id = to.chatId;
	}

	return callTelegram(method, body, token, env);
}

// ---------------------------------------------------------------------------
// Delivery to one transport, and to both for accounts signed in on both apps.
// ---------------------------------------------------------------------------

const SENDS = new Set(['sendMessage', 'sendPhoto', 'sendVideo', 'sendAnimation', 'sendSticker', 'sendDocument', 'sendVoice', 'sendAudio', 'sendVideoNote', 'sendDice']);
const BY_ID = new Set(['editMessageText', 'editMessageCaption', 'editMessageReplyMarkup', 'editMessageMedia', 'deleteMessage']);
const MIRRORED = new Set([...SENDS, ...BY_ID, 'sendChatAction']);

const WEB_ID_BASE = 1_000_000_000_000; // see platform/web/store.js

/**
 * A reply target on the app we're sending to. Message ids are per app: a web id
 * used on Telegram points at some unrelated (old) Telegram message, so ids are
 * mapped to the other copy, or dropped when there is none.
 * `fromKind` is the app the id belongs to when the caller knows it.
 */
async function replyIdFor(env, userId, messageId, kind, fromKind) {
	const n = Number(messageId);
	if (!Number.isFinite(n) || n <= 0) return undefined;
	const own = fromKind || (n >= WEB_ID_BASE ? 'web' : 'telegram');
	if (own === kind) return n;
	if (userId) {
		const pair = await findPair(env, String(userId), n, own);
		if (pair && pair.ownerKind === own && pair.otherKind === kind) return pair.otherId;
	}
	// Old web ids (before WEB_ID_BASE) look like Telegram ids: keep the old behaviour for those.
	if (!fromKind && kind === 'web' && n < WEB_ID_BASE) return n;
	return undefined;
}

async function withReplyFor(env, body, to) {
	const id = body.reply_to_message_id ?? body.reply_parameters?.message_id;
	if (id === undefined || id === null) return body;
	const mapped = await replyIdFor(env, to.userId, id, to.kind, body._reply_kind);
	const out = { ...body, reply_to_message_id: mapped };
	if (body.reply_parameters) out.reply_parameters = mapped ? { ...body.reply_parameters, message_id: mapped } : undefined;
	delete out._reply_kind;
	return out;
}

async function deliverTo(method, body, token, env, to) {
	body = await withReplyFor(env, body, to);
	if (to.kind === 'web') {
		const { callWebBotApi } = await import('../platform/web/botapi.js');
		return callWebBotApi(env, to.userId, method, body);
	}
	// A Telegram group (platform/telegram-groups): ~15 posts a minute, then bundled.
	if (String(to.chatId).startsWith('-') && env?.DB) {
		const { deliverToGroup } = await import('../platform/telegram-groups/index.js');
		return deliverToGroup(env, method, { ...body, chat_id: to.chatId }, token);
	}
	return callTelegram(method, { ...body, chat_id: to.chatId }, token, env);
}

/** The pair a message id belongs to, preferring a copy on `preferKind`. */
async function findPair(env, userId, messageId, preferKind) {
	const id = Number(messageId);
	if (!Number.isFinite(id)) return null;
	const { results } = await env.DB.prepare(
		'SELECT a_kind, a_id, b_kind, b_id, created_at FROM mirror_map WHERE user_id = ? AND (a_id = ? OR b_id = ?) ORDER BY created_at DESC LIMIT 6',
	)
		.bind(userId, id, id)
		.all()
		.catch(() => ({ results: [] }));
	const sides = [];
	for (const r of results || []) {
		if (r.a_id === id) sides.push({ ownerKind: r.a_kind, ownerId: r.a_id, otherKind: r.b_kind, otherId: r.b_id });
		if (r.b_id === id) sides.push({ ownerKind: r.b_kind, ownerId: r.b_id, otherKind: r.a_kind, otherId: r.a_id });
	}
	return sides.find((x) => x.ownerKind === preferKind) || sides[0] || null;
}

/** The id of the other copy of a message (e.g. to map a reply made on the other app). */
export async function counterpartMessageId(env, userId, messageId, kind) {
	const p = await findPair(env, String(userId), messageId, kind);
	return p && p.ownerKind === kind ? p.otherId : null;
}

async function deliverMirrored(method, body, token, env, to) {
	const primary = to;
	const mirror = to.mirror;
	const userId = to.userId;

	if (method === 'sendChatAction') {
		deliverTo(method, body, token, env, mirror).catch(() => {});
		return deliverTo(method, body, token, env, primary);
	}

	if (BY_ID.has(method)) {
		const pair = await findPair(env, userId, body.message_id, primary.kind);
		if (!pair) return deliverTo(method, body, token, env, primary);
		const owner = pair.ownerKind === primary.kind ? primary : mirror;
		const other = owner === primary ? mirror : primary;
		const res = await deliverTo(method, { ...body, message_id: pair.ownerId }, token, env, owner);
		await deliverTo(method, { ...body, message_id: pair.otherId }, token, env, other).catch(() => {});
		return res;
	}

	// A new message: the primary app first, then a copy on the other one.
	const res = await deliverTo(method, body, token, env, primary);
	const primaryId = res?.result?.message_id;
	if (!res?.ok || !primaryId) return res;

	const copy = { ...body };
	let copyMethod = method;
	if (body.reply_to_message_id || body.reply_parameters) {
		// The reply target as the primary app got it, mapped onto the other app.
		const sent = await withReplyFor(env, body, primary);
		copy.reply_to_message_id = sent.reply_to_message_id;
		copy.reply_parameters = sent.reply_parameters;
		copy._reply_kind = primary.kind;
	}
	if (method === 'sendDice') {
		// Both copies must show the same roll.
		const value = res.result.dice?.value;
		if (mirror.kind === 'web') copy._value = value;
		else {
			copyMethod = 'sendMessage';
			copy.text = `${body.emoji || '🎲'} ${value}`;
		}
	}
	const r2 = await deliverTo(copyMethod, copy, token, env, mirror).catch(() => null);
	const mirrorId = r2?.result?.message_id;
	if (mirrorId) {
		await env.DB.prepare('INSERT INTO mirror_map (user_id, a_kind, a_id, b_kind, b_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
			.bind(userId, primary.kind, primaryId, mirror.kind, mirrorId, Date.now())
			.run()
			.catch(() => {});
		res.result._mirror = { kind: mirror.kind, message_id: mirrorId };
	}
	return res;
}

function stripPrivate(body) {
	const out = {};
	for (const [k, v] of Object.entries(body)) {
		if (k.startsWith('_') || v === undefined) continue;
		if (k === 'thumbnail_file_id') continue; // internal hint, not a Bot API field
		out[k] = v;
	}
	return out;
}

// ---------------------------------------------------------------------------
// Files stored on this server (or, while visiting, on the host): Telegram takes a URL for
// photos, videos and GIFs, but wants round videos, animated stickers, voice messages and
// most documents uploaded. The first send uploads; the file id it returns serves the rest.
// ---------------------------------------------------------------------------

const FILE_FIELD = { sendPhoto: 'photo', sendVideo: 'video', sendAnimation: 'animation', sendSticker: 'sticker', sendDocument: 'document', sendVoice: 'voice', sendAudio: 'audio', sendVideoNote: 'video_note' };
const BY_URL = new Set(['sendPhoto', 'sendVideo', 'sendAnimation']);
const UPLOAD_MAX_BYTES = 50 * 1024 * 1024;
const uploads = new Map(); // `${method}|${url}` -> Promise<file id or null>

async function downloadFile(env, url, from) {
	const { keyOfOwnMedia, readMedia } = await import('../platform/storage.js');
	const key = keyOfOwnMedia(env, url);
	if (key) return (await readMedia(env, key, UPLOAD_MAX_BYTES)).bytes || null;
	if (!from) return null;
	const res = await fetch(from, { redirect: 'error', signal: AbortSignal.timeout(20000) });
	if (!res.ok || Number(res.headers.get('Content-Length') || 0) > UPLOAD_MAX_BYTES) return null;
	return new Uint8Array(await res.arrayBuffer());
}

const sentFileId = (method, r) => (method === 'sendPhoto' ? r?.photo?.at(-1)?.file_id : r?.[FILE_FIELD[method]]?.file_id) || null;

/** Sends a stored file as an upload (or by the id of its first upload). Null: not a file we can read. */
async function sendAsFile(method, body, token, env) {
	const field = FILE_FIELD[method];
	const url = body[field];
	const key = `${method}|${url}`;
	const again = async (id) => callTelegramJson(method, { ...body, [field]: id }, token, env);
	// Several people get the same file at once: one uploads, the others wait for its id.
	// (A loop: if that upload fails, exactly one of them takes over.)
	while (uploads.has(key)) {
		const known = await uploads.get(key);
		if (known) return again(known);
	}

	let done;
	uploads.set(key, new Promise((r) => (done = r)));
	if (uploads.size > 500) uploads.delete(uploads.keys().next().value);
	let id = null;
	try {
		const bytes = await downloadFile(env, url, body._download);
		if (!bytes) return null;
		const { CONTENT_TYPES } = await import('../platform/storage.js');
		const ext = new URL(url).pathname.split('.').pop();
		const form = new FormData();
		for (const [k, v] of Object.entries(stripPrivate(body))) if (k !== field) form.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
		const name = body._file_name || `${field}.${CONTENT_TYPES[ext] ? ext : 'bin'}`;
		form.append(field, new Blob([bytes], { type: CONTENT_TYPES[ext] || 'application/octet-stream' }), name);
		const res = await callTelegramJson(method, body, token, env, form);
		id = res?.ok ? sentFileId(method, res.result) : null;
		return res;
	} catch (e) {
		console.error('[TG-UPLOAD]', method, e?.message || e);
		return null;
	} finally {
		if (!id) uploads.delete(key);
		done(id);
	}
}

export async function callTelegram(method, body, token, env) {
	const url = FILE_FIELD[method] ? body[FILE_FIELD[method]] : null;
	if (typeof url !== 'string' || !/^https?:\/\//.test(url)) return callTelegramJson(method, body, token, env);
	if (!BY_URL.has(method)) return (await sendAsFile(method, body, token, env)) || callTelegramJson(method, body, token, env);
	const res = await callTelegramJson(method, body, token, env);
	// Telegram couldn't fetch it (too big for a URL, or this server isn't public): upload it.
	if (res && !res.ok && res.error_code === 400 && /URL|webpage|wrong type|file/i.test(res.description || '')) return (await sendAsFile(method, body, token, env)) || res;
	return res;
}

/** @param form a FormData to send instead of the JSON body (file uploads) */
async function callTelegramJson(method, body, token, env, form = null) {
	const payload = stripPrivate(body);
	const MAX_RETRIES = 2;
	const RETRY_DELAY_MS = 1500;
	const TIMEOUT_MS = form ? 45000 : 15000;

	for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);

		try {
			const res = await fetch(`${API_BASE}${token}/${method}`, {
				method: 'POST',
				headers: form ? {} : { 'Content-Type': 'application/json' }, // a form sets its own
				body: form || JSON.stringify(payload),
				signal: controller.signal,
			});

			clearTimeout(timeoutId);
			const resJson = await res.json();

			if (!res.ok) {
				const description = resJson.description || '';
				const targetId = payload.chat_id || payload.user_id;

				if (
					res.status === 403 ||
					description.includes('blocked') ||
					description.includes('chat not found') ||
					description.includes('deactivated')
				) {
					if (targetId && /^\d+$/.test(String(targetId))) {
						console.log(`[CLEANUP] Removing dead/blocked user: ${targetId}`);
						const { destroyUser } = await import('../core/user.js');
						destroyUser(env, String(targetId)).catch(() => {});
					}
					return { ok: false, blocked: true };
				}

				if (res.status >= 500 && attempt < MAX_RETRIES) {
					console.warn(`[TG-RETRY] ${res.status} from Telegram, retrying (${attempt + 1}/${MAX_RETRIES + 1})`);
					await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
					continue;
				}

				return { ok: false, error: description, error_code: res.status, description };
			}

			return resJson;
		} catch (e) {
			clearTimeout(timeoutId);

			if (e.name === 'AbortError') {
				console.warn(`[TG FETCH TIMEOUT] ${method} aborted after ${TIMEOUT_MS / 1000}s (Attempt ${attempt + 1}/${MAX_RETRIES + 1}).`);
				return null;
			}

			// "fetch failed" alone says nothing: the cause says why (DNS, no IPv6 route, a firewall...).
			const c = e.cause || {};
			const why = [c.code, c.syscall, c.address && `${c.address}${c.port ? `:${c.port}` : ''}`, c.message && c.message !== e.message ? c.message : null].filter(Boolean).join(' ');
			console.warn(`[TG FETCH CRASH] ${method}: ${e.message}${why ? ` (${why})` : ''} (Attempt ${attempt + 1}/${MAX_RETRIES + 1}). This server can't reach api.telegram.org: check its DNS, IPv6 and firewall.`);
			if (attempt < MAX_RETRIES) {
				await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
				continue;
			}
			return null;
		}
	}
}

// ============================================================
// MARKDOWN HELPERS
// ============================================================
export function escapeMd(s) {
	if (s === null || s === undefined) return '';
	return String(s).replace(/([_*`$$$$])/g, '\\\$1');
}

// ============================================================
// CORE: SENDING & EDITING
// ============================================================

/**
 * Send a plain message (Markdown).
 */
export async function sendMessage(chatId, text, token) {
	return tg(
		'sendMessage',
		{
			chat_id: chatId,
			text,
			parse_mode: 'Markdown',
		},
		token,
	);
}

/**
 * Send a plain message (HTML).
 */
export async function sendMessageHTML(chatId, text, token, opts = {}) {
	const { disablePreview, ...rest } = opts;
	return tg(
		'sendMessage',
		{
			...rest,
			chat_id: chatId,
			text,
			parse_mode: 'HTML',
			disable_web_page_preview: disablePreview ?? true,
			reply_to_message_id: opts.reply_to_message_id || undefined,
			reply_markup: opts.reply_markup || undefined,
		},
		token,
	);
}

/**
 * Send a message WITH an inline keyboard (Markdown).
 */
export async function sendMenu(chatId, text, buttons, token, parseMode = 'Markdown') {
	return tg(
		'sendMessage',
		{
			chat_id: chatId,
			text,
			parse_mode: parseMode,
			reply_markup: { inline_keyboard: buttons },
		},
		token,
	);
}

/**
 * Send a message WITH an inline keyboard (HTML).
 */
export async function sendMenuHTML(chatId, text, buttons, token) {
	return tg(
		'sendMessage',
		{
			chat_id: chatId,
			text,
			parse_mode: 'HTML',
			disable_web_page_preview: true,
			reply_markup: { inline_keyboard: buttons },
		},
		token,
	);
}

/**
 * Smart helper: if `msgId` is provided, EDIT that message.
 * Otherwise SEND a new one.
 */
export async function sendMenuOrEdit(chatId, text, buttons, token, msgId = null, parseMode = 'Markdown') {
	const body = {
		chat_id: chatId,
		text,
		parse_mode: parseMode,
		reply_markup: { inline_keyboard: buttons },
	};
	if (parseMode === 'HTML') body.disable_web_page_preview = true;

	if (msgId) {
		body.message_id = msgId;
		const result = await tg('editMessageText', body, token);
		if (result === null || result.ok === false) {
			delete body.message_id;
			return tg('sendMessage', body, token);
		}
		return result;
	}
	return tg('sendMessage', body, token);
}

// ============================================================
// CALLBACKS
// ============================================================

/**
 * Acknowledge an inline button tap.
 */
export async function answerCallback(cbId, token, text = '', showAlert = false) {
	if (!cbId || cbId === '0') return { ok: true };

	if (globalThis.answeredCallbacks?.has(cbId)) return { ok: true };
	if (!globalThis.answeredCallbacks) globalThis.answeredCallbacks = new Set();
	globalThis.answeredCallbacks.add(cbId);

	return tg(
		'answerCallbackQuery',
		{
			callback_query_id: cbId,
			text,
			show_alert: showAlert,
		},
		token,
	);
}

// ============================================================
// MEDIA / FORWARDING
// ============================================================

/**
 * Copy a message from one chat to another.
 */
export async function copyMessage(toChatId, fromChatId, messageId, token) {
	return tg(
		'copyMessage',
		{
			chat_id: toChatId,
			from_chat_id: fromChatId,
			message_id: messageId,
		},
		token,
	);
}

// ============================================================
// TELEGRAM STARS INVOICES
// ============================================================

/**
 * Launch a Telegram Stars invoice in the user's chat.
 */
export async function sendStarsInvoice(chatId, { title, description, payload, stars }, token) {
	return tg(
		'sendInvoice',
		{
			chat_id: chatId,
			title,
			description,
			payload,
			provider_token: '',
			currency: 'XTR',
			prices: [{ label: title, amount: stars }],
		},
		token,
	);
}

/**
 * Reply to a pre_checkout_query.
 */
export async function answerPreCheckout(preCheckoutQueryId, token, ok = true, errorMessage = '') {
	const body = {
		pre_checkout_query_id: preCheckoutQueryId,
		ok,
	};
	if (!ok && errorMessage) body.error_message = errorMessage;
	return tg('answerPreCheckoutQuery', body, token);
}

// ============================================================
// REFUNDS
// ============================================================
export async function refundStarPayment(userId, telegramPaymentChargeId, token) {
	return tg(
		'refundStarPayment',
		{
			user_id: userId,
			telegram_payment_charge_id: telegramPaymentChargeId,
		},
		token,
	);
}

// --- Capture chats (web admin tools) ---------------------------------------------

const captures = new Map(); // id -> [{ method, text, buttons }]

export function startCapture(id) {
	captures.set(id, []);
	return `capture:${id}`;
}

export function endCapture(id) {
	const out = captures.get(id) || [];
	captures.delete(id);
	return out;
}

function captureCall(chat, method, body) {
	const list = captures.get(chat.slice('capture:'.length));
	const result = { message_id: (list?.length || 0) + 1, chat: { id: chat }, date: Math.floor(Date.now() / 1000) };
	if (!list) return { ok: true, result };
	const buttons = body.reply_markup?.inline_keyboard || null;
	if (method === 'answerCallbackQuery') {
		if (body.text) list.push({ kind: 'toast', text: body.text });
	} else if (method.startsWith('edit') && list.length && body.message_id) {
		const prev = list[Number(body.message_id) - 1];
		if (prev) Object.assign(prev, { text: body.text ?? body.caption ?? prev.text, buttons: buttons ?? prev.buttons, parseMode: body.parse_mode || prev.parseMode });
		return { ok: true, result: { ...result, message_id: body.message_id } };
	} else if (body.text !== undefined || body.caption !== undefined) {
		list.push({ kind: 'message', text: body.text ?? body.caption ?? '', parseMode: body.parse_mode || null, buttons });
	}
	return { ok: true, result };
}
