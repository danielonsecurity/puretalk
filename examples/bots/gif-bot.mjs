// examples/bots/gif-bot.mjs
//
// GifBot: posts a GIF on trigger words ("lol", "congrats", ...) and on
// `!gif <words>` (GIPHY: G-rated in SFW rooms, up to R in 18+ rooms). In 18+
// rooms only, `!red <words>` and the NSFW trigger words post explicit RedGIFs
//
// Settings (env): <PREFIX>_BOT_TOKEN (a PureTalk bot, /newbot GifBot),
// EGRESS_URL + EGRESS_KEY (optional; EGRESS_CLIENT, default cf-worker): RedGIFs refuses
// Cloudflare Workers (429), so its API calls go through a signed egress relay on another
// host (X-Egress-Target / -Client / -Timestamp / -Signature: HMAC-SHA256 over
// "timestamp\nMETHOD\ntarget\nsha256hex(body)").
// GIPHY_API_KEY (free at developers.giphy.com), <PREFIX>_ROOMS (comma-separated;
// a bot can be in several rooms at once and picks SFW or 18+ content per room), PURETALK_URL.

import { openLink } from './link.mjs';

const TRIGGERS = {
	// Laughter & Reactions
	lol: 'laughing',
	lmao: 'laughing hard',
	lmfao: 'rolling on the floor laughing',
	rofl: 'rofl laughing',
	haha: 'haha laughing',
	hehe: 'giggling',
	hilarious: 'cracking up laughing',
	wtf: 'confused wtf',
	wth: 'what the hell confused',
	omg: 'omg shocked',
	omfg: 'mind blown shocked',
	'mind blown': 'mind blown',
	shook: 'shook shocked',
	speechless: 'speechless',
	'plot twist': 'plot twist shocked',
	sus: 'suspicious side eye',
	facepalm: 'facepalm',
	smh: 'shaking my head disappointed',
	bruh: 'bruh',
	cringe: 'cringe',
	awkward: 'awkward',
	yikes: 'yikes',
	oof: 'oof ouch',
	ouch: 'ouch hurt',
	sigh: 'sigh disappointed',
	ugh: 'ugh frustrated',
	nope: 'nope',
	rip: 'rip',
	fail: 'epic fail',
	'mic drop': 'mic drop',
	'slow clap': 'slow clap',
	applause: 'applause clapping',
	bravo: 'bravo applause',
	savage: 'savage burn',
	dramatic: 'dramatic gasp',
	popcorn: 'eating popcorn watching',
	'spill the tea': 'sipping tea',

	// Celebrations & Praise
	congrats: 'congratulations',
	congratulations: 'congratulations',
	'happy birthday': 'happy birthday',
	hbd: 'happy birthday',
	yay: 'celebrate',
	woohoo: 'woohoo excited',
	hooray: 'hooray',
	cheers: 'cheers',
	party: 'party',
	'lets go': 'lets go excited',
	"let's go": 'lets go excited',
	'nailed it': 'nailed it',
	gg: 'good game gg',
	clutch: 'clutch celebration',
	epic: 'epic',
	legendary: 'legendary',
	awesome: 'awesome',
	victory: 'victory dance',
	winning: 'winning',
	genius: 'genius',
	'big brain': 'big brain',
	stonks: 'stonks',

	// Greetings, Farewells & Days
	'good morning': 'good morning',
	'good night': 'good night',
	goodbye: 'goodbye wave',
	welcome: 'welcome',
	'happy friday': 'happy friday',
	tgif: 'tgif weekend',
	monday: 'monday mood',
	weekend: 'weekend vibes',
	vacation: 'vacation',

	// Affection & Support
	hug: 'warm hug',
	hugs: 'group hug',
	aww: 'aww cute',
	wholesome: 'wholesome',
	'thank you': 'thank you',
	thanks: 'thank you',
	'high five': 'high five',
	'fist bump': 'fist bump',
	respect: 'respect salute',
	salute: 'salute',
	'good luck': 'good luck',
	'fingers crossed': 'fingers crossed',
	'proud of you': 'proud of you',
	'love you': 'love you',

	// Moods & Vibes
	sleepy: 'sleepy',
	tired: 'exhausted tired',
	exhausted: 'exhausted',
	bored: 'bored',
	hungry: 'hungry',
	hangry: 'hangry',
	hyped: 'hyped excited',
	excited: 'excited',
	nervous: 'nervous sweating',
	panicking: 'panic',
	chill: 'chill relaxing',
	vibing: 'vibing',
	dancing: 'dancing',
	dance: 'happy dance',
	blushing: 'blushing',
	jealous: 'jealous',
	angry: 'angry',
	rage: 'rage',
	yeet: 'yeet',
	bonk: 'bonk',
	sneaky: 'sneaky',
	spooky: 'spooky',
	magic: 'magic',
	'deal with it': 'deal with it sunglasses',
	'big mood': 'mood',

	// Food & Drink
	coffee: 'coffee',
	espresso: 'espresso coffee',
	beer: 'beer cheers',
	wine: 'wine glass',
	pizza: 'pizza',
	tacos: 'tacos',
	burger: 'burger',
	sushi: 'sushi',
	cake: 'cake',
	chocolate: 'chocolate',
	'ice cream': 'ice cream',
	cookies: 'cookies',
	bacon: 'bacon',

	// Animals
	cat: 'funny cat',
	kitty: 'cute kitten',
	kitten: 'cute kitten',
	dog: 'funny dog',
	puppy: 'cute puppy',
	doggo: 'happy doggo',
	panda: 'funny panda',
	penguin: 'cute penguin',
	frog: 'funny frog',
	duck: 'funny duck',
	capybara: 'capybara',
	raccoon: 'raccoon',
	owl: 'owl',
};

// Extra triggers only in 18+ rooms, answered from RedGIFs.
const NSFW_TRIGGERS = {
	horny: 'horny',
	thirsty: 'tease',
	sexy: 'sexy',
	spank: 'spanking',
	spanking: 'spanking',
	naughty: 'naughty',
	booty: 'ass',
	'hot damn': 'hot',
	kinky: 'kinky',
	nsfw: 'nsfw',
	boobs: 'boobs',
	tits: 'tits',
	ass: 'ass',
	pawg: 'pawg',
	thighs: 'thighs',
	lingerie: 'lingerie',
	bikini: 'bikini',
	undress: 'undressing',
	striptease: 'striptease',
	strip: 'striptease',
	twerk: 'twerk',
	jiggle: 'jiggle',
	'lap dance': 'lap dance',
	seductive: 'seductive',
	tease: 'tease',
	flirty: 'flirt',
	moan: 'moaning',
	moaning: 'moaning',
	orgasm: 'orgasm',
	climax: 'orgasm',
	bdsm: 'bdsm',
	bondage: 'bondage',
	submissive: 'submissive',
	dominant: 'dominant',
	leash: 'leash',
	collar: 'collar',
	latex: 'latex',
	fishnets: 'fishnets',
	stockings: 'stockings',
	milf: 'milf',
	hentai: 'hentai',
	'so wet': 'wet',
	lewd: 'lewd',
	'dirty talk': 'dirty talk',
	'make out': 'making out',
	'french kiss': 'kissing',
	bite: 'biting',
	lick: 'licking',
	cum: 'cum',
	blowjob: 'blowjob',
	oral: 'oral',
	squirt: 'squirt',
};


const plainWords = (s) => ` ${String(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
const REDGIFS_URL = /^https:\/\/media\.redgifs\.com\/[A-Za-z0-9-]+\.mp4$/;

const ROOM_COOLDOWN_MS = 60_000; // between trigger GIFs in the room (commands ignore it)
const WORD_COOLDOWN_MS = 10 * 60_000; // the same trigger word fires at most this often
const COMMAND_COOLDOWN_MS = 3_000; // per person, after the previous GIF/reply has finished

// Dynamic trigger likelihood (starts at 50% and adapts per room & word)
const INITIAL_TRIGGER_CHANCE = 0.5;
const MIN_TRIGGER_CHANCE = 0.05;
const MAX_TRIGGER_CHANCE = 0.95;
const TRIGGER_TOO_OFTEN_MS = 20 * 60_000; // seen again within 20m -> gradually reduce
const TRIGGER_PENALTY_COOLDOWN_MS = 60_000; // cap reductions to at most once per minute
const TRIGGER_PENALTY_STEP = 0.04;
const TRIGGER_FIRE_STEP = 0.02;
const TRIGGER_QUIET_GRACE_MS = 30 * 60_000; // quiet for >30m -> gradually increase
const TRIGGER_RECOVERY_INTERVAL_MS = 30 * 60_000;
const TRIGGER_RECOVERY_STEP = 0.05;

// Strict query rate limit: max 5 queries per minute, tracked separately for GIPHY and RedGIFs.
const QUERY_LIMIT = 5;
const QUERY_WINDOW_MS = 60_000;

// RedGIFs: one search returns up to 80 clips, so results are kept and reused for an
// hour per tag (each !red then usually costs no request at all), and after a 429 the
// bot stays away for as long as RedGIFs asks (Retry-After), at least a minute.
const RED_CACHE_MS = 60 * 60_000;
const RED_CACHE_TAGS = 50;
const RED_MIN_BACKOFF_MS = 60_000;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const pick = (list) => list[Math.floor(Math.random() * list.length)];
const titleCase = (s) => s.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
const formatWait = (ms) => (ms >= 60_000 ? `~${Math.ceil(ms / 60_000)} min` : `~${Math.max(1, Math.ceil(ms / 1000))}s`);

const compileTriggers = (entries) =>
	entries
		.sort(([a], [b]) => b.length - a.length)
		.map(([word, query, nsfw]) => ({
			word,
			query,
			nsfw,
			re: new RegExp(`\\b${escapeRe(word)}\\b`),
		}));

const SFW_TRIGGER_LIST = compileTriggers(Object.entries(TRIGGERS).map(([w, q]) => [w, q, false]));
const COMBINED_TRIGGER_LIST = compileTriggers([
	...Object.entries(TRIGGERS).map(([w, q]) => [w, q, false]),
	...Object.entries(NSFW_TRIGGERS).map(([w, q]) => [w, q, true]),
]);

/** "🤖 👤 Sam" -> "Sam" (badges off). */
const plainName = (label) => String(label).replace(/^[^\p{L}\p{N}@_]+/u, '').trim() || String(label).trim();

export function startGifBot(config, env, { WebSocket: WS = globalThis.WebSocket, onFatal = () => {} } = {}) {
	const P = config.prefix;
	const NAME = config.name;
	const TOKEN = env[`${P}_BOT_TOKEN`];
	const GIPHY_KEY = env[`${P}_GIPHY_API_KEY`] ?? env.GIPHY_API_KEY;
	const ROOMS = String(env[`${P}_ROOMS`] ?? env[`${P}_ROOM`] ?? config.rooms.join(','))
		.split(',')
		.map((r) => r.trim())
		.filter(Boolean);
	const BASE = String(env[`${P}_PURETALK_URL`] ?? env.PURETALK_URL ?? 'http://localhost:8787').replace(/\/$/, '');
	const PREFIX = '!';
	const REDGIFS_API = 'https://api.redgifs.com';
	const EGRESS = env.EGRESS_URL && env.EGRESS_KEY ? { url: env.EGRESS_URL, key: env.EGRESS_KEY, client: env.EGRESS_CLIENT || 'cf-worker' } : null;
	const console = {
		log: (...a) => globalThis.console.log(`[${NAME.toLowerCase()}]`, ...a),
		error: (...a) => globalThis.console.error(`[${NAME.toLowerCase()}]`, ...a),
	};
	if (!TOKEN || !GIPHY_KEY) {
		console.error(`not started: set ${P}_BOT_TOKEN and GIPHY_API_KEY`);
		return { name: NAME, stop() {} };
	}

	let state = null;
	let joining = false;
	const startedAt = Date.now();
	const lastGif = new Map(); // room -> time
	const lastWord = new Map(); // `${room}|${word}` -> time
	const triggerStats = new Map(); // `${room}|${word}` -> { chance, seenCount, lastSeen, lastPenaltyAt, updatedAt }
	const pendingCommands = new Set(); // user keys currently awaiting a reply/GIF
	const lastCommand = new Map(); // user key -> time previous command finished
	const queryTimestamps = { giphy: [], redgifs: [] };
	let redToken = { value: null, at: 0 };

	// `where`: the room a message came from ({ room, nsfw }); answers go back there.
	const triggers = (where) => (where.nsfw ? { ...TRIGGERS, ...NSFW_TRIGGERS } : TRIGGERS);
	const send = (frame) => link?.send(frame);
	const clientId = () => `g${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
	const say = (where, text, replyTo) => send({ type: 'send', client_id: clientId(), text, room: where.room, ...(replyTo ? { reply_to: replyTo } : {}) });
	const sendGif = (where, url, caption = '') => send({ type: 'send', client_id: clientId(), text: caption, room: where.room, media: { kind: 'animation', url } });

	function pruneQuota(sourceName, now = Date.now()) {
		const list = queryTimestamps[sourceName];
		while (list.length && now - list[0] >= QUERY_WINDOW_MS) list.shift();
		return list;
	}

	function hasQueryQuota(sourceName, now = Date.now()) {
		return pruneQuota(sourceName, now).length < QUERY_LIMIT;
	}

	function consumeQueryQuota(sourceName, now = Date.now()) {
		const list = pruneQuota(sourceName, now);
		if (list.length >= QUERY_LIMIT) {
			return { ok: false, retryAfterMs: QUERY_WINDOW_MS - (now - list[0]) };
		}
		list.push(now);
		return { ok: true, retryAfterMs: 0 };
	}

	function getTriggerStat(key, now) {
		let stat = triggerStats.get(key);
		if (!stat) {
			stat = {
				chance: INITIAL_TRIGGER_CHANCE,
				seenCount: 0,
				lastSeen: startedAt,
				lastPenaltyAt: 0,
				updatedAt: startedAt,
			};
			triggerStats.set(key, stat);
			// 1-on-1s have an id per match: forget the oldest.
			for (const map of [triggerStats, lastWord, lastGif]) while (map.size > 5000) map.delete(map.keys().next().value);
		}
		const quietSince = Math.max(stat.lastSeen + TRIGGER_QUIET_GRACE_MS, stat.updatedAt);
		if (now > quietSince) {
			const boost = ((now - quietSince) / TRIGGER_RECOVERY_INTERVAL_MS) * TRIGGER_RECOVERY_STEP;
			stat.chance = clamp(stat.chance + boost, MIN_TRIGGER_CHANCE, MAX_TRIGGER_CHANCE);
			stat.updatedAt = now;
		}
		return stat;
	}

	function recordTriggerSighting(stat, now) {
		if (stat.seenCount > 0 && now - stat.lastSeen < TRIGGER_TOO_OFTEN_MS && now - stat.lastPenaltyAt >= TRIGGER_PENALTY_COOLDOWN_MS) {
			stat.chance = clamp(stat.chance - TRIGGER_PENALTY_STEP, MIN_TRIGGER_CHANCE, MAX_TRIGGER_CHANCE);
			stat.lastPenaltyAt = now;
		}
		stat.seenCount += 1;
		stat.lastSeen = now;
		stat.updatedAt = now;
	}

	function recordTriggerFired(stat) {
		stat.chance = clamp(stat.chance - TRIGGER_FIRE_STEP, MIN_TRIGGER_CHANCE, MAX_TRIGGER_CHANCE);
	}

	// GET through the egress relay: the request leaves from its host, not from here.
	const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
	async function egressFetch(url, headers) {
		const enc = new TextEncoder();
		const ts = String(Math.floor(Date.now() / 1000));
		const key = await crypto.subtle.importKey('raw', enc.encode(EGRESS.key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
		const canonical = [ts, 'GET', url, hex(await crypto.subtle.digest('SHA-256', new Uint8Array()))].join('\n');
		const signature = hex(await crypto.subtle.sign('HMAC', key, enc.encode(canonical)));
		return fetch(EGRESS.url, {
			headers: { ...headers, 'X-Egress-Target': url, 'X-Egress-Client': EGRESS.client, 'X-Egress-Timestamp': ts, 'X-Egress-Signature': signature },
			redirect: 'manual',
		});
	}

	async function getJson(url, headers = {}, { viaEgress = false } = {}) {
		headers = { 'User-Agent': 'PureTalk-GifBot/1.0', ...headers };
		const res = viaEgress && EGRESS ? await egressFetch(url, headers) : await fetch(url, { headers });
		if (!res.ok) {
			const u = new URL(url);
			const err = new Error(`HTTP ${res.status} from ${u.host}${u.pathname}`);
			err.status = res.status;
			err.retryAfterMs = Number(res.headers.get('retry-after')) * 1000 || 0;
			throw err;
		}
		return res.json();
	}

	async function giphy(query, where) {
		const params = new URLSearchParams({ api_key: GIPHY_KEY, q: query, limit: '25', rating: where.nsfw ? 'r' : 'g', lang: 'en' });
		const { data } = await getJson(`https://api.giphy.com/v1/gifs/search?${params}`);
		return data?.length ? `https://media.giphy.com/media/${pick(data).id}/giphy.gif` : null;
	}

	async function redgifsToken(fresh) {
		if (fresh || !redToken.value || Date.now() - redToken.at > 12 * 3600_000) {
			redToken = { value: (await getJson(`${REDGIFS_API}/v2/auth/temporary`, {}, { viaEgress: true })).token, at: Date.now() };
		}
		return redToken.value;
	}

	const redCache = new Map(); // tag -> { at, urls, pages }
	const redAnswers = new Map(); // what people typed -> { at, urls }
	let redPausedUntil = 0;

	// Trending: from all years. (top7 and top28 only hold clips made in the last days.)
	const redgifsSearch = (tag, page) => redRequest(`/v2/gifs/search?${new URLSearchParams({ tags: tag, count: '80', order: 'trending', page: String(page) })}`);

	async function redRequest(path) {
		const url = REDGIFS_API + path;
		try {
			return await getJson(url, { Authorization: `Bearer ${await redgifsToken()}` }, { viaEgress: true });
		} catch (e) {
			if (e.status !== 401) throw e;
			return getJson(url, { Authorization: `Bearer ${await redgifsToken(true)}` }, { viaEgress: true });
		}
	}

	// RedGIFs searches by tag. Its own spelling first ("lap dance" is "Lapdance" there, "bdsm"
	// is "BDSM"), mixed with related tags ("Belt Spanking" and "Spanked" for "spanking"). When
	// that isn't much: the words as typed, joined, and one by one, longest first.
	const RED_RELATED = 2;
	const RED_TRIES = 5; // tags per search, at most
	const RED_ENOUGH = 30; // clips; fewer: look at the next tag too
	/** Forms of one word: "spanking" and "spanked", "dance" and "dancing". */
	const alike = (a, b) => a === b || (Math.min(a.length, b.length) >= 4 && a.slice(0, Math.max(4, a.length - 3)) === b.slice(0, Math.max(4, a.length - 3)));
	const squash = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
	async function redTags(query) {
		const words = query.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, ' ').split(/\s+/).filter(Boolean);
		if (!words.length) return { main: [], more: [] };
		const known = await redRequest(`/v2/search/suggest?${new URLSearchParams({ query: words.join(' ') })}`).catch((e) => {
			if (e.status === 429) throw e;
			return []; // it only helps: search without it
		});
		const names = (Array.isArray(known) ? known : []).filter((k) => k.type === 'tag' && k.text).map((k) => k.text);
		const spelled = (text) => names.find((n) => squash(n) === squash(text)) || titleCase(text);
		const first = spelled(words.join(' '));
		const related = names.filter((n) => n !== first && !n.includes('/') &&  n.toLowerCase().split(/[^\p{L}\p{N}]+/u).some((x) => words.some((w) => w.length > 2 && alike(w, x))));
		const main = [first, ...related.slice(0, RED_RELATED)];
		const more = words.length < 2 ? [] : [titleCase(words.join(' ')), titleCase(words.join('')), ...[...words].filter((w) => w.length > 2).sort((x, y) => y.length - x.length).map(spelled)];
		return { main, more: [...new Set(more)].filter((t) => !main.includes(t)).slice(0, RED_TRIES - main.length) };
	}

	async function redgifs(query, where) {
		if (!where.nsfw) return null;
		const key = query.toLowerCase().trim();
		const kept = redAnswers.get(key);
		if (kept && Date.now() - kept.at < RED_CACHE_MS) return pick(kept.urls);
		const urls = new Set();
		const { main, more } = await whenRedgifsAllows(() => redTags(query));
		for (const tag of [...main, ...more]) {
			if (!main.includes(tag) && urls.size >= RED_ENOUGH) break;
			try {
				for (const url of await redgifsTag(tag)) urls.add(url);
			} catch (e) {
				if (!urls.size) throw e; // else: what we have is fine
				break;
			}
		}
		if (!urls.size) return null;
		redAnswers.set(key, { at: Date.now(), urls: [...urls] });
		if (redAnswers.size > RED_CACHE_TAGS) redAnswers.delete(redAnswers.keys().next().value);
		return pick([...urls]);
	}

	/** Runs a RedGIFs request unless it asked us to stay away; remembers when it does. */
	async function whenRedgifsAllows(request) {
		if (Date.now() < redPausedUntil) {
			const err = new Error('RedGIFs rate limit');
			err.status = 429;
			err.retryAfterMs = redPausedUntil - Date.now();
			throw err;
		}
		try {
			return await request();
		} catch (e) {
			if (e.status === 429) {
				redPausedUntil = Date.now() + Math.max(e.retryAfterMs || 0, RED_MIN_BACKOFF_MS);
				console.error(`${e.message}: pausing RedGIFs for ${Math.round((redPausedUntil - Date.now()) / 1000)}s`);
			}
			throw e;
		}
	}

	/** The clips of one tag we may post. */
	async function redgifsTag(tag) {
		let hit = redCache.get(tag);
		if (!hit || Date.now() - hit.at > RED_CACHE_MS) {
			// Another page each time, among the popular ones.
			const page = 1 + Math.floor(Math.random() * Math.min(hit?.pages || 1, 5));
			const data = await whenRedgifsAllows(() => redgifsSearch(tag, page));
			const urls = (data.gifs || [])
				.map((g) => g.urls?.sd || '')
				.filter((u) => REDGIFS_URL.test(u)); // only these links get through PureTalk
			hit = { at: Date.now(), urls, pages: data.pages || 1 };
			redCache.set(tag, hit);
			if (redCache.size > RED_CACHE_TAGS) redCache.delete(redCache.keys().next().value);
		}
		return hit.urls;
	}

	async function post(where, query, caption = '', source = giphy) {
		const sourceName = source === redgifs ? 'redgifs' : 'giphy';
		if (sourceName === 'redgifs' && Date.now() < redPausedUntil) {
			return { limited: true, retryAfterMs: redPausedUntil - Date.now() };
		}
		const quota = consumeQueryQuota(sourceName);
		if (!quota.ok) {
			return { limited: true, retryAfterMs: quota.retryAfterMs };
		}

		for (let attempt = 0; ; attempt++) {
			try {
				const url = await source(query, where);
				if (url) sendGif(where, url, caption);
				return !!url;
			} catch (e) {
				if (e.status || attempt === 2) {
					console.error(`${source.name} failed:`, e.message);
					if (e.status === 429) return { limited: true, retryAfterMs: e.retryAfterMs || RED_MIN_BACKOFF_MS };
					return false;
				}
				await new Promise((r) => setTimeout(r, 2000)); // network hiccup: try again
			}
		}
	}

	async function onCommand(where, word, args, userKey, sender, messageId) {
		args = args.slice(0, 80);
		if (pendingCommands.has(userKey)) return;
		if (Date.now() - (lastCommand.get(userKey) || 0) < COMMAND_COOLDOWN_MS) return;
		pendingCommands.add(userKey);
		try {
			if (word === 'gif') {
				if (!args) {
					const words = Object.keys(triggers(where)).sort();
					const sample = words.slice(0, 20).join(', ');
					const more = words.length > 20 ? `, ... (${words.length} total)` : '';
					const extra = where.nsfw ? ` In here, ${PREFIX}red <words> gets the explicit kind 🔞` : '';
					return say(where, `Try ${PREFIX}gif dancing penguin. I also react to words like: ${sample}${more}.${extra}`, messageId);
				}
				const res = await post(where, args, where.private ? args : `${sender}: ${args}`);
				if (res?.limited) say(where, `GIPHY wants a break from me, try again in ${formatWait(res.retryAfterMs)} ⏳`, messageId);
				else if (!res) say(where, `No GIF found for "${args}" 🤷`, messageId);
			} else if (word === 'red' || word === 'nsfw') {
				if (!where.nsfw) return say(where, where.private ? '🔞 That one is off in this chat: it needs NSFW on for both of you.' : '🔞 That one only works in 18+ rooms.', messageId);
				if (!args) return say(where, `Try ${PREFIX}red spanking`, messageId);
				const res = await post(where, args, where.private ? `🔞 ${args}` : `🔞 ${sender}: ${args}`, redgifs);
				if (res?.limited) say(where, `RedGIFs wants a break from me, try again in ${formatWait(res.retryAfterMs)} ⏳`, messageId);
				else if (!res) say(where, `RedGIFs has nothing I can post for "${args}" 🤷`, messageId);
			}
		} finally {
			pendingCommands.delete(userKey);
			lastCommand.set(userKey, Date.now());
			if (lastCommand.size > 500) lastCommand.delete(lastCommand.keys().next().value);
		}
	}

	async function onChat(where, text) {
		const now = Date.now();
		const lower = text.toLowerCase();
		const list = where.nsfw ? COMBINED_TRIGGER_LIST : SFW_TRIGGER_LIST;
		const matchedSpans = [];
		const eligible = [];

		for (const t of list) {
			const m = t.re.exec(lower);
			if (!m) continue;
			const start = m.index;
			const end = start + m[0].length;
			if (matchedSpans.some(([s, e]) => start < e && end > s)) continue;
			matchedSpans.push([start, end]);

			const key = `${where.room}|${t.word}`;
			const stat = getTriggerStat(key, now);
			recordTriggerSighting(stat, now);

			if (now - (lastWord.get(key) || 0) <= WORD_COOLDOWN_MS) continue;
			const sourceName = t.nsfw ? 'redgifs' : 'giphy';
			if (!hasQueryQuota(sourceName, now)) continue;
			if (t.nsfw && now < redPausedUntil) continue;
			eligible.push({ ...t, key, stat });
		}

		if (!eligible.length || now - (lastGif.get(where.room) || 0) < ROOM_COOLDOWN_MS) return;

		const chosen = pick(eligible);
		if (Math.random() > chosen.stat.chance) return;

		lastGif.set(where.room, now);
		lastWord.set(chosen.key, now);
		recordTriggerFired(chosen.stat);
		await post(where, chosen.query, '', chosen.nsfw ? redgifs : giphy);
	}

	async function onMessage(m) {
		// People's messages in the room only: not ours, not menus, not other bots.
		if (m.direction !== 'out' || m.meta?.kind !== 'relay' || m.meta?.scope !== 'group') return;
		const isPrivate = !!m.meta.private; // two people's 1-on-1: we get our commands and trigger words only
		const label = m.meta?.sender?.name || '';
		const fromBot = /🤖/.test(label);
		const sender = plainName(label || 'Someone');
		const where = { room: m.meta.room_id, nsfw: m.meta.room_type === 'nsfw', private: isPrivate };
		if (!where.room) return;
		const userKey = m.meta?.sender?.id ? String(m.meta.sender.id) : `${where.room}|${sender}`;
		const text = (typeof m.meta?.text === 'string' ? m.meta.text : m.text || '').replace(/⁠/g, '').trim();
		try {
			if (text.startsWith(PREFIX)) {
				const [word, ...rest] = text.slice(PREFIX.length).split(' ');
				// Other bots may use the commands (room bots send reaction GIFs), never the trigger words.
				if (['gif', 'red', 'nsfw'].includes(word.toLowerCase())) {
					return await onCommand(where, word.toLowerCase(), rest.join(' ').trim(), userKey, sender, m.message_id);
				}
			}
			if (!fromBot) await onChat(where, text);
		} catch (e) {
			console.error('error handling', JSON.stringify(text.slice(0, 40)), e.message);
		}
	}

	// In every room of ROOMS at once (bots can be in several; the server lists them in state.rooms).
	function onState(st) {
		state = st;
		const have = new Set((st.rooms || []).map((r) => r.id));
		const missing = ROOMS.filter((r) => !have.has(r));
		if (!missing.length || joining) return;
		joining = true;
		console.log('joining', missing.join(', '));
		missing.forEach((r, i) => setTimeout(() => send({ type: 'action', data: `bot_join_${r}` }), 300 * i));
		setTimeout(() => (joining = false), 10000);
	}

	// The connection (./link.mjs): reconnects, resends what wasn't confirmed, catches up.
	let link = null;
	function onEvent(ev) {
		if (ev.type === 'state') onState(ev);
		else if (ev.type === 'message') onMessage(ev.message);
		else if (ev.type === 'session_terminated') {
			console.error('session terminated:', ev.reason);
			stop();
			onFatal(ev.reason);
		}
	}
	const refresh = setInterval(() => send({ type: 'get_state' }), 5 * 60 * 1000);
	function stop() {
		clearInterval(refresh);
		link?.stop();
	}
	link = openLink({
		url: `${BASE.replace(/^http/, 'ws')}/api/ws?token=${encodeURIComponent(TOKEN)}`,
		WebSocket: WS,
		log: console,
		onOpen: () => {
			// 1-on-1s, where an admin allows this bot (/botprivate): only these reach us.
			send({ type: 'private_triggers', commands: ['gif', 'red', 'nsfw'], words: Object.keys(TRIGGERS), nsfw_words: Object.keys(NSFW_TRIGGERS) });
			send({ type: 'get_state' });
		},
		onEvent,
	});
	return { name: NAME, stop };
}

/** The GIF bots the runner starts, each when its token is set. One bot covers both rooms. */
export const GIF_BOTS = {
	gifbot: { name: 'GifBot', prefix: 'GIFBOT', rooms: ['global_nsfw_den', 'global_sfw_lounge'] },
};
