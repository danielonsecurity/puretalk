// GIF search through the server (/api/gifs): the Giphy key is a server setting
// (GIPHY_API_KEY or the setup wizard), checked before it's saved.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h, realFetch;
const asked = [];
beforeEach(async () => {
	h = await createHarness();
	realFetch = globalThis.fetch;
	globalThis.fetch = async (input, init) => {
		const url = typeof input === 'string' ? input : input.url;
		if (url.startsWith('https://api.giphy.com/')) {
			asked.push(url);
			if (url.includes('api_key=BADKEY')) return new Response('{}', { status: 401 });
			return Response.json({ data: [{ id: 'g1', title: 'cat', images: { fixed_width_downsampled: { url: 'https://media.giphy.com/media/g1/200w_d.gif' }, fixed_width: { url: 'https://media.giphy.com/media/g1/200w.gif', width: '200', height: '150' } } }] });
		}
		return realFetch(input, init);
	};
});
afterEach(async () => {
	globalThis.fetch = realFetch;
	await h.close();
});

async function call(path, session) {
	const worker = (await import('../src/index.js')).default;
	const res = await worker.fetch(new Request(`https://puretalk.test${path}`, { headers: { Authorization: `Bearer ${session}` } }), h.env, h.ctx);
	return { status: res.status, data: await res.json().catch(() => null) };
}

describe('GIFs', () => {
	it('says GIFs are not set up until a key is saved; the wizard checks the key with Giphy first', async () => {
		const web = await h.webUser({ age: 30 });
		expect((await call('/api/gifs?q=cat', web.session)).data.error).toBe('not_configured');
		const { handleSetupApi } = await import('../src/handlers/api/setup.js');
		const bad = await handleSetupApi(null, h.env, { role: 'admin', method: 'POST', body: { giphyKey: 'BADKEYBADKEYBADKEYBADKEY' } });
		expect(bad.status).toBe(400);
		const good = await (await handleSetupApi(null, h.env, { role: 'admin', method: 'POST', body: { giphyKey: 'GOODKEYGOODKEYGOODKEY12' } })).json();
		expect(good.gifs).toEqual({ source: 'web' });
		expect(JSON.stringify(good)).not.toContain('GOODKEY'); // never sent back
		const res = await call('/api/gifs?q=cat', web.session);
		expect(res.data.gifs[0]).toMatchObject({ id: 'g1', url: 'https://media.giphy.com/media/g1/200w_d.gif', preview: 'https://media.giphy.com/media/g1/200w.gif' });
		expect(asked.at(-1)).toMatch(/search\?api_key=GOODKEY.*q=cat.*rating=g/);
	});

	it('GIPHY_API_KEY in the configuration works too, and needs a session', async () => {
		h.env.GIPHY_API_KEY = 'ENVKEYENVKEYENVKEYENVKEY';
		const web = await h.webUser({ age: 30 });
		expect((await call('/api/gifs', web.session)).data.gifs).toHaveLength(1);
		expect(asked.at(-1)).toMatch(/trending\?api_key=ENVKEY/);
		expect((await call('/api/gifs', 'nope')).status).toBe(401);
		delete h.env.GIPHY_API_KEY;
	});
});
