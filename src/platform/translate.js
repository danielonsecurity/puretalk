// src/platform/translate.js
//
// Machine translation behind one function, so self-hosters can swap providers. In order:
//   - DeepL (env.DEEPL_API_KEY), much better on casual chat; free keys end in ":fx" and
//     cover 500k characters/month at no cost. Used only for the languages it supports.
//   - Cloudflare Workers AI (env.AI binding), the default on Workers (m2m100-1.2b).
//   - any LibreTranslate-compatible server (env.TRANSLATE_URL [+ env.TRANSLATE_API_KEY]).
// Returns null when nothing is configured, the text isn't worth translating, or every
// provider fails; callers then deliver the original text. A small in-memory cache and a
// skip-the-junk check keep the character count (and so the cost) down.

import { getAiCode } from '../config/geo.js';
import { sanitize } from '../lib/utils.js';

const TIMEOUT_MS = 4000;
const MAX_ATTEMPTS = 2;

function withTimeout(promise) {
	return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('translate timeout')), TIMEOUT_MS))]);
}

// --- DeepL language codes (keyed by our 'ai' code). Source uses the base code; a few
//     targets must name a region. Anything not here falls back to the next provider. ---
const DEEPL = {
	ar: 'AR', bg: 'BG', cs: 'CS', da: 'DA', de: 'DE', el: 'EL', en: 'EN', es: 'ES', et: 'ET',
	fi: 'FI', fr: 'FR', hu: 'HU', id: 'ID', it: 'IT', ja: 'JA', ko: 'KO', lt: 'LT', lv: 'LV',
	nb: 'NB', nl: 'NL', pl: 'PL', pt: 'PT', ro: 'RO', ru: 'RU', sk: 'SK', sl: 'SL', sv: 'SV',
	tr: 'TR', uk: 'UK', zh: 'ZH',
};
const DEEPL_TARGET = { ...DEEPL, en: 'EN-US', pt: 'PT-BR' };

/** True when translating this message is worth a call: not a bot command, not emoji/number/URL noise. */
export function worthTranslating(text) {
	const s = String(text || '').trim();
	if (!s) return false;
	if (/^!\p{L}[\p{L}\p{N}_]*(?:\s|$)/u.test(s)) return false; // a bot command, e.g. "!gif cats"
	if (!/\p{L}/u.test(s)) return false; // only emoji, digits or punctuation
	if (s.split(/\s+/).every((w) => /^https?:\/\//i.test(w))) return false; // only link(s)
	return true;
}

async function viaDeepL(env, text, source, target) {
	const src = DEEPL[source];
	const tgt = DEEPL_TARGET[target];
	if (!src || !tgt) return null; // DeepL doesn't do this pair: let the next provider try
	const key = env.DEEPL_API_KEY;
	const host = (env.DEEPL_API_URL || (key.endsWith(':fx') ? 'https://api-free.deepl.com' : 'https://api.deepl.com')).replace(/\/$/, '');
	const res = await withTimeout(
		fetch(`${host}/v2/translate`, {
			method: 'POST',
			headers: { Authorization: `DeepL-Auth-Key ${key}`, 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ text, source_lang: src, target_lang: tgt }),
		}),
	);
	if (!res.ok) return null; // 456 = monthly quota used up; anything else = fall back for now
	const data = await res.json();
	return data?.translations?.[0]?.text || null;
}

async function viaWorkersAI(env, text, source, target) {
	const ai = await withTimeout(env.AI.run('@cf/meta/m2m100-1.2b', { text, source_lang: source, target_lang: target }));
	return ai?.translated_text || null;
}

async function viaLibreTranslate(env, text, source, target) {
	const res = await withTimeout(
		fetch(`${env.TRANSLATE_URL.replace(/\/$/, '')}/translate`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ q: text, source, target, format: 'text', api_key: env.TRANSLATE_API_KEY || undefined }),
		}),
	);
	if (!res.ok) return null;
	const data = await res.json();
	return data?.translatedText || null;
}

// A tiny in-process cache (no storage): repeats like "hi" or "lol" cost nothing the second time.
const CACHE_MAX = 1000;
const CACHE_TEXT_MAX = 200;
const cache = new Map();
function cacheGet(key) {
	const v = cache.get(key);
	if (v !== undefined) {
		cache.delete(key);
		cache.set(key, v); // move to most-recent
	}
	return v;
}
function cacheSet(key, value, text) {
	if (text.length > CACHE_TEXT_MAX) return;
	cache.set(key, value);
	if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

export async function translateText(env, text, sourceLang, targetLang) {
	if (!text) return null;
	const source = getAiCode(sourceLang);
	const target = getAiCode(targetLang);
	if (source === target) return null;
	if (!worthTranslating(text)) return null; // deliver the original; spend no call

	const cacheKey = `${source}>${target}:${text}`;
	const hit = cacheGet(cacheKey);
	if (hit !== undefined) return hit;

	const providers = [];
	if (env?.DEEPL_API_KEY) providers.push(viaDeepL);
	if (env?.AI) providers.push(viaWorkersAI);
	else if (env?.TRANSLATE_URL) providers.push(viaLibreTranslate);
	if (!providers.length) return null;

	for (const provider of providers) {
		for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
			try {
				const out = await provider(env, text, source, target);
				if (out) {
					const clean = sanitize(out);
					cacheSet(cacheKey, clean, text);
					return clean;
				}
				break; // provider can't do this pair (or returned nothing): try the next one
			} catch (e) {
				console.warn(`[TRANSLATE-FAIL] ${provider.name} attempt ${attempt}/${MAX_ATTEMPTS}: ${e.message}`);
			}
		}
	}
	return null;
}
