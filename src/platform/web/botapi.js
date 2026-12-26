// src/platform/web/botapi.js
//
// A Telegram Bot API emulator for web users. tg() routes any call whose
// recipient is a web user here, so all bot features (menus, edits, deletes,
// games, dice, media, stickers, callbacks) behave on the web exactly as on
// Telegram, with real per-chat message ids.

import { toHtml, htmlToPlain } from './format.js';
import * as store from './store.js';
import { proxyUrlFor, getTelegramFilePath, stickerFormat } from './media.js';
import { deliverToWeb } from '../realtime.js';
import { keyOfOwnMedia } from '../storage.js';

const MEDIA_FIELDS = {
	sendPhoto: ['photo', 'photo'],
	sendVideo: ['video', 'video'],
	sendAnimation: ['animation', 'animation'],
	sendSticker: ['sticker', 'sticker'],
	sendDocument: ['document', 'document'],
	sendVoice: ['voice', 'voice'],
	sendAudio: ['audio', 'audio'],
	sendVideoNote: ['video_note', 'video_note'],
};

const DICE_FACES = { '🎲': 6, '🎯': 6, '🎳': 6, '🏀': 5, '⚽': 5, '🎰': 64 };

const ok = (result) => ({ ok: true, webUser: true, result });
const fail = (description, code = 400) => ({ ok: false, webUser: true, error_code: code, description });

const isHttp = (s) => typeof s === 'string' && /^https?:\/\//i.test(s);

/** Turns a Bot API media reference (Telegram file_id or URL) into something a browser can load. */
export async function resolveMedia(env, kind, ref, body = {}) {
	if (!ref) return null;
	const media = { kind };
	if (body.has_spoiler) media.spoiler = true;

	if (typeof ref === 'object' && ref.file_id) ref = ref.file_id;
	if (typeof ref !== 'string') return null;

	if (isHttp(ref) || ref.startsWith('data:') || ref.startsWith('/api/media/')) {
		if (/api\.telegram\.org\/file\/bot/i.test(ref)) return null; // never leak the bot token
		media.url = ref;
		if (kind === 'sticker') media.format = stickerFormat(ref);
		if (body._file_name) media.name = body._file_name;
		// Animated stickers are fetched by script: from our own address, as the media host may not allow that (CORS).
		if (media.format === 'tgs' && env.MEDIA_BUCKET && keyOfOwnMedia(env, ref)) media.url = `/api/media/files/${keyOfOwnMedia(env, ref)}`;
		if (kind === 'animation' || (kind === 'photo' && /\.gif(\?|$)/i.test(ref))) media.kind = 'animation';
		return media;
	}

	// A Telegram file_id.
	media.tg_file_id = ref;
	media.url = await proxyUrlFor(env, ref);
	if (kind === 'sticker') {
		const path = await getTelegramFilePath(env, ref).catch(() => null);
		media.format = stickerFormat(path || '');
		if (body.thumbnail_file_id && media.format === 'tgs') {
			media.thumb_url = await proxyUrlFor(env, body.thumbnail_file_id);
		}
	}
	return media;
}

function splitReplyMarkup(markup) {
	if (!markup) return { inline: undefined, keyboard: undefined };
	if (markup.inline_keyboard) {
		return { inline: markup.inline_keyboard.length ? { inline_keyboard: markup.inline_keyboard } : undefined, keyboard: undefined };
	}
	if (markup.keyboard) return { inline: undefined, keyboard: { keyboard: markup.keyboard, one_time: !!markup.one_time_keyboard } };
	if (markup.remove_keyboard) return { inline: undefined, keyboard: null };
	return { inline: undefined, keyboard: undefined };
}

function resultFor(userId, stored) {
	const r = store.toTelegramMessage(userId, stored);
	if (stored.dice) r.dice = stored.dice;
	return r;
}

async function emit(env, userId, events) {
	return deliverToWeb(env, userId, events);
}

async function storeOutgoing(env, userId, payload, replyMarkup) {
	const { inline, keyboard } = splitReplyMarkup(replyMarkup);
	if (inline) payload.reply_markup = inline;
	const msg = await store.insertMessage(env, userId, 'out', payload);
	const events = [{ type: 'message', message: msg }];
	if (keyboard !== undefined) {
		await store.setReplyKeyboard(env, userId, keyboard);
		events.push({ type: 'reply_keyboard', keyboard });
	}
	const delivered = await emit(env, userId, events);
	// Ephemeral: what one person sent another is only kept until it is delivered.
	if (delivered > 0 && payload.meta?.kind === 'relay') await store.forgetContent(env, userId, msg.message_id);
	return msg;
}

async function sendNew(env, userId, method, body) {
	const payload = {};
	if (body.reply_to_message_id || body.reply_parameters?.message_id) {
		payload.reply_to_message_id = Number(body.reply_to_message_id || body.reply_parameters.message_id);
	}
	if (body._meta) payload.meta = body._meta;

	if (method === 'sendMessage') {
		payload.html = toHtml(body.text, body.parse_mode);
		payload.text = body.parse_mode ? htmlToPlain(payload.html) : String(body.text ?? '');
	} else if (method === 'sendDice') {
		const emoji = body.emoji || '🎲';
		const faces = DICE_FACES[emoji] || 6;
		const fixed = Number(body._value);
		payload.dice = { emoji, value: fixed >= 1 && fixed <= faces ? fixed : 1 + Math.floor(Math.random() * faces) };
		payload.html = '';
		payload.text = '';
	} else if (MEDIA_FIELDS[method]) {
		const [kind, field] = MEDIA_FIELDS[method];
		const media = await resolveMedia(env, kind, body[field], body);
		if (!media) return fail('Bad Request: wrong file identifier/HTTP URL specified');
		if (body._meta?.sticker_emoji) media.emoji = body._meta.sticker_emoji;
		payload.media = media;
		payload.html = toHtml(body.caption || '', body.parse_mode);
		payload.text = htmlToPlain(payload.html);
	} else if (method === 'sendInvoice') {
		payload.meta = { kind: 'invoice' };
		payload.html = `<b>${toHtml(body.title || '', null)}</b>\n${toHtml(body.description || '', null)}\n\n<i>Payments with Telegram Stars are only available in the Telegram app.</i>`;
		payload.text = htmlToPlain(payload.html);
	} else {
		return null;
	}

	const msg = await storeOutgoing(env, userId, payload, body.reply_markup);
	return ok(resultFor(userId, msg));
}

async function edit(env, userId, method, body) {
	const messageId = Number(body.message_id);
	const current = await store.getMessage(env, userId, messageId);
	if (!current) return fail('Bad Request: message to edit not found');

	const patch = { edit_date: Math.floor(Date.now() / 1000) };
	const { inline } = splitReplyMarkup(body.reply_markup);

	if (method === 'editMessageText') {
		if (current.media) return fail('Bad Request: there is no text in the message to edit');
		patch.html = toHtml(body.text, body.parse_mode);
		patch.text = htmlToPlain(patch.html);
		patch.reply_markup = inline; // Telegram drops the keyboard unless it is re-sent
	} else if (method === 'editMessageCaption') {
		patch.html = toHtml(body.caption || '', body.parse_mode);
		patch.text = htmlToPlain(patch.html);
		patch.reply_markup = inline;
	} else if (method === 'editMessageReplyMarkup') {
		patch.reply_markup = inline;
	} else if (method === 'editMessageMedia') {
		const m = body.media || {};
		const media = await resolveMedia(env, m.type === 'photo' ? 'photo' : m.type || 'document', m.media, m);
		if (!media) return fail('Bad Request: wrong file identifier/HTTP URL specified');
		patch.media = media;
		patch.html = toHtml(m.caption || '', m.parse_mode);
		patch.text = htmlToPlain(patch.html);
		patch.reply_markup = inline;
	}

	const next = await store.updateMessage(env, userId, messageId, patch);
	await emit(env, userId, [{ type: 'message', message: next }]);
	return ok(resultFor(userId, next));
}

/**
 * copyMessage where the source and/or target is a web chat.
 * @param sendTelegram (method, body) => Promise  — used when the target is a Telegram chat
 */
export async function copyFromWeb(env, fromUserId, messageId, target, body, sendTelegram) {
	const src = await store.getMessage(env, fromUserId, messageId);
	if (!src) return fail('Bad Request: message to copy not found');

	const captionHtml = body.caption !== undefined ? toHtml(body.caption, body.parse_mode) : src.html;
	const replyId = body.reply_to_message_id;

	if (target.kind === 'web') {
		const payload = { html: captionHtml, text: htmlToPlain(captionHtml) };
		if (src.media) payload.media = { ...src.media };
		if (src.dice) payload.dice = { ...src.dice };
		if (replyId) payload.reply_to_message_id = Number(replyId);
		if (body._meta) payload.meta = body._meta;
		const msg = await storeOutgoing(env, target.userId, payload, body.reply_markup);
		return ok({ message_id: msg.message_id });
	}

	// Web -> Telegram: re-send the content natively.
	const base = { chat_id: target.chatId, reply_to_message_id: replyId, reply_markup: body.reply_markup, parse_mode: 'HTML' };
	if (src.media) {
		const ref = src.media.tg_file_id || absoluteUrl(env, src.media.url);
		const method = {
			photo: 'sendPhoto',
			video: 'sendVideo',
			animation: 'sendAnimation',
			sticker: 'sendSticker',
			voice: 'sendVoice',
			audio: 'sendAudio',
			video_note: 'sendVideoNote',
		}[src.media.kind] || 'sendDocument';
		const field = method === 'sendDocument' ? 'document' : src.media.kind;
		const out = { ...base, [field]: ref, has_spoiler: src.media.spoiler || undefined };
		if (method !== 'sendSticker' && method !== 'sendVideoNote') out.caption = captionHtml;
		return sendTelegram(method, out);
	}
	// Telegram cannot send a dice with a chosen value, so show the result as text.
	if (src.dice) return sendTelegram('sendMessage', { ...base, text: `${src.dice.emoji} <b>${src.dice.value}</b>` });
	return sendTelegram('sendMessage', { ...base, text: captionHtml || '…' });
}

function absoluteUrl(env, url) {
	if (!url || isHttp(url)) return url;
	const base = env.PUBLIC_BASE_URL || 'https://puretalk.chat';
	return `${base.replace(/\/$/, '')}${url}`;
}

/** Entry point used by tg() for calls whose chat is a web user. */
export async function callWebBotApi(env, userId, method, body = {}) {
	switch (method) {
		case 'sendMessage':
		case 'sendPhoto':
		case 'sendVideo':
		case 'sendAnimation':
		case 'sendSticker':
		case 'sendDocument':
		case 'sendVoice':
		case 'sendAudio':
		case 'sendVideoNote':
		case 'sendDice':
		case 'sendInvoice':
			return sendNew(env, userId, method, body);

		case 'editMessageText':
		case 'editMessageCaption':
		case 'editMessageReplyMarkup':
		case 'editMessageMedia':
			return edit(env, userId, method, body);

		case 'deleteMessage': {
			const tomb = await store.deleteMessage(env, userId, body.message_id);
			if (!tomb) return fail('Bad Request: message to delete not found');
			await emit(env, userId, [{ type: 'delete', message_id: tomb.message_id, rev: tomb.rev }]);
			return ok(true);
		}

		case 'deleteMessages': {
			for (const id of body.message_ids || []) await callWebBotApi(env, userId, 'deleteMessage', { message_id: id });
			return ok(true);
		}

		case 'sendChatAction':
			await emit(env, userId, [{ type: 'chat_action', action: body.action || 'typing' }]);
			return ok(true);

		case 'getChat':
			return ok({ id: userId, type: 'private' });

		default:
			// Telegram-only features (pinning, reactions, member queries, ...) are no-ops on the web.
			return ok(true);
	}
}

/** answerCallbackQuery for callback ids minted by the web transport ("web:<userId>:<nonce>"). */
export async function answerWebCallback(env, callbackId, body = {}) {
	const userId = String(callbackId).split(':')[1];
	if (!userId) return ok(true);
	await emit(env, userId, [
		{ type: 'callback_answer', callback_id: callbackId, text: body.text || '', show_alert: !!body.show_alert, url: body.url },
	]);
	return ok(true);
}
