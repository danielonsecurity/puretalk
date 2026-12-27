// src/config/brand.js
//
// How a server presents itself: its own name, tagline, welcome text, colour and
// logo, set by its admin (setup wizard, "Your brand") and used on the web, in the
// Telegram bot and in the network's directory. Without them it's "PureTalk".
//
// Strings in config/locales say PureTalk; t() puts the server's name there.

import { instanceSettings } from './instance.js';

export const DEFAULT_NAME = 'PureTalk';
const LOGO_KEY = 'brand_logo';
export const MAX_LOGO_BYTES = 200 * 1024;

// No markup, template braces or invisible direction marks: these go into HTML and into t().
const line = (s, n) =>
	String(s ?? '')
		.replace(/[<>&{}$\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, n)
		.trim();

/** An admin's input, cleaned: only the fields that were given. Throws { error, message }. */
export function cleanBrand(input) {
	const out = {};
	if (input.name !== undefined) out.name = line(input.name, 40) || null;
	if (input.tagline !== undefined) out.tagline = line(input.tagline, 120) || null;
	if (input.topic !== undefined) out.topic = line(input.topic, 40) || null;
	if (input.welcome !== undefined) {
		const text = String(input.welcome ?? '').split(/\r?\n/).map((l) => line(l, 300)).join('\n').replace(/\n{3,}/g, '\n\n').trim();
		out.welcome = text.slice(0, 600) || null;
	}
	if (input.color !== undefined) {
		if (input.color && !/^#[0-9a-f]{6}$/i.test(input.color)) throw { error: 'bad_color', message: 'The colour must look like #4f46e5.' };
		out.color = input.color ? input.color.toLowerCase() : null;
	}
	if (input.languages !== undefined) {
		out.languages = Array.isArray(input.languages) ? [...new Set(input.languages.filter((l) => typeof l === 'string' && /^[a-z]{2,3}$/.test(l)))].slice(0, 10) : [];
	}
	return out;
}

/** { name, tagline, welcome, color, topic, languages, logo, custom }; logo is a path on this server or null. */
export function brand(env = globalThis.env) {
	const b = instanceSettings().brand || {};
	return {
		name: b.name || DEFAULT_NAME,
		tagline: b.tagline || line(env?.INSTANCE_DESCRIPTION, 200) || null,
		welcome: b.welcome || null,
		color: b.color || null,
		topic: b.topic || null,
		languages: b.languages || [],
		logo: b.logoVersion ? `/api/brand/logo?v=${b.logoVersion}` : null,
		custom: !!b.name && b.name !== DEFAULT_NAME,
	};
}

export const brandName = () => instanceSettings().brand?.name || DEFAULT_NAME;

// --- logo -------------------------------------------------------------------------

/** The image type from its first bytes. No SVG: it can carry scripts. */
function imageType(b) {
	if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
	if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
	const ascii = (from, to) => String.fromCharCode(...b.slice(from, to));
	if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
	return null;
}

/** Keeps the logo (base64) in the database: uploads are deleted after two days. Returns its version. */
export async function saveLogo(env, base64) {
	let bytes;
	try {
		if (typeof base64 !== 'string' || base64.length > MAX_LOGO_BYTES * 1.4) throw 0;
		bytes = Uint8Array.from(atob(base64.replace(/^data:[^,]*,/, '')), (c) => c.charCodeAt(0));
	} catch {
		throw { error: 'bad_logo', message: 'That image is too big or unreadable (200 KB at most).' };
	}
	const type = imageType(bytes);
	if (!type || bytes.length > MAX_LOGO_BYTES) throw { error: 'bad_logo', message: 'Use a PNG, JPEG or WebP image of 200 KB at most.' };
	const { putKV } = await import('../lib/kv.js');
	await putKV(env, LOGO_KEY, { type, data: base64.replace(/^data:[^,]*,/, '') });
	return Date.now().toString(36);
}

export async function removeLogo(env) {
	await env.DB.prepare('DELETE FROM kv_store WHERE key = ?').bind(LOGO_KEY).run();
}

/** GET /api/brand/logo */
export async function logoResponse(env) {
	const { getKV } = await import('../lib/kv.js');
	const logo = await getKV(env, LOGO_KEY, null);
	if (!logo?.data) return Response.json({ error: 'not_found' }, { status: 404 });
	return new Response(Uint8Array.from(atob(logo.data), (c) => c.charCodeAt(0)), {
		headers: {
			'Content-Type': logo.type,
			'Cache-Control': 'public, max-age=86400',
			'X-Content-Type-Options': 'nosniff',
			'Content-Security-Policy': "default-src 'none'",
		},
	});
}
