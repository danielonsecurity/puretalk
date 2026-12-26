// src/platform/federation/media.js
//
// Photos, stickers, voice messages and files across servers. The sending server hands
// the file itself over; the receiving one keeps its own copy (deleted with its other
// uploads, MEDIA_RETENTION_HOURS) and delivers it like something uploaded there. So it
// works from a server nobody can reach (behind NAT), and Telegram, which takes most kinds
// only as real files, gets them (lib/telegram.js uploads our own copies).
//
//   POST /api/federation/v1/media/<ext>   signed; the body is the file -> { url }
//
// The extension is in the path because the path is signed; it decides the content type
// (never the sender's word), so nothing that runs in a browser can be stored.

import { signRequest } from './keys.js';
import { extOf, getTelegramFilePath } from '../web/media.js';
import { CONTENT_TYPES, keyOfOwnMedia, readMedia, storeMedia } from '../storage.js';

export const MAX_FED_MEDIA_BYTES = 20 * 1024 * 1024; // what Telegram lets a bot download
const FILES_PER_MINUTE = 60; // from one server
const UPLOAD_TIMEOUT_MS = 30_000;

export const MEDIA_KINDS = ['photo', 'video', 'animation', 'sticker', 'voice', 'audio', 'document', 'video_note'];

/** Without a usable extension: what Telegram makes of each kind. */
const DEFAULT_EXT = { photo: 'jpg', video: 'mp4', animation: 'mp4', sticker: 'webp', voice: 'ogg', audio: 'mp3', video_note: 'mp4' };

const cleanName = (s) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f<>:"/\\|?*]/g, '').trim().slice(0, 100) : '') || undefined;

/** The media in a Telegram-shaped message: { kind, ref, emoji, name } or null. */
export function mediaOf(msg) {
	for (const kind of MEDIA_KINDS) {
		const m = msg[kind];
		const ref = Array.isArray(m) ? m[m.length - 1]?.file_id : m?.file_id;
		// A GIF also comes as a document: animation is listed first.
		if (ref) return { kind, ref: String(ref), emoji: m.emoji, name: cleanName(m.file_name) };
	}
	return null;
}

/** Puts received media into a Telegram-shaped message, as if sent here. */
export function putMedia(msg, { kind, url, emoji, name }) {
	if (kind === 'photo') msg.photo = [{ file_id: url }];
	else msg[kind] = { file_id: url, emoji: typeof emoji === 'string' ? emoji.slice(0, 8) : undefined, file_name: cleanName(name) };
	msg._webMedia = true;
	return msg;
}

/** The file behind a reference of ours: { bytes, ext }, { error }, or null for someone else's URL (GIPHY). */
async function load(env, kind, ref) {
	const key = keyOfOwnMedia(env, ref);
	if (key) {
		const file = await readMedia(env, key, MAX_FED_MEDIA_BYTES);
		return file.bytes ? { bytes: file.bytes, ext: extOf(key) } : file;
	}
	if (/^https?:\/\//.test(ref) || !env.BOT_TOKEN) return null;
	const path = await getTelegramFilePath(env, ref); // null above 20 MB, too
	if (!path) return { error: 'too_big' };
	const res = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${path}`, { signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS) });
	if (!res.ok) return { error: 'gone' };
	const bytes = new Uint8Array(await res.arrayBuffer());
	return bytes.byteLength > MAX_FED_MEDIA_BYTES ? { error: 'too_big' } : { bytes, ext: extOf(path) };
}

/**
 * Gives a file to another server.
 * @returns {{url: string} | {error: 'too_big'|'gone'|'unsupported'|'failed'}}
 *   url: what to send in its place there. unsupported: that server is too old for this.
 */
export async function handOver(env, serverUrl, { kind, ref }) {
	try {
		const file = await load(env, kind, ref);
		if (!file) return { url: ref };
		if (file.error) return file;
		// Telegram names voice messages .oga
		let ext = file.ext === 'oga' ? 'ogg' : file.ext;
		if (!CONTENT_TYPES[ext]) ext = DEFAULT_EXT[kind] || 'bin';
		const url = `${serverUrl}/api/federation/v1/media/${ext}`;
		const res = await fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/octet-stream', ...(await signRequest(env, 'POST', url, file.bytes)) },
			body: file.bytes,
			signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
		});
		// An older server has no such address: it takes this for an oversized or badly signed request.
		if ([401, 404, 413].includes(res.status)) return { error: 'unsupported' };
		const data = await res.json().catch(() => ({}));
		return res.ok && /^https?:\/\//.test(data.url || '') ? { url: data.url } : { error: 'failed' };
	} catch (e) {
		console.error('[FED-MEDIA] hand-over failed:', e?.name || e);
		return { error: 'failed' };
	}
}

/** The receiving side. `authorize(bytes)` checks the signature and returns the peer's name. */
export async function receiveMedia(env, request, authorize) {
	const ext = new URL(request.url).pathname.split('/').pop();
	if (!CONTENT_TYPES[ext]) return { status: 415, data: { error: 'unsupported_type' } };
	// Before reading a large body: is it a server we know at all?
	const claimed = await env.DB.prepare("SELECT 1 FROM fed_peers WHERE name = ? AND status = 'approved'").bind(request.headers.get('X-PT-Server') || '').first();
	if (!claimed) return { status: 403, data: { error: 'unknown_server' } };
	if (Number(request.headers.get('Content-Length') || 0) > MAX_FED_MEDIA_BYTES) return { status: 413, data: { error: 'too_large' } };
	const bytes = new Uint8Array(await request.arrayBuffer());
	if (bytes.byteLength > MAX_FED_MEDIA_BYTES) return { status: 413, data: { error: 'too_large' } };
	if (!bytes.byteLength) return { status: 400, data: { error: 'empty' } };
	const peer = await authorize(bytes);

	const minute = Math.floor(Date.now() / 60000) * 60;
	const row = await env.DB.prepare(
		`INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)
		 ON CONFLICT(key) DO UPDATE SET
			count = CASE WHEN rate_limits.window_start = excluded.window_start THEN rate_limits.count + 1 ELSE 1 END,
			window_start = excluded.window_start
		 RETURNING count`,
	)
		.bind(`fedmedia:${peer}`, minute)
		.first();
	if ((row?.count || 0) > FILES_PER_MINUTE) return { status: 429, data: { error: 'slow_down' } };

	const url = await storeMedia(env, `${crypto.randomUUID()}.${ext}`, bytes);
	return url ? { status: 200, data: { url } } : { status: 404, data: { error: 'no_storage' } };
}
