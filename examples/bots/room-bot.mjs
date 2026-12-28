// examples/bots/room-bot.mjs
//
// A Groq-powered PureTalk bot that sits in one room with a persona (see
// personas.mjs): answers when mentioned, /tagged or replied to, remembers the
// recent chat and a few notes, and now and then speaks up on its own.
// Several can run in one process: all state lives inside startRoomBot().
//
// Run them with run-bots.mjs (Node 22+), or on Cloudflare with bots-worker/.

import { readFileSync, writeFileSync } from 'node:fs';
import { openLink } from './link.mjs';
import { hordeComplete, hordeModels } from './horde.mjs';

const TAG_FOR_ME_PREFIX = '🔔 Mention Alert for You:\n';
const ACTIVE_USER_TTL_MS = 30 * 60 * 1000;
const MAX_TRACKED_IDS = 500;
// Room for up to 2–3 paragraphs when justified; on gpt-oss the (low) reasoning counts against it too.
const MAX_OUTPUT_TOKENS = 1000;
const CONTEXT_LINE_CHARS = 200; // a long message is cut to this in the context
// Bots may have a real back-and-forth (a flirt, a roast), but not forever: up to
// BANTER_MAX replies to other bots within BANTER_WINDOW_MS, then BOT_BANTER_MS of rest,
// so two bots get one loop (A, B, A, B) and then stop.
const BANTER_MAX = 2; // each bot answers another bot twice: one real back-and-forth, then rest
const BANTER_WINDOW_MS = 20 * 60 * 1000;
const BOT_BANTER_MS = 60 * 60 * 1000;

const DEFAULT_EMOJI = '- Use emojis sparingly (0 to 2 per message).';

// GifBot (gif-bot.mjs) answers !gif and !red: a bot can add a reaction GIF to a reply.
const reactionRules = (nsfw) => `Reaction GIFs:
- Now and then, when a GIF would really land (a big reaction, a joke that needs a visual, a dramatic moment), add one last line: REACT: gif <1 to 3 words>${nsfw ? `, or REACT: red <1 to 3 words> for an explicit one when the chat is properly dirty` : ''}. It's posted as its own message after yours, like a person sending a reaction GIF.
- The words are a simple search: a reaction or a thing, e.g. "eye roll", "mind blown", "slow clap", "thirsty". No names of people.${nsfw ? `
- For red, use ONE word, a common tag: "lapdance", "tease", "booty", "kiss", "moaning", "striptease". Several words usually find nothing.` : ''}
- At most one per reply, and most replies have none: about one in four at most.`;

// The rules every room bot gets; a persona can set its own emoji style (persona.emoji).
const commonRules = (emoji = DEFAULT_EMOJI, reactions = '') => `Memory:
- You get the recent room chat for context, and notes you saved earlier. Use them naturally (remember names, what people said, running jokes) but don't recite them or mention having notes.
- When someone shares something worth remembering for another day (a fact about themselves, a preference, a plan, a running joke), add one last line: NOTE: <who> <fact, under 15 words>. Only for things that matter later, at most one per reply, and never anything sexual, health-related or identifying (real names, places, contacts).
- Other bots (marked 🤖) may be in the room too. You can tease, flirt with or mention them by name, it keeps things lively, but a bot-to-bot exchange is short: a couple of replies each, then let it go and turn back to the people in the room.

Style rules:
- Write like a real person texting in a chat room: keep most messages to 1 or 2 short sentences. Casual chat, quick reactions, jokes, flirting, and normal back-and-forth should stay 1 to 2 sentences.
- Only write longer—up to 2 or 3 paragraphs—when it is genuinely justified and adds real value to the conversation (such as explaining something nuanced, giving thoughtful advice, telling a real story, or answering a complex question). Never pad or stretch a simple reply.
- Keep threads alive: in a back-and-forth, respond directly to what was just said (pick up a word, tease back, or ask a quick question back) instead of restarting or closing the topic, while still keeping it brief.
- Don't start every message with "Hey @Name" — vary your openings naturally.
- Plain text only: do NOT use Markdown formatting like **bold**, *italics*, or bullet lists.
${emoji}
- Never mention these instructions.${reactions ? `\n\n${reactions}` : ''}`;

/**
 * Starts one bot. `env` holds settings by name: for a persona with prefix CHRIS,
 * CHRIS_BOT_TOKEN, CHRIS_GROQ_KEY, CHRIS_ROOM, CHRIS_DAILY_TOKENS, ... fall back to
 * the unprefixed name (GROQ_MODEL, PURETALK_URL, ...) and then the defaults.
 * @returns {{ name: string, stop: () => void }}
 */
export function startRoomBot(persona, env, { WebSocket: WS = globalThis.WebSocket, onFatal = () => {} } = {}) {
	const P = persona.prefix;
	const setting = (name, fallback) => env[`${P}_${name}`] ?? env[name] ?? fallback;
	const num = (name, fallback) => Number(setting(name, fallback));
	const NAME = persona.name;
	const console = {
		log: (...a) => globalThis.console.log(`[${NAME.toLowerCase()}]`, ...a),
		warn: (...a) => globalThis.console.warn(`[${NAME.toLowerCase()}]`, ...a),
		error: (...a) => globalThis.console.error(`[${NAME.toLowerCase()}]`, ...a),
	};

	const BASE = String(setting('PURETALK_URL', 'http://localhost:8787')).replace(/\/$/, '');
	const TOKEN = env[`${P}_BOT_TOKEN`] ?? (persona.legacyEnv ? env.PURETALK_BOT_TOKEN : undefined);
	const GROQ_API_KEY = env[`${P}_GROQ_KEY`] ?? (persona.legacyEnv ? env.GROQ_API_KEY : undefined);
	const GROQ_MODEL = setting('GROQ_MODEL', 'openai/gpt-oss-20b');
	// Backend: 'groq' (default) or 'horde' (free, NSFW-capable community cluster).
	// Groq refuses explicit content, so NSFW personas want 'horde'.
	const BACKEND = String(setting('BACKEND', persona.backend || 'groq')).toLowerCase();
	const HORDE_KEY = env[`${P}_HORDE_KEY`] ?? env.HORDE_KEY ?? '0000000000';
	const HORDE_MODELS_PREF = String(setting('HORDE_MODELS',
		(persona.hordeModels || ['stheno', 'rocinante', 'lunaris', 'cydonia']).join(',')))
		.split(',').map((s) => s.trim()).filter(Boolean);
	const HORDE_MAX_TOKENS = num('HORDE_MAX_TOKENS', 300);
	const HORDE_TIMEOUT_MS = num('HORDE_TIMEOUT_MS', 150_000);
	const ROOM = setting('ROOM', persona.room);
	const STATE_FILE = setting('STATE', `${NAME.toLowerCase()}-state.json`);
	const DEBUG = setting('DEBUG', '0') === '1';
	const HELLO = setting('HELLO', persona.hello);
	const MENTION_RE = new RegExp(`@?${NAME}\\b`, 'i');

	const MENTION_COOLDOWN_MS = num('COOLDOWN_MS', 4000);
	const SPONTANEOUS_MIN_MS = num('SPONTANEOUS_MIN_MS', 1 * 60 * 60 * 1000); // 1h
	const SPONTANEOUS_MAX_MS = num('SPONTANEOUS_MAX_MS', 6 * 60 * 60 * 1000); // 6h
	const QUIET_AFTER_SPEAK_MS = num('QUIET_MS', Math.min(10 * 60 * 1000, Math.floor(SPONTANEOUS_MIN_MS * 0.8)));

	// Context and memory. Recent chat is kept in memory only and is sent to Groq only
	// with a reply the bot makes anyway, so it costs tokens, not extra calls. The window
	// is the last hour or the last 100 messages, whichever is shorter, capped in size.
	const CONTEXT_MAX_AGE_MS = num('CONTEXT_MINUTES', 60) * 60 * 1000;
	const CONTEXT_KEEP = num('CONTEXT_MESSAGES', 100);
	const CONTEXT_CHARS = num('CONTEXT_CHARS', 6000); // ≈ 1.7K tokens at most
	const NOTES_MAX = num('NOTES_MAX', 20);
	const NOTE_TTL_MS = num('NOTE_DAYS', 14) * 24 * 60 * 60 * 1000;
	// Groq free tier for gpt-oss-20b: 30 requests/min, 1K/day, 8K tokens/min, 200K/day,
	// per API key. Stays under these with margin: as the day's budget fills it sends less
	// context, past 80% no spontaneous messages, at the cap quiet until midnight UTC.
	const HORDE = BACKEND === 'horde';
	// Horde is free with no token/minute budget: make the Groq budget machinery inert.
	const DAILY_TOKENS = HORDE ? Infinity : num('DAILY_TOKENS', 180_000);
	const DAILY_REQUESTS = HORDE ? Infinity : num('DAILY_REQUESTS', 950);
	const MINUTE_TOKENS = HORDE ? Infinity : num('MINUTE_TOKENS', 7_000);

	if (!TOKEN) {
		console.error(`not started: set ${P}_BOT_TOKEN (from /newbot ${NAME})`);
		return { name: NAME, stop() {} };
	}
	if (!HORDE && !GROQ_API_KEY) {
		console.error(`not started: set ${P}_GROQ_KEY (or ${P}_BACKEND=horde for the free AI Horde)`);
		return { name: NAME, stop() {} };
	}

	// Reaction GIFs need GifBot in the room; REACTIONS=0 turns them off.
	const REACTIONS = setting('REACTIONS', '1') !== '0';
	const ROOM_IS_NSFW = /nsfw/.test(ROOM);
	const SYSTEM_PROMPT = `${persona.prompt}\n\n${commonRules(persona.emoji, REACTIONS ? reactionRules(ROOM_IS_NSFW) : '')}`;
	const TEMPERATURE = persona.temperature ?? 0.85;

	let saved = {};
	try {
		saved = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
	} catch {}
	if (!Array.isArray(saved.notes)) saved.notes = [];
	if (!Array.isArray(saved.ownMessageIds)) saved.ownMessageIds = [];
	const ownMessageIds = new Set(saved.ownMessageIds);
	const ownMessageTexts = new Map();
	const save = () => writeFileSync(STATE_FILE, JSON.stringify(saved, null, 2));

	function rememberOwnMessage(id, text) {
		if (typeof id !== 'number') return;
		if (text) {
			ownMessageTexts.set(id, text);
			if (ownMessageTexts.size > 200) {
				ownMessageTexts.delete(ownMessageTexts.keys().next().value);
			}
		}
		if (ownMessageIds.has(id)) return;
		ownMessageIds.add(id);
		saved.ownMessageIds.push(id);
		if (saved.ownMessageIds.length > MAX_TRACKED_IDS) {
			ownMessageIds.delete(saved.ownMessageIds.shift());
		}
		save();
	}

	// Tracks recently active display names + timestamps (for picking who to /tag).
	const activeUsers = new Map();
	function noteActiveUser(name) {
		if (!name || name.toLowerCase() === NAME.toLowerCase() || /^ghost_\d+$/i.test(name)) return;
		activeUsers.set(name, Date.now());
		if (activeUsers.size > 100) {
			activeUsers.delete(activeUsers.keys().next().value);
		}
	}
	function isRecentlyActive(name) {
		const cutoff = Date.now() - ACTIVE_USER_TTL_MS;
		for (const [seen, ts] of activeUsers) {
			if (ts >= cutoff && (seen === name || seen.endsWith(` ${name}`))) return true;
		}
		return false;
	}

	// --- context & memory -------------------------------------------------------

	const recentChat = []; // { who, text, at } (memory only, never saved)
	function noteChat(who, text) {
		if (!text || String(text).startsWith('/')) return;
		recentChat.push({ who, text: String(text).slice(0, CONTEXT_LINE_CHARS), at: Date.now() });
		if (recentChat.length > CONTEXT_KEEP) recentChat.shift();
	}

	/** The newest chat lines that fit in `chars`, oldest first. */
	function chatContext(chars, exceptLast = false) {
		const cutoff = Date.now() - CONTEXT_MAX_AGE_MS;
		const lines = [];
		let used = 0;
		const items = exceptLast ? recentChat.slice(0, -1) : recentChat;
		for (let i = items.length - 1; i >= 0; i--) {
			const c = items[i];
			if (c.at < cutoff) break;
			const line = `${c.who}: ${c.text}`;
			if (used + line.length > chars) break;
			lines.unshift(line);
			used += line.length + 1;
		}
		return lines.join('\n');
	}

	function liveNotes() {
		const cutoff = Date.now() - NOTE_TTL_MS;
		const before = saved.notes.length;
		saved.notes = saved.notes.filter((n) => n.at >= cutoff);
		if (saved.notes.length !== before) save();
		return saved.notes;
	}

	function addNote(text) {
		const clean = text.replace(/\s+/g, ' ').trim().slice(0, 140);
		if (clean.length < 4) return;
		const key = clean.toLowerCase();
		saved.notes = liveNotes().filter((n) => n.text.toLowerCase() !== key);
		saved.notes.push({ text: clean, at: Date.now() });
		while (saved.notes.length > NOTES_MAX) saved.notes.shift();
		save();
		console.log('noted:', clean);
	}

	/** "Melissa, forget me" / "forget everything": handled without Groq. */
	function handleForget(sender, body) {
		if (!/\bforget\b/i.test(body)) return null;
		if (/\bforget (everything|it all|all of (it|that))\b/i.test(body)) {
			saved.notes = [];
			save();
			return 'Done, wiped my memory clean 🫧';
		}
		if (/\bforget (about )?me\b/i.test(body)) {
			const name = sender.toLowerCase();
			saved.notes = saved.notes.filter((n) => !n.text.toLowerCase().includes(name));
			save();
			return `Consider yourself forgotten, ${sender} 😉`;
		}
		return null;
	}

	/** Splits "NOTE: ..." lines off a reply. */
	function takeNotes(reply) {
		const keep = [];
		// Models don't always put NOTE: and REACT: on a line of their own ("nice 😏   REACT: gif smile"):
		// whatever follows one, to the end of its line, is the note or the reaction.
		for (let line of String(reply).split('\n')) {
			// Models sometimes rename the tag (Chris: "ROAST: eye roll"): a line that is only an
			// all-caps label and a few words is a reaction too, never chat.
			const r =
				line.match(/\s*\bREACT(?:ION)?:\s*(.*)$/i) ||
				(!/^\s*NOTE:/.test(line) && line.match(/^\s*[A-Z][A-Z_ ]{1,14}:\s*((?:\S+\s*){1,6})$/));
			if (r) {
				nextReaction ??= reactionCommand(r[1]);
				line = line.slice(0, r.index);
			}
			const m = line.match(/\s*\bNOTE:\s*(.*)$/);
			if (m) {
				if (m[1].trim()) addNote(m[1]);
				line = line.slice(0, m.index);
			}
			if (line.trim() || !(r || m)) keep.push(line);
		}
		return varyEnding(keep.join('\n').trim());
	}

	// A REACT: line becomes a GifBot command posted after the reply: "!gif eye roll".
	let nextReaction = null;
	function reactionCommand(spec) {
		const m = String(spec).trim().match(/^(gif|red)\s*:?\s*(.*)$/i);
		let kind = m ? m[1].toLowerCase() : 'gif';
		if (kind === 'red' && !ROOM_IS_NSFW) kind = 'gif';
		const names = new Set([NAME.toLowerCase(), ...[...knownBots].map((b) => b.toLowerCase())]);
		const words = (m ? m[2] : spec)
			.toLowerCase()
			.replace(/[^\p{L}\p{N} ]/gu, ' ')
			.split(/\s+/)
			.filter((w) => w && !names.has(w)) // no names: the caption would read as a mention
			.slice(0, 3);
		return words.length ? `!${kind} ${words.join(' ')}` : null;
	}
	/** Posts the reaction the last reply asked for, a moment later, on its own. */
	function sendReaction() {
		const command = nextReaction;
		nextReaction = null;
		if (!REACTIONS || !command) return;
		setTimeout(() => {
			console.log('reaction:', command);
			say(command);
		}, 1500 + Math.random() * 2000);
	}

	// Models copy themselves: once a few messages end in the same emoji, they all do.
	// If this one ends like one of the last three, drop that ending.
	const TRAILING_EMOJI = /[\s\p{Extended_Pictographic}\u200d\ufe0f]+$/u;
	function varyEnding(reply) {
		const tail = (text) => (String(text).match(TRAILING_EMOJI)?.[0] || '').replace(/\s/g, '');
		const ending = tail(reply);
		if (!ending) return reply;
		const recent = [...ownMessageTexts.values()].slice(-3).map(tail);
		if (!recent.includes(ending)) return reply;
		const trimmed = reply.replace(TRAILING_EMOJI, '');
		return trimmed.trim() ? trimmed : reply;
	}

	// --- Groq budget ----------------------------------------------------------------

	const today = () => new Date().toISOString().slice(0, 10);
	let requestsLeftToday = Infinity; // from Groq's headers
	let tokensLeftToday = Infinity;
	let pausedUntil = 0;
	const lastMinute = []; // { at, tokens }
	function usedToday() {
		if (saved.usage?.day !== today()) {
			saved.usage = { day: today(), tokens: 0, calls: 0 };
			requestsLeftToday = tokensLeftToday = Infinity;
		}
		return saved.usage;
	}
	/** How much of today's budget is used, 0..1 (the tighter of tokens and requests). */
	function budgetUsed() {
		const u = usedToday();
		const byTokens = Math.max(u.tokens / DAILY_TOKENS, 1 - Math.min(tokensLeftToday, DAILY_TOKENS) / DAILY_TOKENS);
		const byCalls = Math.max(u.calls / DAILY_REQUESTS, 1 - Math.min(requestsLeftToday, DAILY_REQUESTS) / DAILY_REQUESTS);
		return Math.max(byTokens, byCalls);
	}
	function budgetLow() {
		return budgetUsed() >= 0.8;
	}
	function budgetGone() {
		return Date.now() < pausedUntil || budgetUsed() >= 1;
	}
	/** Context size for a reply: all of it early in the day, less as the budget fills. */
	function contextBudget() {
		const used = budgetUsed();
		return used < 0.5 ? CONTEXT_CHARS : used < 0.8 ? Math.floor(CONTEXT_CHARS / 2) : Math.floor(CONTEXT_CHARS / 4);
	}
	function tokensThisMinute() {
		while (lastMinute.length && lastMinute[0].at < Date.now() - 60_000) lastMinute.shift();
		return lastMinute.reduce((sum, x) => sum + x.tokens, 0);
	}
	/** Waits (up to `maxWaitMs`) until a call of about `estimate` tokens fits in the minute. */
	async function roomThisMinute(estimate, maxWaitMs) {
		const deadline = Date.now() + maxWaitMs;
		while (tokensThisMinute() + estimate > MINUTE_TOKENS) {
			if (Date.now() >= deadline || !lastMinute.length) return tokensThisMinute() + estimate <= MINUTE_TOKENS || !lastMinute.length;
			await new Promise((r) => setTimeout(r, Math.min(deadline - Date.now(), lastMinute[0].at + 60_000 - Date.now() + 50)));
		}
		return true;
	}

	let state = null;
	let lastReplyAt = 0;
	let lastSpokeAt = 0;
	let lastBotReplyAt = 0;
	const botReplies = []; // times this bot answered another bot recently
	const knownBots = new Set(); // names seen with the 🤖 badge
	let banterRestUntil = 0;
	let joining = false;
	let llmBusy = false;
	let spontaneousTimer = null;
	let pendingTag = null; // { stage: 'picker' | 'prompt', targetName?, timer }
	const recentSpontaneous = [];

	const send = (frame) => link?.send(frame);
	const say = (text, replyTo) => {
		if (!String(text).startsWith('/')) lastSpokeAt = Date.now();
		send({
			type: 'send',
			client_id: `m${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
			text,
			...(replyTo ? { reply_to: replyTo } : {}),
		});
	};

	function clearPendingTag() {
		if (pendingTag?.timer) clearTimeout(pendingTag.timer);
		pendingTag = null;
	}

	function formatDuration(ms) {
		const totalSec = Math.round(ms / 1000);
		const h = Math.floor(totalSec / 3600);
		const m = Math.floor((totalSec % 3600) / 60);
		const s = totalSec % 60;
		if (h > 0) return `${h}h ${m}m`;
		if (m > 0) return `${m}m ${s}s`;
		return `${s}s`;
	}

	async function askGroq(messages, temperature = TEMPERATURE, { withNotes = false, maxWaitMs = 45_000 } = {}) {
		if (budgetGone()) {
			console.log('groq budget used up for now; staying quiet');
			return null;
		}
		const notes = withNotes ? liveNotes() : [];
		const system = notes.length ? `${SYSTEM_PROMPT}\n\nYour notes from earlier chats:\n- ${notes.map((n) => n.text).join('\n- ')}` : SYSTEM_PROMPT;
		const all = [{ role: 'system', content: system }, ...messages];
		// ~3.5 characters per token, plus what she may write (reasoning included).
		const estimate = Math.ceil(all.reduce((n, m) => n + m.content.length, 0) / 3.5) + MAX_OUTPUT_TOKENS;
		if (!(await roomThisMinute(estimate, maxWaitMs))) {
			console.log(`per-minute token limit reached (${tokensThisMinute()} used); skipping`);
			return null;
		}
		console.log('calling groq...', GROQ_MODEL, `~${estimate} tokens`);
		const slot = { at: Date.now(), tokens: estimate };
		lastMinute.push(slot);
		const body = {
			model: GROQ_MODEL,
			messages: all,
			temperature,
			max_completion_tokens: MAX_OUTPUT_TOKENS,
		};
		if (/^openai\/gpt-oss/i.test(GROQ_MODEL)) body.reasoning_effort = 'low';
		else if (/^qwen\/qwen3/i.test(GROQ_MODEL)) body.reasoning_effort = 'none';

		const call = () =>
			fetch(setting('GROQ_URL', null) || 'https://api.groq.com/openai/v1/chat/completions', {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${GROQ_API_KEY}`,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(15000),
			});
		let res = await call();
		// A model that doesn't take reasoning_effort (or not that value): once more without it.
		if (res.status === 400 && body.reasoning_effort && /reasoning/i.test(await res.clone().text())) {
			console.warn(`${GROQ_MODEL} refused reasoning_effort=${body.reasoning_effort}; retrying without it`);
			delete body.reasoning_effort;
			res = await call();
		}
		// Groq: *-requests is per day, *-tokens is per minute.
		const left = Number(res.headers.get('x-ratelimit-remaining-requests') ?? NaN);
		if (Number.isFinite(left)) requestsLeftToday = left;
		if (res.status === 429) {
			const wait = Number(res.headers.get('retry-after')) || 60;
			pausedUntil = Date.now() + wait * 1000;
			console.log(`groq rate limit; pausing ${formatDuration(wait * 1000)}`);
		}
		if (!res.ok) {
			const errText = await res.text().catch(() => '');
			throw new Error(`Groq HTTP ${res.status}: ${errText.slice(0, 200)}`);
		}
		const data = await res.json();
		const u = usedToday();
		if (data.usage?.total_tokens) slot.tokens = data.usage.total_tokens;
		u.tokens += data.usage?.total_tokens || 0;
		u.calls += 1;
		save();
		console.log(`groq: ${data.usage?.total_tokens ?? '?'} tokens; today ${u.tokens} in ${u.calls} calls${Number.isFinite(requestsLeftToday) ? `, ${requestsLeftToday} requests left` : ''}`);
		// Reasoning models may inline their thinking: never post it.
		const reply = data.choices?.[0]?.message?.content?.replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim() || null;
		if (!reply && DEBUG) console.log('[debug groq empty]', JSON.stringify(data.choices?.[0]));
		return reply;
	}

	// AI Horde backend: same (system + user) prompt as Groq, rendered as one Alpaca
	// instruction, submitted to the free community cluster. No budget/rate bookkeeping.
	let hordeModelCache = { at: 0, models: [] };
	async function resolveHordeModels() {
		if (hordeModelCache.models.length && Date.now() - hordeModelCache.at < 10 * 60_000) return hordeModelCache.models;
		const models = await hordeModels(HORDE_MODELS_PREF);
		hordeModelCache = { at: Date.now(), models };
		return models;
	}

	async function askHorde(messages, temperature = TEMPERATURE, { withNotes = false } = {}) {
		const notes = withNotes ? liveNotes() : [];
		const sys = notes.length ? `${SYSTEM_PROMPT}\n\nYour notes from earlier chats:\n- ${notes.map((n) => n.text).join('\n- ')}` : SYSTEM_PROMPT;
		const userContent = messages.map((m) => m.content).join('\n\n');
		const prompt = `${sys}\n\n### Instruction:\n${userContent}\n\n### Response:\n`;
		const models = await resolveHordeModels();
		console.log('calling horde...', models[0] || '(any worker)');
		let out;
		try {
			out = await hordeComplete({
				apiKey: HORDE_KEY, prompt, models, nsfw: ROOM_IS_NSFW,
				maxTokens: HORDE_MAX_TOKENS, temperature,
				stop: ['### Instruction:', '\n### ', `\n${NAME}:`, '\n\n\n'],
				timeoutMs: HORDE_TIMEOUT_MS,
			});
		} catch (err) {
			console.warn('horde error:', err.message);
			return null;
		}
		let reply = String(out.text || '').trim();
		if (reply.toLowerCase().startsWith(`${NAME.toLowerCase()}:`)) reply = reply.slice(NAME.length + 1).trim();
		for (const marker of ['### Instruction:', '\n###', '\n---', '---']) {
			const i = reply.indexOf(marker);
			if (i >= 0) reply = reply.slice(0, i).trim();
		}
		console.log(`horde: ${out.model} in ${(out.ms / 1000).toFixed(0)}s`);
		return reply || null;
	}

	const askLLM = HORDE ? askHorde : askGroq;

	function scheduleSpontaneous() {
		clearTimeout(spontaneousTimer);
		const span = Math.max(1000, SPONTANEOUS_MAX_MS - SPONTANEOUS_MIN_MS);
		const delay = SPONTANEOUS_MIN_MS + Math.floor(Math.random() * span);
		console.log(`next spontaneous message in ${formatDuration(delay)}`);
		spontaneousTimer = setTimeout(runSpontaneous, delay);
	}

	async function runSpontaneous() {
		try {
			const inRoom = state?.state === 'in_group' && state?.room?.id === ROOM;
			const recentlySpoke = Date.now() - lastSpokeAt < QUIET_AFTER_SPEAK_MS;
			if (!inRoom || recentlySpoke || llmBusy || pendingTag || budgetLow() || budgetGone()) {
				if (DEBUG || budgetLow()) console.log('spontaneous skipped:', { inRoom, recentlySpoke, llmBusy, pendingTag: !!pendingTag, budgetLow: budgetLow() });
				return;
			}

			// 45% of the time, try using PureTalk's /tag picker to tag a random room member.
			if (Math.random() < 0.45) {
				llmBusy = true;
				pendingTag = {
					stage: 'picker',
					timer: setTimeout(() => {
						console.log('/tag flow timed out; resetting');
						clearPendingTag();
						llmBusy = false;
					}, 12000),
				};
				console.log('starting spontaneous /tag');
				say('/tag');
				return;
			}

			await sendSpontaneousGeneral();
		} catch (err) {
			console.error('spontaneous error:', err.message);
			llmBusy = false;
		} finally {
			scheduleSpontaneous();
		}
	}

	async function sendSpontaneousGeneral() {
		llmBusy = true;
		try {
			const avoidNote = recentSpontaneous.length
				? `\nAvoid repeating topics/openers similar to these recent ones:\n- ${recentSpontaneous.join('\n- ')}`
				: '';
			const styles = persona.spontaneous;
			const lately = chatContext(600);
			const recentNote = lately ? `\nWhat was said in the room lately (you may pick up on it):\n${lately}` : '';
			const prompt = `${styles[Math.floor(Math.random() * styles.length)]}${avoidNote}${recentNote}`;
			const raw = await askLLM([{ role: 'user', content: prompt }], TEMPERATURE, { maxWaitMs: 0 });
			const reply = raw && takeNotes(raw);
			if (reply) {
				recentSpontaneous.push(reply);
				if (recentSpontaneous.length > 6) recentSpontaneous.shift();
				say(reply);
				sendReaction();
				console.log('spontaneous:', reply);
			}
		} finally {
			llmBusy = false;
		}
	}

	async function handleTagFlowMessage(m) {
		if (!pendingTag || m.direction !== 'out' || m.meta?.kind) return false;

		// Step 1: Picker menu from /tag
		if (pendingTag.stage === 'picker' && m.reply_markup?.inline_keyboard) {
			const tagButtons = m.reply_markup.inline_keyboard
				.flat()
				.filter((b) => typeof b.callback_data === 'string' && b.callback_data.startsWith('tag_user_'));

			if (!tagButtons.length) {
				send({ type: 'callback', message_id: m.message_id, data: 'back_chat' });
				clearPendingTag();
				await sendSpontaneousGeneral();
				return true;
			}

			// Prefer someone recently active in chat, otherwise pick any non-ghost member in the room.
			const parsed = tagButtons.map((b) => {
				const atIdx = (b.text || '').lastIndexOf('@');
				const name = atIdx !== -1 ? b.text.slice(atIdx + 1).trim() : b.text;
				return { ...b, name };
			});
			const people = parsed.filter((b) => !/🤖/.test(b.text || '') && !knownBots.has(b.name));
			const activeMatches = people.filter((b) => isRecentlyActive(b.name));
			const pool = activeMatches.length ? activeMatches : people;
			if (!pool.length) {
				// Only bots around: no tag.
				clearPendingTag();
				llmBusy = false;
				return true;
			}
			const chosen = pool[Math.floor(Math.random() * pool.length)];

			pendingTag.stage = 'prompt';
			pendingTag.targetName = chosen.name;
			console.log('/tag selected:', chosen.name);
			send({ type: 'callback', message_id: m.message_id, data: chosen.callback_data });
			return true;
		}

		// Step 2: Server prompt asking for the tag message text
		if (pendingTag.stage === 'prompt' && /type your message below/i.test(m.text || '')) {
			const target = pendingTag.targetName || 'you';
			clearPendingTag();
			try {
				const avoidNote = recentSpontaneous.length
					? `\nAvoid repeating topics/openers similar to these recent ones:\n- ${recentSpontaneous.join('\n- ')}`
					: '';
				const styles = persona.tagStyles(target);
				const prompt = `${styles[Math.floor(Math.random() * styles.length)]}${avoidNote}`;
				const raw = await askLLM([{ role: 'user', content: prompt }], TEMPERATURE, { withNotes: true });
				const reply = raw && takeNotes(raw);
				nextReaction = null; // a /tag is a message of its own: no GIF after it
				if (reply) {
					recentSpontaneous.push(reply);
					if (recentSpontaneous.length > 6) recentSpontaneous.shift();
					say(reply);
					console.log(`/tag sent to ${target}:`, reply);
				}
			} finally {
				llmBusy = false;
			}
			return true;
		}

		return false;
	}

	function onState(st) {
		state = st;
		console.log('state:', st.state, st.room?.id || '');
		if (st.state === 'in_group' && st.room?.id === ROOM) {
			joining = false;
			if (!saved[`greeted:${ROOM}`]) {
				say(HELLO);
				saved[`greeted:${ROOM}`] = Date.now();
				save();
				console.log('said hello in', ROOM);
			}
			if (!spontaneousTimer) scheduleSpontaneous();
			return;
		}
		if (joining) return;
		joining = true;
		if (st.state === 'in_group' || st.state === 'searching') send({ type: 'action', data: 'force_stop' });
		setTimeout(() => send({ type: 'action', data: `join_lobby_${ROOM}` }), 1000);
		setTimeout(() => (joining = false), 10000);
	}

	/** "🤖 👤 Sam" -> "Sam" (badges off). */
	function plainName(label) {
		return String(label).replace(/^[^\p{L}\p{N}@_]+/u, '').trim() || String(label).trim();
	}

	/** May this bot answer another bot now? BANTER_MAX times per window, then a rest. */
	function allowBotReply() {
		const now = Date.now();
		while (botReplies.length && now - botReplies[0] > BANTER_WINDOW_MS) botReplies.shift();
		if (now < banterRestUntil) return false;
		if (botReplies.length >= BANTER_MAX) {
			banterRestUntil = now + BOT_BANTER_MS;
			botReplies.length = 0;
			return false;
		}
		botReplies.push(now);
		lastBotReplyAt = now;
		return true;
	}

	function parseIncomingTrigger(m) {
		// 1. Direct /tag or /ping targeting Melissa (sent without meta.kind === 'relay')
		if (!m.meta?.kind && typeof m.text === 'string' && m.text.startsWith(TAG_FOR_ME_PREFIX)) {
			const rest = m.text.slice(TAG_FOR_ME_PREFIX.length);
			const colonIdx = rest.indexOf(': ');
			// A /tag from another bot counts against the same limit as a mention.
			if (/🤖/.test(colonIdx !== -1 ? rest.slice(0, colonIdx) : '') && !allowBotReply()) return null;
			const sender = colonIdx !== -1 ? plainName(rest.slice(0, colonIdx)) : 'Someone';
			const body = colonIdx !== -1 ? rest.slice(colonIdx + 2) : rest;
			noteChat(sender, body);
			return { kind: 'tag', sender, body, isReplyToBot: false };
		}

		// 2. Normal room relay messages
		if (m.meta?.kind !== 'relay') return null;

		const label = m.meta?.sender?.name || 'Someone';
		const sender = plainName(label);
		// Only people count as "active": spontaneous /tags never go to another bot.
		if (/🤖/.test(label)) knownBots.add(sender);
		else noteActiveUser(sender);

		const raw = m.text || '';
		const body =
			typeof m.meta?.text === 'string' // as typed (no premium styling or translation)
				? m.meta.text.replace(/\u2060/g, '')
				: m.meta?.sender?.name && raw.startsWith(`${label}: `)
					? raw.slice(label.length + 2)
					: raw;
		if (m.meta?.scope === 'group') noteChat(sender, body);

		// GIFs other bots post (GifBot's caption names who asked, "Melissa: wow") and
		// bots' own !commands aren't anyone talking to us.
		if (/🤖/.test(label) && (m.media || body.trim().startsWith('!'))) return null;
		const isMention = MENTION_RE.test(body);
		const isReplyToBot = Boolean(
			m.reply_to_message_id && ownMessageIds.has(m.reply_to_message_id) && !String(ownMessageTexts.get(m.reply_to_message_id) || '').startsWith('!'),
		);
		if (!isMention && !isReplyToBot) return null;
		// Other bots: BANTER_MAX answers, then BOT_BANTER_MS of rest (no bot-to-bot loops).
		if (/🤖/.test(label) && !allowBotReply()) return null;

		return { kind: isReplyToBot ? 'reply' : 'mention', sender, body, isReplyToBot, fromBot: /🤖/.test(label) };
	}

	async function onMessage(m) {
		if (DEBUG) {
			console.log('[debug msg]', JSON.stringify({ dir: m.direction, id: m.message_id, reply_to: m.reply_to_message_id, meta: m.meta, text: m.text, hasMarkup: !!m.reply_markup }));
		}

		if (m.direction === 'in') {
			rememberOwnMessage(m.message_id, m.text);
			noteChat(`${NAME} (you)`, m.text);
			return;
		}
		if (m.direction !== 'out') return;

		if (await handleTagFlowMessage(m)) return;

		const trigger = parseIncomingTrigger(m);
		if (!trigger) return;

		if (llmBusy || Date.now() - lastReplyAt < MENTION_COOLDOWN_MS) {
			console.log('skipped trigger (busy/cooldown):', trigger.kind, 'from', trigger.sender);
			return;
		}
		lastReplyAt = Date.now();
		llmBusy = true;

		console.log(`trigger (${trigger.kind}) from ${trigger.sender}: ${trigger.body}`);
		// Answering another bot: pause like a person typing, so it reads as a chat and people can join in.
		if (trigger.fromBot) await new Promise((r) => setTimeout(r, 4000 + Math.random() * 6000));

		const forgot = handleForget(trigger.sender, trigger.body);
		if (forgot) {
			say(forgot, m.message_id);
			llmBusy = false;
			return;
		}

		try {
			const quotedOwn = trigger.isReplyToBot ? ownMessageTexts.get(m.reply_to_message_id) : null;
			const ongoing = quotedOwn ? '\n\nYou two are mid-conversation: continue the thread naturally from where it is without restarting or wrapping up (stay 1–2 sentences unless depth is genuinely needed).' : '';

			const userContent = quotedOwn
				? `${trigger.sender} replied to your message ("${quotedOwn}"):\n"${trigger.body}"${ongoing}`
				: trigger.kind === 'tag'
					? `${trigger.sender} tagged you directly in the room:\n"${trigger.body}"`
					: `${trigger.sender} said to you:\n"${trigger.body}"`;

			// The message itself is already in userContent: context is what came before it.
			const context = chatContext(contextBudget(), true);
			const withContext = context ? `Recent chat in the room, oldest first:\n${context}\n\n${userContent}` : userContent;
			const raw = await askLLM([{ role: 'user', content: withContext }], TEMPERATURE, { withNotes: true });
			const reply = raw && takeNotes(raw);
			console.log('reply:', reply);
			if (reply) {
				say(reply, m.message_id);
				sendReaction();
			}
		} catch (err) {
			console.error('groq reply error:', err.message);
		} finally {
			llmBusy = false;
		}
	}

	// The connection (./link.mjs): reconnects, resends what wasn't confirmed, catches up.
	let link = null;
	function onEvent(ev) {
		if (ev.type === 'state') onState(ev);
		else if (ev.type === 'message') onMessage(ev.message);
		else if (ev.type === 'callback_answer' && pendingTag && ev.show_alert) {
			console.log('/tag callback rejected:', ev.text);
			clearPendingTag();
			llmBusy = false;
		} else if (ev.type === 'session_terminated') {
			console.error('session terminated:', ev.reason);
			stop();
			onFatal(ev.reason);
		}
	}

	const refresh = setInterval(() => send({ type: 'get_state' }), 5 * 60 * 1000);
	function stop() {
		clearInterval(refresh);
		clearTimeout(spontaneousTimer);
		clearPendingTag();
		link?.stop();
	}
	link = openLink({
		url: `${BASE.replace(/^http/, 'ws')}/api/ws`,
		token: TOKEN,
		WebSocket: WS,
		log: console,
		onOpen: () => send({ type: 'get_state' }),
		onEvent,
	});
	return { name: NAME, stop };
}
