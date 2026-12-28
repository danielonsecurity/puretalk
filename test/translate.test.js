// Translation router: DeepL first (better on chat), M2M100 fallback, skip the junk, cache repeats.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { translateText, worthTranslating } from '../src/platform/translate.js';

describe('worthTranslating', () => {
	it('skips commands, emoji/number/URL noise; keeps real words', () => {
		expect(worthTranslating('hello there')).toBe(true);
		expect(worthTranslating('!gif cats')).toBe(false);
		expect(worthTranslating('😀😀🔥')).toBe(false);
		expect(worthTranslating('12345')).toBe(false);
		expect(worthTranslating('https://example.com')).toBe(false);
		expect(worthTranslating('  ')).toBe(false);
	});
});

describe('translateText router', () => {
	let fetchMock, realFetch;
	beforeEach(() => {
		realFetch = globalThis.fetch;
		fetchMock = vi.fn(async () =>
			new Response(JSON.stringify({ translations: [{ text: 'HOLA', detected_source_language: 'EN' }] }), {
				status: 200,
				headers: { 'Content-Type': 'application/json' },
			}),
		);
		globalThis.fetch = fetchMock;
	});
	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	const deeplEnv = () => ({ DEEPL_API_KEY: 'test-key:fx' });

	it('uses DeepL when a key is set, and hits its free host', async () => {
		const out = await translateText(deeplEnv(), 'hello', 'en', 'es');
		expect(out).toBe('HOLA');
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchMock.mock.calls[0][0]).toContain('api-free.deepl.com');
	});

	it('does not call the API for junk (saves characters)', async () => {
		expect(await translateText(deeplEnv(), '!gif cats', 'en', 'es')).toBe(null);
		expect(await translateText(deeplEnv(), '🔥🔥', 'en', 'es')).toBe(null);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('caches a repeat so the second identical message costs nothing', async () => {
		await translateText(deeplEnv(), 'cache me please', 'en', 'es');
		await translateText(deeplEnv(), 'cache me please', 'en', 'es');
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('falls back to Workers AI for a language DeepL does not support', async () => {
		const ai = { run: vi.fn(async () => ({ translated_text: 'คำแปล' })) };
		const out = await translateText({ DEEPL_API_KEY: 'test-key:fx', AI: ai }, 'hello', 'en', 'th');
		expect(out).toBe('คำแปล');
		expect(fetchMock).not.toHaveBeenCalled(); // DeepL skipped: 'th' isn't in its map
		expect(ai.run).toHaveBeenCalledTimes(1);
	});

	it('falls back to Workers AI when DeepL errors (e.g. quota used up)', async () => {
		globalThis.fetch = vi.fn(async () => new Response('quota', { status: 456 }));
		const ai = { run: vi.fn(async () => ({ translated_text: 'bonjour-ai' })) };
		const out = await translateText({ DEEPL_API_KEY: 'test-key:fx', AI: ai }, 'good morning distinct', 'en', 'fr');
		expect(out).toBe('bonjour-ai');
		expect(ai.run).toHaveBeenCalledTimes(1);
	});

	it('does nothing when no provider is configured, or source == target', async () => {
		expect(await translateText({}, 'unseen phrase no provider', 'en', 'es')).toBe(null);
		expect(await translateText(deeplEnv(), 'same language phrase', 'en', 'en')).toBe(null);
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
