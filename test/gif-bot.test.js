// GifBot's !red (examples/bots/gif-bot.mjs) against a fake RedGIFs.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { startGifBot, isBlocked } from '../examples/bots/gif-bot.mjs';

let bot;
afterEach(() => {
	bot?.stop();
	vi.unstubAllGlobals();
});

const clip = (name, tags, extra = {}) => ({ type: 1, verified: true, tags, urls: { sd: `https://media.redgifs.com/${name}.mp4` }, ...extra });

function start({ clips = {}, suggest = [], status = 200 }) {
	const asked = [];
	vi.stubGlobal('fetch', async (url) => {
		const u = new URL(url);
		if (u.pathname.endsWith('/temporary')) return Response.json({ token: 't' });
		if (status !== 200) return new Response('', { status, headers: { 'retry-after': '120' } });
		if (u.pathname.endsWith('/suggest')) return Response.json(suggest);
		asked.push(Object.fromEntries(u.searchParams));
		return Response.json({ gifs: clips[u.searchParams.get('tags')] || [], pages: 1 });
	});
	const sent = [];
	let ws;
	class FakeWS {
		static OPEN = 1;
		readyState = 1;
		constructor() {
			ws = this;
			this.listeners = {};
			setTimeout(() => this.emit('open', {}), 0);
		}
		addEventListener(t, f) {
			(this.listeners[t] ||= []).push(f);
		}
		emit(t, e) {
			this[`on${t}`]?.(e);
			for (const f of this.listeners[t] || []) f(e);
		}
		send(s) {
			sent.push(JSON.parse(s));
		}
		close() {}
	}
	bot = startGifBot({ name: 'GifBot', prefix: 'G', rooms: [] }, { G_BOT_TOKEN: 'x', GIPHY_API_KEY: 'k', PURETALK_URL: 'http://x.test' }, { WebSocket: FakeWS });
	let id = 0;
	return {
		asked,
		async say(text, room_type = 'nsfw') {
			await new Promise((r) => setTimeout(r, 5));
			const from = sent.length;
			ws.emit('message', { data: JSON.stringify({ type: 'message', message: { message_id: ++id, direction: 'out', text, meta: { kind: 'relay', scope: 'group', room_id: 'r', room_type, sender: { name: `P${id}`, id }, text } } }) });
			await vi.waitFor(() => expect(sent.slice(from).some((f) => f.type === 'send')).toBe(true));
			return sent.slice(from).find((f) => f.type === 'send');
		},
	};
}

describe('GifBot !red', () => {
	it("searches all years, by RedGIFs' own tag, and falls back to the words", async () => {
		const g = start({ suggest: [{ type: 'tag', text: 'Dance' }, { type: 'tag', text: 'Lapdance' }], clips: { Lapdance: ['a', 'b', 'c', 'd', 'e'].map((n) => clip(n, ['Lapdance'])) } });
		expect((await g.say('!red lap dance')).media.url).toMatch(/redgifs\.com\/[a-e]\.mp4$/);
		expect(g.asked[0]).toMatchObject({ tags: 'Lapdance', order: 'trending', verified: 'y' });
		expect(g.asked.map((a) => a.tags)).toContain('Dance'); // a related tag
		const n = g.asked.length;
		await g.say('!red Lap Dance'); // remembered
		expect(g.asked).toHaveLength(n);
		bot.stop();

		const h = start({ clips: { Lingerie: [clip('z', ['Lingerie'])] } });
		expect((await h.say('!red purple lingerie')).media.url).toMatch(/\/z\.mp4$/);
	});

	it('mixes in related tags, not ones that only look alike or are blocked', async () => {
		const g = start({ suggest: ['Spanking', 'Teen Spanking', 'r/spanking', 'Slapping', 'Belt Spanking', 'Spanked'].map((text) => ({ type: 'tag', text })), clips: { Spanked: [clip('s', ['Spanked'])] } });
		expect((await g.say('!red spanking')).media.url).toMatch(/\/s\.mp4$/);
		expect(g.asked.map((a) => a.tags)).toEqual(['Spanking', 'Belt Spanking', 'Spanked']);
	});

	it('never posts or searches what is blocked, nor unverified clips', async () => {
		const bad = [clip('a', ['Teens']), clip('b', ['Ass'], { description: '18 year-old' }), clip('c', ['Ass'], { niches: ['forced'] }), clip('d', ['Ass'], { verified: false })];
		const g = start({ clips: { Ass: bad } });
		const none = await g.say('!red ass');
		expect(none.media).toBeUndefined();
		expect(none.text).toMatch(/nothing I can post/);
		const before = g.asked.length;
		expect((await g.say('!red school girl')).text).toMatch(/don't post that kind/);
		expect((await g.say('!red ass', 'sfw')).media).toBeUndefined();
		expect(g.asked).toHaveLength(before);
	});

	it('blocks whole words, not parts of others', () => {
		for (const t of ['teen', 'Teens', 'step-daughter teen', 'drunk girl', 'barely legal', 'non-con', '18yo']) expect(isBlocked(t), t).toBe(true);
		for (const t of ['lingerie', 'kidding', 'doggystyle', 'horny', 'redhead', 'canteens']) expect(isBlocked(t), t).toBe(false);
	});

	it('says so when RedGIFs wants a break', async () => {
		const g = start({ status: 429 });
		expect((await g.say('!red ass')).text).toMatch(/wants a break/);
	});
});
