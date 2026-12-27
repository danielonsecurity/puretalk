// src/platform/federation/limits.js
//
// What one server may ask of this one.

/** Counts a request under `key`; true when there were more than `max` this minute (or other window). */
export async function limited(env, key, max, windowSec = 60) {
	const start = Math.floor(Date.now() / 1000 / windowSec) * windowSec;
	const row = await env.DB.prepare(
		`INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)
		 ON CONFLICT(key) DO UPDATE SET
			count = CASE WHEN rate_limits.window_start = excluded.window_start THEN rate_limits.count + 1 ELSE 1 END,
			window_start = excluded.window_start
		 RETURNING count`,
	)
		.bind(key, start)
		.first();
	return (row?.count || 0) > max;
}

/** The request's body, never reading more than `max` bytes. Throws { status: 413 }. */
export async function readBody(request, max) {
	const tooLarge = { status: 413, error: 'too_large' };
	if (Number(request.headers.get('Content-Length') || 0) > max) throw tooLarge;
	if (!request.body) return new Uint8Array(0);
	const chunks = [];
	let size = 0;
	const reader = request.body.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > max) {
			await reader.cancel().catch(() => {});
			throw tooLarge;
		}
		chunks.push(value);
	}
	const out = new Uint8Array(size);
	let at = 0;
	for (const c of chunks) {
		out.set(c, at);
		at += c.byteLength;
	}
	return out;
}

export const cleanText = (s, n) => (typeof s === 'string' ? s : '').replace(/[<>\u0000-\u0008\u000b-\u001f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, n);
const clampAge = (a) => {
	const n = Number(a);
	return Number.isFinite(n) && n >= 13 && n <= 99 ? String(Math.floor(n)) : null;
};

/**
 * What another server says about one of its people, made safe to store and show.
 * age is null when it isn't a real one, and for a bot, which has none; 18+ content needs
 * an age that says 18.
 */
export function remoteProfile(remote) {
	const r = remote && typeof remote === 'object' ? remote : {};
	const bot = r.bot === true;
	const age = bot ? null : clampAge(r.age);
	const f = r.filters && typeof r.filters === 'object' ? r.filters : null;
	return {
		id: /^[\w.:-]{1,100}$/.test(String(r.id ?? '')) ? String(r.id) : '',
		bot,
		nickname: cleanText(r.nickname, 24),
		age,
		gender: ['m', 'w', 'd', 'a'].includes(r.gender) ? r.gender : 'a',
		nsfwEnabled: r.nsfwEnabled === true && Number(age) >= 18,
		botLang: /^[a-z]{2,3}(-[a-z]{2,4})?$/i.test(r.botLang || '') ? r.botLang : 'en',
		bio: cleanText(r.bio, 300),
		country: cleanText(r.country, 40),
		verified: r.verified === true,
		filters: f && {
			genderPref: Array.isArray(f.genderPref) ? f.genderPref.filter((g) => ['m', 'w', 'd', 'a'].includes(g)) : [],
			ageMin: Number(f.ageMin) || undefined,
			ageMax: Number(f.ageMax) || undefined,
		},
	};
}
