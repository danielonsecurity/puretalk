// src/platform/translate.js
//
// Machine translation behind one function, so self-hosters can swap providers:
//   - Cloudflare Workers AI (env.AI binding), the default on Workers
//   - any LibreTranslate-compatible server (env.TRANSLATE_URL [+ env.TRANSLATE_API_KEY])
// Returns null when no provider is configured or translation fails; callers then
// deliver the original text.

import { getAiCode } from '../config/geo.js';
import { sanitize } from '../lib/utils.js';

const TIMEOUT_MS = 4000;
const MAX_ATTEMPTS = 2;

function withTimeout(promise) {
	return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('translate timeout')), TIMEOUT_MS))]);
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

export async function translateText(env, text, sourceLang, targetLang) {
	if (!text) return null;
	const source = getAiCode(sourceLang);
	const target = getAiCode(targetLang);
	if (source === target) return null;

	const provider = env?.AI ? viaWorkersAI : env?.TRANSLATE_URL ? viaLibreTranslate : null;
	if (!provider) return null;

	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
		try {
			const out = await provider(env, text, source, target);
			if (out) return sanitize(out);
		} catch (e) {
			console.warn(`[TRANSLATE-FAIL] attempt ${attempt}/${MAX_ATTEMPTS}: ${e.message}`);
		}
	}
	return null;
}
