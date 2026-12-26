// src/handlers/relay/transport.js
//
// Relays a user's message to their 1v1 partner or group members. Every
// recipient, Telegram or web, is addressed by user id and reached through tg();
// the transport layer handles the platform. Media is referenced by Telegram
// file_id (Telegram origin) or URL (web origin); both work for both platforms.

import { saveMsgMap, saveMsgLink, getMsgLink, getMsgMap, getObserverGhostIndex } from '../../lib/db.js';
import { sendMessageHTML, tg } from '../../lib/telegram.js';
import { getAiCode } from '../../config/geo.js';
import { t } from '../../config/locales.js';
import { esc, chunkArray, sleep } from '../../lib/utils.js';
import { translateText } from '../../platform/translate.js';

export function getActionName(langCode, emoji) {
	const map = { '🎲': 'dice', '🎯': 'darts', '🏀': 'basketball', '⚽': 'football', '🎳': 'bowling', '🎰': 'slot_machine' };
	const key = map[emoji] ? `game_action_${map[emoji]}` : 'game_action_default';
	return t(langCode, key);
}

/** Giphy page/gif links -> direct CDN media (mp4 loops for animations). */
export function cleanGiphyUrl(url, kind) {
	if (!url || !url.includes('giphy.com')) return url;
	const match = url.match(/\/([a-zA-Z0-9]{12,24})\/[a-zA-Z0-9_]+\.gif/) || url.match(/\/([a-zA-Z0-9]{12,24})\/giphy\.gif/);
	if (!match) return url;
	return kind === 'animation' ? `https://media.giphy.com/media/${match[1]}/giphy.mp4` : `https://media.giphy.com/media/${match[1]}/giphy.gif`;
}

const ANIMATION_MIME = new Set(['image/gif', 'video/mp4', 'video/webm']);

/**
 * Normalizes a Telegram (or web-synthesized) message into one content descriptor.
 * @returns {{kind: string, ref?: string, emoji?: string, thumb?: string, dice?: object}}
 */
export function extractContent(msg) {
	if (msg.sticker) {
		return {
			kind: 'sticker',
			ref: msg.sticker.file_id,
			emoji: msg.sticker.emoji,
			thumb: msg.sticker.thumbnail?.file_id || msg.sticker.thumb?.file_id || undefined,
		};
	}
	if (msg.photo?.length) return { kind: 'photo', ref: msg.photo[msg.photo.length - 1].file_id };
	if (msg.video) return { kind: 'video', ref: msg.video.file_id };
	if (msg.animation) return { kind: 'animation', ref: msg.animation.file_id };
	if (msg.document) {
		const name = (msg.document.file_name || '').toLowerCase();
		const isAnim = ANIMATION_MIME.has(msg.document.mime_type) || /\.(gif|mp4|webm)$/.test(name);
		return { kind: isAnim ? 'animation' : 'document', ref: msg.document.file_id };
	}
	if (msg.voice) return { kind: 'voice', ref: msg.voice.file_id };
	if (msg.audio) return { kind: 'audio', ref: msg.audio.file_id };
	if (msg.video_note) return { kind: 'video_note', ref: msg.video_note.file_id };
	if (msg.dice) return { kind: 'dice', dice: msg.dice };
	if (msg.text) return { kind: 'text' };
	return { kind: 'unsupported' };
}

/**
 * Text version of a message type the web client can't render natively
 * (Telegram recipients get the real thing through copyMessage).
 */
export function describeUnsupported(msg) {
	const map = (lat, lon) => `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=16/${lat}/${lon}`;
	if (msg.venue) {
		const { location: l, title, address } = msg.venue;
		return `📍 <b>${esc(title || 'Venue')}</b>\n${esc(address || '')}\n<a href="${map(l.latitude, l.longitude)}">Open map</a>`;
	}
	if (msg.location) {
		const { latitude, longitude } = msg.location;
		return `📍 <a href="${map(latitude, longitude)}">Shared a location</a>${msg.location.live_period ? ' (live)' : ''}`;
	}
	if (msg.contact) {
		const name = [msg.contact.first_name, msg.contact.last_name].filter(Boolean).join(' ');
		return `👤 <b>${esc(name || 'Contact')}</b>${msg.contact.phone_number ? `\n${esc(msg.contact.phone_number)}` : ''}`;
	}
	if (msg.poll) {
		const opts = (msg.poll.options || []).map((o) => `• ${esc(o.text)}`).join('\n');
		return `📊 <b>${esc(msg.poll.question)}</b>\n${opts}\n<i>Vote in the Telegram app.</i>`;
	}
	if (msg.story) return '📖 <i>Shared a Telegram story (open Telegram to view).</i>';
	if (msg.game) return `🎮 <b>${esc(msg.game.title || 'Game')}</b>\n<i>Open Telegram to play.</i>`;
	return '📎 <i>Sent something only the Telegram app can show.</i>';
}

const MEDIA_METHOD = {
	photo: ['sendPhoto', 'photo'],
	video: ['sendVideo', 'video'],
	animation: ['sendAnimation', 'animation'],
	document: ['sendDocument', 'document'],
	voice: ['sendVoice', 'voice'],
	audio: ['sendAudio', 'audio'],
	video_note: ['sendVideoNote', 'video_note'],
};

/**
 * Sends one piece of content to one recipient.
 * @param opts.header   HTML prefix (sender label / reply header), already escaped
 * @param opts.textHtml HTML body for text messages
 * @param opts.lang     recipient language, for dice text
 */
/** A bot got this message: remember who wrote it, so it can charge or pay them (core/wallet.js). */
async function noteIfBot(env, targetId, msgId, authorId, roomId) {
	const { isBotAccount, noteBotSender } = await import('../../core/wallet.js');
	if (await isBotAccount(env, targetId)) await noteBotSender(env, targetId, msgId, authorId, roomId);
}

export async function sendContent(env, targetId, msg, content, opts) {
	const token = env.BOT_TOKEN;
	const { header = '', textHtml = '', replyId, spoiler, meta, lang = 'en', stickerLabel } = opts;
	const base = { chat_id: targetId, reply_to_message_id: replyId, _meta: meta, _file_name: msg.document?.file_name || msg.audio?.file_name };

	switch (content.kind) {
		case 'text':
			return sendMessageHTML(targetId, `${header}${textHtml}`, token, { reply_to_message_id: replyId, _meta: meta });

		case 'sticker': {
			if (stickerLabel || header) {
				await sendMessageHTML(targetId, stickerLabel || header, token, { reply_to_message_id: replyId, _meta: meta }).catch(() => {});
			}
			return tg(
				'sendSticker',
				{ ...base, sticker: content.ref, thumbnail_file_id: content.thumb, _meta: { ...meta, sticker_emoji: content.emoji } },
				token,
			);
		}

		case 'dice':
			return sendMessageHTML(
				targetId,
				`${header}${t(lang, 'msg_manual_roll', { action: getActionName(lang, content.dice.emoji), val: content.dice.value })}`,
				token,
				{ reply_to_message_id: replyId, _meta: meta },
			);

		case 'unsupported':
			return tg(
				'copyMessage',
				{
					...base,
					from_chat_id: String(msg._groupRelay?.chatId ?? msg.chat.id), // a Telegram group's message lives in the group
					message_id: msg.message_id,
					caption: header || undefined,
					parse_mode: 'HTML',
					_fallback_html: `${header}${describeUnsupported(msg)}`,
				},
				token,
			);

		default: {
			if (content.kind === 'video_note' && spoiler) {
				const blurred = await sendBlurredCircle(env, targetId, content.ref, { ...base, caption: header || undefined, parse_mode: 'HTML' }).catch((e) => {
					console.error('[RELAY] blurred circle failed', e?.message || e);
					return null;
				});
				if (blurred) return blurred;
			}
			const [method, field] = MEDIA_METHOD[content.kind];
			const ref = cleanGiphyUrl(content.ref, content.kind);
			const body = { ...base, [field]: ref, has_spoiler: spoiler || undefined };
			if (content.kind !== 'video_note') {
				body.caption = `${header}${esc(msg.caption || '')}`;
				body.parse_mode = 'HTML';
			}
			return tg(method, body, token);
		}
	}
}

/**
 * Telegram can't blur a round video message (sendVideoNote has no spoiler), so where media is
 * blurred, a circle goes to Telegram as a blurred ordinary video. The first one is fetched by
 * Telegram from our media proxy; the video id it returns is kept (2 days, lib/retention.js) and
 * reused for everyone else. Web recipients keep the circle: the web app blurs it.
 * Returns null when the circle should go as it is (web, or Telegram couldn't fetch it).
 */
export const BLURRED_CIRCLE_KEY = 'spoiler_video:';
const circleUploads = new Map(); // video note file id -> pending upload (this process)

async function sendBlurredCircle(env, targetId, noteFileId, body) {
	if (typeof noteFileId !== 'string' || !noteFileId) return null;
	const { resolveRecipient } = await import('../../platform/recipients.js');
	const to = await resolveRecipient(env, targetId);
	if (to?.kind !== 'telegram' && to?.mirror?.kind !== 'telegram') return null;

	const { getKV, putKV } = await import('../../lib/kv.js');
	const key = `${BLURRED_CIRCLE_KEY}${noteFileId}`;
	const send = (video) => tg('sendVideo', { ...body, video, has_spoiler: true, supports_streaming: true }, env.BOT_TOKEN);

	let videoId = await getKV(env, key, null);
	if (!videoId && circleUploads.has(noteFileId)) videoId = await circleUploads.get(noteFileId); // another recipient is uploading it
	if (videoId) {
		const res = await send(videoId);
		if (res?.ok) return res;
	}
	// The first: Telegram fetches the circle from our media proxy and makes it a video.
	let done;
	circleUploads.set(noteFileId, new Promise((r) => (done = r)));
	try {
		const { proxyUrlFor } = await import('../../platform/web/media.js');
		const base = String(env.PUBLIC_BASE_URL || 'https://puretalk.chat').replace(/\/$/, '');
		const res = await send(/^https?:/.test(noteFileId) ? noteFileId : `${base}${await proxyUrlFor(env, noteFileId)}`); // a URL: from another server
		const id = res?.ok ? res.result?.video?.file_id : null;
		if (id) await putKV(env, key, id);
		done(id || null);
		return res?.ok ? res : null;
	} catch (e) {
		done(null);
		throw e;
	} finally {
		circleUploads.delete(noteFileId); // whoever waits already holds the promise; later ones read the stored id
	}
}

function gameReplyHeader(replyText, lang) {
	const isTruth = replyText.includes('💡') || replyText.includes('TRUTH') || replyText.includes(t(lang, 'label_truth'));
	const isDare = replyText.includes('🔥') || replyText.includes('DARE') || replyText.includes(t(lang, 'label_dare'));
	if (!isTruth && !isDare) return '';
	return t(lang, 'msg_answered_game', { type: isTruth ? t(lang, 'label_truth') : t(lang, 'label_dare') });
}

export async function mapReply(env, roomId, senderId, replyMsgId) {
	for (let attempt = 0; attempt < 3; attempt++) {
		const g = await getMsgMap(env, roomId, senderId, replyMsgId);
		if (g) return g;
		await sleep(150);
	}
	return null;
}

function plainName(html) {
	return String(html || '').replace(/<[^>]*>?/gm, '');
}

/**
 * 1-on-1 relay to the partner.
 */
export async function relay1v1(msg, user, partner, env) {
	const pId = partner.id;
	const rId = `1v1_${[user.id, pId].sort().join('_')}`;
	// From another server, a message keeps the id its author's server gave it (replies thread across).
	const gMsgId = msg._gMsgId || `gmsg_${Date.now()}_${user.id.slice(-4)}`;
	const content = extractContent(msg);

	await saveMsgMap(env, rId, user.id, msg.message_id, gMsgId);
	await saveMsgLink(env, rId, gMsgId, user.id, msg.message_id);

	const pLang = partner.profile?.botLang || 'en';
	const senderLang = user.profile?.botLang || 'en';
	const speaksSender = (partner.profile?.languages || []).includes(senderLang);
	const manualOff = (partner.noTransUsers || []).includes(user.id);
	const needsTrans = senderLang !== pLang && !speaksSender && !manualOff;

	let textHtml = msg.text ? esc(msg.text) : '';
	if (needsTrans && msg.text) {
		const translated = await translateText(env, msg.text, senderLang, pLang);
		if (translated) {
			const { getLangId } = await import('../../config/geo.js');
			const cleanSenderLang = senderLang.length > 2 ? getLangId(senderLang) : senderLang;
			textHtml = `${esc(translated)}\n\n<tg-spoiler>${t(pLang, 'translation_hint_label', { from: t(pLang, `lang_${cleanSenderLang}`) })} \n\n<i>"${esc(msg.text)}"</i></tg-spoiler>`;
		}
	}
	if (user.wallet?.isPremium && textHtml) textHtml = `✨ <i>${textHtml}</i>`;

	let replyId;
	let header = '';
	if (msg.reply_to_message) {
		const gRId = msg._replyRef || (await mapReply(env, rId, user.id, msg.reply_to_message.message_id));
		if (gRId) {
			const local = await getMsgLink(env, rId, gRId, pId);
			if (local) replyId = Number(local);
		}
		header = gameReplyHeader(msg.reply_to_message.text || msg.reply_to_message.caption || '', pLang);
	}

	const res = await sendContent(env, pId, msg, content, {
		header,
		textHtml,
		replyId,
		spoiler: !!(user.profile?.nsfwEnabled || partner.profile?.nsfwEnabled) || !!msg._webMedia,
		lang: pLang,
		stickerLabel: header || undefined,
		// text: what was typed, without premium styling or translation (bots match on it).
		meta: { kind: 'relay', scope: '1v1', sender: { name: 'partner' }, text: msg.text ?? msg.caption ?? undefined },
	});

	if (res?.result?.message_id) {
		await saveMsgLink(env, rId, gMsgId, pId, res.result.message_id);
		await saveMsgMap(env, rId, pId, res.result.message_id, gMsgId);
		await noteIfBot(env, pId, res.result.message_id, user.id, null);
		// The copy on the partner's other app: replies made there thread too.
		if (res.result._mirror) await saveMsgMap(env, rId, pId, res.result._mirror.message_id, gMsgId);
	}
	return res;
}

/**
 * Group relay to one language bucket of recipients.
 */
export async function relayGroup(msg, user, bucket, gId, nameLabel, gMsgId, manualRH, isNsfw, env) {
	const content = extractContent(msg);
	const { getLangId } = await import('../../config/geo.js');
	const senderLang = user.profile?.botLang || 'en';
	const cleanSenderLang = senderLang.length > 2 ? getLangId(senderLang) : senderLang;

	let textHtml = msg.text ? esc(msg.text) : '';
	if (msg.text && getAiCode(bucket.label) !== getAiCode(senderLang)) {
		const translated = await translateText(env, msg.text, senderLang, bucket.label);
		if (translated) {
			textHtml = `${esc(translated)}\n\n<tg-spoiler>${t(bucket.label, 'translation_hint_label', { from: t(bucket.label, `lang_${cleanSenderLang}`) })} \n\n<i>"${esc(msg.text)}"</i></tg-spoiler>`;
		}
	}

	const isGhostActive = user.ghostEnabled && (user.wallet?.isPremium || (user.ghostUntil || 0) > Date.now());
	const mentions = msg._mentions;
	if (mentions?.tokens.length && textHtml) {
		const { renderMentions } = await import('./mentions.js');
		textHtml = renderMentions(textHtml, mentions.tokens);
	}
	if (user.wallet?.isPremium && !isGhostActive && textHtml) textHtml = `✨ <i>${textHtml}</i>`;

	for (const chunk of chunkArray(bucket.ids, 15)) {
		const links = msg.globalReplyId
			? await Promise.all(chunk.map((tid) => getMsgLink(env, gId, msg.globalReplyId, tid)))
			: chunk.map(() => null);

		await Promise.allSettled(
			chunk.map(async (targetId, i) => {
				const lRId = links[i];
				const replyId = lRId ? Number(lRId) : undefined;
				const replyHeader = lRId ? '' : manualRH;

				let label = nameLabel;
				if (isGhostActive) label = `👻 <b>Ghost_${getObserverGhostIndex(gId, user.id, targetId, user.ghostSalt || 0)}</b>`;
				const mentioned = mentions?.ids.has(String(targetId));

				const res = await sendContent(env, targetId, msg, content, {
					header: `${mentioned ? '🔔 ' : ''}${label}: ${replyHeader}`,
					textHtml,
					replyId,
					spoiler: isNsfw || undefined,
					lang: bucket.label,
					stickerLabel: `${label}: ${replyHeader}<i>(${t(bucket.label, 'label_sticker')})</i>`,
					meta: {
						kind: 'relay',
						scope: 'group',
						room_id: gId,
						room_type: isNsfw ? 'nsfw' : 'sfw',
						sender: { name: plainName(label) },
						text: msg.text ?? msg.caption ?? undefined, // as typed: no premium styling, no translation
						...(mentioned ? { mention: true } : {}),
					},
				});

				if (res?.result?.message_id) {
					await saveMsgLink(env, gId, gMsgId, targetId, res.result.message_id);
					await saveMsgMap(env, gId, targetId, res.result.message_id, gMsgId);
					await noteIfBot(env, targetId, res.result.message_id, user.id, gId);
					if (String(gId).startsWith('tg_')) await (await import('../../platform/telegram-groups/index.js')).notePost(env, targetId, res.result.message_id, user.id);
					if (res.result._mirror) await saveMsgMap(env, gId, targetId, res.result._mirror.message_id, gMsgId);
				}
			}),
		);
	}
}
