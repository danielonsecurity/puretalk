// src/platform/web/media.js
//
// Telegram media for web users. Telegram file URLs embed the bot token, so they
// must never reach a browser. Instead web clients get a signed proxy URL:
//   /api/media/tg/<file_id>?s=<hmac>
// and this Worker streams the file from Telegram.

const FILE_PATH_TTL_MS = 50 * 60 * 1000; // Telegram file paths are valid for >= 1 hour
const MAX_PROXY_BYTES = 20 * 1024 * 1024; // Bot API download limit

const CONTENT_TYPES = {
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	png: 'image/png',
	webp: 'image/webp',
	gif: 'image/gif',
	mp4: 'video/mp4',
	webm: 'video/webm',
	mov: 'video/quicktime',
	tgs: 'application/x-tgsticker',
	oga: 'audio/ogg',
	ogg: 'audio/ogg',
	mp3: 'audio/mpeg',
	m4a: 'audio/mp4',
	pdf: 'application/pdf',
};

const keyCache = new Map();

async function hmacKey(env) {
	const secret = env.MEDIA_SIGNING_KEY || env.BOT_TOKEN || 'puretalk-dev';
	if (!keyCache.has(secret)) {
		keyCache.set(
			secret,
			crypto.subtle.importKey('raw', new TextEncoder().encode(`media:${secret}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
		);
	}
	return keyCache.get(secret);
}

function b64url(buf) {
	let s = '';
	for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function signFileId(env, fileId) {
	const sig = await crypto.subtle.sign('HMAC', await hmacKey(env), new TextEncoder().encode(fileId));
	return b64url(sig).slice(0, 22);
}

function timingSafeEqual(a, b) {
	if (a.length !== b.length) return false;
	let r = 0;
	for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return r === 0;
}

export async function proxyUrlFor(env, fileId) {
	return `/api/media/tg/${encodeURIComponent(fileId)}?s=${await signFileId(env, fileId)}`;
}

/** Raw Bot API call that never goes through recipient routing. */
async function botApi(env, method, body) {
	const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
	return res.json().catch(() => null);
}

export async function getTelegramFilePath(env, fileId, { fresh = false } = {}) {
	if (!fresh) {
		const row = await env.DB.prepare('SELECT file_path, fetched_at FROM tg_files WHERE file_id = ?').bind(fileId).first();
		if (row && Date.now() - row.fetched_at < FILE_PATH_TTL_MS) return row.file_path;
	}
	const data = await botApi(env, 'getFile', { file_id: fileId });
	const path = data?.ok ? data.result?.file_path : null;
	if (!path) return null;
	await env.DB.prepare(
		`INSERT INTO tg_files (file_id, file_path, fetched_at) VALUES (?, ?, ?)
		 ON CONFLICT(file_id) DO UPDATE SET file_path = excluded.file_path, fetched_at = excluded.fetched_at`,
	)
		.bind(fileId, path, Date.now())
		.run();
	return path;
}

export function extOf(path) {
	const m = String(path || '').match(/\.([a-z0-9]+)(?:\?|$)/i);
	return m ? m[1].toLowerCase() : '';
}

export function contentTypeFor(path) {
	return CONTENT_TYPES[extOf(path)] || 'application/octet-stream';
}

/** Sticker format from a Telegram file path or URL: 'tgs' | 'webm' | 'webp' | other ext. */
export function stickerFormat(pathOrUrl) {
	return extOf(pathOrUrl) || 'webp';
}

export async function handleTelegramMediaProxy(request, env) {
	const url = new URL(request.url);
	const fileId = decodeURIComponent(url.pathname.replace(/^\/api\/media\/tg\//, ''));
	const sig = url.searchParams.get('s') || '';

	if (!fileId || !timingSafeEqual(sig, await signFileId(env, fileId))) {
		return new Response('Not Found', { status: 404 });
	}

	let path = await getTelegramFilePath(env, fileId);
	if (!path) return new Response('Not Found', { status: 404 });

	let upstream = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${path}`);
	if (upstream.status === 404) {
		path = await getTelegramFilePath(env, fileId, { fresh: true });
		if (!path) return new Response('Not Found', { status: 404 });
		upstream = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${path}`);
	}
	if (!upstream.ok) return new Response('Upstream error', { status: 502 });

	const len = Number(upstream.headers.get('Content-Length') || 0);
	if (len > MAX_PROXY_BYTES) return new Response('Too large', { status: 413 });

	return new Response(upstream.body, {
		status: 200,
		headers: {
			'Content-Type': contentTypeFor(path),
			'Cache-Control': 'private, max-age=86400, immutable',
			'X-Content-Type-Options': 'nosniff',
		},
	});
}
