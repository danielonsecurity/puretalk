// src/platform/storage.js
//
// Uploaded media (web users' photos, videos, GIFs). Browsers upload straight to
// storage with a short-lived signed PUT URL, then send the public URL as a chat
// message. Three backends, picked from configuration:
//
//   1. S3-compatible API (R2, AWS S3, MinIO, Backblaze, ...): presigned PUT.
//      S3_ENDPOINT + S3_BUCKET + S3_ACCESS_KEY_ID + S3_SECRET_ACCESS_KEY
//      (the older R2_ACCOUNT_ID / R2_BUCKET_NAME / R2_* names still work).
//   2. A bucket binding (env.MEDIA_BUCKET: R2 on Workers, a folder on Node)
//      behind this server's own signed PUT endpoint, /api/media/put/<key>.
//
// Files are served from MEDIA_PUBLIC_URL, or by this server at /api/media/files/.

import { AwsClient } from 'aws4fetch';

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const PUT_TTL_MS = 30 * 60 * 1000;
const KEY_RE = /^[0-9a-f-]{36}\.[a-z0-9]{2,5}$/;

/** What a stored file is served as, by extension. Nothing here runs in a browser (no html, svg). */
export const CONTENT_TYPES = {
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	png: 'image/png',
	webp: 'image/webp',
	gif: 'image/gif',
	mp4: 'video/mp4',
	webm: 'video/webm',
	mov: 'video/quicktime',
	tgs: 'application/x-tgsticker',
	ogg: 'audio/ogg',
	mp3: 'audio/mpeg',
	m4a: 'audio/mp4',
	pdf: 'application/pdf',
	bin: 'application/octet-stream', // any other document
};

function s3Config(env) {
	const accessKeyId = env.S3_ACCESS_KEY_ID || env.R2_ACCESS_KEY_ID;
	const secretAccessKey = env.S3_SECRET_ACCESS_KEY || env.R2_SECRET_ACCESS_KEY;
	const endpoint = env.S3_ENDPOINT || (env.R2_ACCOUNT_ID ? `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : null);
	if (!accessKeyId || !secretAccessKey || !endpoint) return null;
	return {
		accessKeyId,
		secretAccessKey,
		endpoint: endpoint.replace(/\/$/, ''),
		bucket: env.S3_BUCKET || env.R2_BUCKET_NAME || 'puretalk-media',
		region: env.S3_REGION || 'auto',
	};
}

function baseUrl(env) {
	return (env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
}

export function mediaPublicUrl(env, key) {
	const base = env.MEDIA_PUBLIC_URL || (baseUrl(env) ? `${baseUrl(env)}/api/media/files` : 'https://media.puretalk.chat');
	return `${base.replace(/\/$/, '')}/${key}`;
}

/** Origins (scheme + host) web clients may reference as uploaded media. */
export function mediaOrigins(env) {
	try {
		return [new URL(mediaPublicUrl(env, 'x')).origin];
	} catch {
		return [];
	}
}

/** The key of a file stored here, from its public URL (or null: not ours). */
export function keyOfOwnMedia(env, url) {
	if (typeof url !== 'string') return null;
	const key = url.split('/').pop();
	return KEY_RE.test(key) && url === mediaPublicUrl(env, key) ? key : null;
}

/** Stores a file the server itself received. Returns its public URL, or null without storage. */
export async function storeMedia(env, key, bytes) {
	const contentType = CONTENT_TYPES[key.split('.').pop()];
	if (!KEY_RE.test(key) || !contentType) return null;
	if (s3Config(env)) {
		const res = await fetch(await createUploadUrl(env, key, contentType), { method: 'PUT', headers: { 'Content-Type': contentType }, body: bytes });
		if (!res.ok) throw new Error(`storage: HTTP ${res.status}`);
	} else {
		if (!env.MEDIA_BUCKET) return null;
		await env.MEDIA_BUCKET.put(key, bytes, { httpMetadata: { contentType } });
	}
	return mediaPublicUrl(env, key);
}

/** Reads a stored file: { bytes } or { error: 'gone' | 'too_big' }. */
export async function readMedia(env, key, maxBytes = MAX_UPLOAD_BYTES) {
	let size, body;
	if (env.MEDIA_BUCKET) {
		const obj = await env.MEDIA_BUCKET.get(key);
		if (!obj) return { error: 'gone' };
		({ size, body } = obj);
	} else {
		const res = await fetch(mediaPublicUrl(env, key));
		if (!res.ok) return { error: 'gone' };
		size = Number(res.headers.get('Content-Length') || 0);
		body = res.body;
	}
	if (size > maxBytes) {
		await body?.cancel?.().catch(() => {});
		return { error: 'too_big' };
	}
	const bytes = new Uint8Array(await new Response(body).arrayBuffer());
	return bytes.byteLength > maxBytes ? { error: 'too_big' } : { bytes };
}

async function hmac(env, data) {
	const secret = env.MEDIA_SIGNING_KEY || env.BOT_TOKEN || 'puretalk-dev';
	const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(`upload:${secret}`), { name: 'HMAC', hash: 'SHA-256' }, false, [
		'sign',
	]);
	const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)));
	let s = '';
	for (const b of sig) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function safeEqual(a, b) {
	if (a.length !== b.length) return false;
	let r = 0;
	for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return r === 0;
}

/** Where the browser should PUT a new file. */
export async function createUploadUrl(env, key, contentType, requestUrl) {
	const s3 = s3Config(env);
	if (s3) {
		const aws = new AwsClient({ accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey, service: 's3', region: s3.region });
		const signed = await aws.sign(new Request(`${s3.endpoint}/${s3.bucket}/${key}`, { method: 'PUT', headers: { 'Content-Type': contentType } }), {
			aws: { signQuery: true, allHeaders: true },
		});
		return signed.url;
	}
	if (!env.MEDIA_BUCKET) return null;
	const exp = Date.now() + PUT_TTL_MS;
	const sig = await hmac(env, `${key}|${contentType}|${exp}`);
	const origin = baseUrl(env) || new URL(requestUrl).origin;
	return `${origin}/api/media/put/${key}?ct=${encodeURIComponent(contentType)}&exp=${exp}&s=${sig}`;
}

/** PUT /api/media/put/<key>: the bucket-binding upload endpoint. */
export async function handleSignedPut(request, env) {
	const url = new URL(request.url);
	const key = url.pathname.split('/').pop();
	const ct = url.searchParams.get('ct') || '';
	const exp = Number(url.searchParams.get('exp') || 0);
	const sig = url.searchParams.get('s') || '';
	if (!KEY_RE.test(key) || !env.MEDIA_BUCKET) return new Response('Not Found', { status: 404 });
	if (!exp || exp < Date.now() || !safeEqual(sig, await hmac(env, `${key}|${ct}|${exp}`))) {
		return new Response('Forbidden', { status: 403 });
	}
	if ((request.headers.get('Content-Type') || '').split(';')[0] !== ct) return new Response('Content-Type mismatch', { status: 400 });
	const declared = Number(request.headers.get('Content-Length') || 0);
	if (declared > MAX_UPLOAD_BYTES) return new Response('File too large', { status: 413 });

	const body = new Uint8Array(await request.arrayBuffer());
	if (body.byteLength > MAX_UPLOAD_BYTES) return new Response('File too large', { status: 413 });
	if (await env.MEDIA_BUCKET.head?.(key)) return new Response('Conflict', { status: 409 });
	await env.MEDIA_BUCKET.put(key, body, { httpMetadata: { contentType: ct } });
	return new Response(null, { status: 200, headers: { 'Access-Control-Allow-Origin': '*' } });
}

/** GET /api/media/files/<key>: serves uploads when there is no separate media host. */
export async function handleMediaFile(request, env) {
	const key = new URL(request.url).pathname.split('/').pop();
	if (!KEY_RE.test(key) || !env.MEDIA_BUCKET) return new Response('Not Found', { status: 404 });
	const obj = await env.MEDIA_BUCKET.get(key);
	if (!obj) return new Response('Not Found', { status: 404 });
	return new Response(obj.body, {
		headers: {
			'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream',
			'Cache-Control': 'public, max-age=31536000, immutable',
			'X-Content-Type-Options': 'nosniff',
			'Access-Control-Allow-Origin': '*', // web apps of other servers show these too (animated stickers are fetched by script)
		},
	});
}
