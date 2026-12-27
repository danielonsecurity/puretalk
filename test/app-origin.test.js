// Who may call the API from a browser: other web apps (their server menu) unless the admin
// lists allowed origins, and the Android app always.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

const APP = 'https://app.puretalk.invalid', OTHER = 'https://other.example';
let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(() => h.close());

async function allowed(origin, method = 'GET') {
	const worker = (await import('../src/index.js')).default;
	const res = await worker.fetch(new Request('https://puretalk.test/api/config', { method, headers: { Origin: origin } }), h.env, h.ctx);
	return res.headers.get('Access-Control-Allow-Origin');
}

describe('origins', () => {
	it('any, when none are listed', async () => {
		h.env.ALLOWED_ORIGINS = '';
		expect(await allowed(OTHER)).toBe(OTHER);
		expect(await allowed(APP, 'OPTIONS')).toBe(APP);
	});
	it('only those listed, and the Android app', async () => {
		h.env.ALLOWED_ORIGINS = 'https://mine.example';
		expect(await allowed('https://mine.example')).toBe('https://mine.example');
		expect(await allowed(OTHER)).toBeNull();
		expect(await allowed(OTHER, 'OPTIONS')).toBeNull();
		expect(await allowed(APP)).toBe(APP);
		expect(await allowed(APP, 'OPTIONS')).toBe(APP);
	});
});
