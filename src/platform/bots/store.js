// src/platform/bots/store.js
//
// Bots from the store, set up in the admin panel. The programs run in a container next to
// the server (puretalk-bots in "store" mode). It asks here every few seconds
// (POST /api/bot-runner/sync), says which bots it has and how they are doing, and gets the
// ones it should run, with their tokens. So the server never runs their code, and the
// container only ever runs bots it brought along, whatever the server says.
//
// They share a secret: BOT_RUNNER_TOKEN, or with BOT_RUNNER_DIR (Node) a file the server
// writes into a folder both can read.

import { hashCode, newCode } from '../../config/signups.js';
import { getUser, saveUser } from '../../lib/db.js';

const KEY = 'bot_store'; // kv_store: { seen, max, bots: [what the container has], status: { id: { state, error } } }
const ONLINE_MS = 3 * 60_000;
const SEEN_WRITE_MS = 60_000;
const SECRET = /KEY|TOKEN|SECRET|PASS/i;

export class StoreError extends Error {}

const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

/** What the container says about itself, reduced to what the panel shows. */
function cleanBots(list) {
	const out = [];
	for (const b of Array.isArray(list) ? list.slice(0, 200) : []) {
		if (!/^[a-z0-9][a-z0-9-]{1,29}$/.test(b?.id || '')) continue;
		out.push({
			id: b.id,
			name: text(b.name, 40) || b.id,
			icon: text(b.icon, 8),
			category: text(b.category, 10),
			tagline: text(b.tagline, 90),
			description: text(b.description, 400),
			bot_name: text(b.bot_name, 32) || b.id,
			adult: b.adult === true,
			one_room: b.one_room === true,
			commands: (Array.isArray(b.commands) ? b.commands : []).slice(0, 30).map((c) => [text(c?.[0], 60), text(c?.[1], 60)]),
			settings: (Array.isArray(b.settings) ? b.settings : [])
				.slice(0, 20)
				.filter((s) => /^(--)?[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(s?.key || ''))
				.map((s) => ({ key: s.key, help: text(s.help, 300), example: text(s.example, 300), required: s.required === true })),
		});
	}
	return out;
}

async function readState(env) {
	const row = await env.DB.prepare('SELECT value FROM kv_store WHERE key = ?').bind(KEY).first();
	return row ? JSON.parse(row.value) : { seen: 0, max: 0, bots: [], status: {} };
}

async function botToken(env, botId) {
	const row = await env.DB.prepare("SELECT session_id FROM user_sessions WHERE user_id = ? AND session_id LIKE 'bot\\_%' ESCAPE '\\' AND expires_at > ? LIMIT 1").bind(botId, Date.now()).first();
	return row?.session_id || (await (await import('./index.js')).issueBotToken(env, botId));
}

/** POST /api/bot-runner/sync, from the container. */
export async function handleRunnerSync(request, env) {
	const secret = String(env.BOT_RUNNER_TOKEN || '');
	const given = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
	// Hashes are compared, so the time it takes says nothing about the secret.
	if (secret.length < 32 || (await hashCode(given)) !== (await hashCode(secret))) return Response.json({ error: 'unauthorized' }, { status: 401 });
	const raw = await request.text();
	if (raw.length > 300_000) return Response.json({ error: 'too_large' }, { status: 413 });
	let body;
	try {
		body = JSON.parse(raw) || {};
	} catch {
		return Response.json({ error: 'bad_json' }, { status: 400 });
	}
	const status = {};
	for (const [id, s] of Object.entries(body.status || {}).slice(0, 100)) {
		if (/^[a-f0-9]{16}$/.test(id)) status[id] = { state: text(s?.state, 20), error: text(s?.error, 200) };
	}
	const before = await readState(env);
	const next = { max: Math.min(Math.max(Math.trunc(Number(body.max)) || 1, 1), 50), bots: cleanBots(body.store), status };
	const { seen, ...was } = before;
	if (Date.now() - seen > SEEN_WRITE_MS || JSON.stringify(was) !== JSON.stringify(next)) {
		await env.DB.prepare('INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
			.bind(KEY, JSON.stringify({ ...next, seen: Date.now() }), Date.now())
			.run();
	}
	const { results } = await env.DB.prepare('SELECT * FROM store_bots ORDER BY created_at, id').all();
	const bots = [];
	for (const b of (results || []).filter((x) => x.enabled).slice(0, next.max)) {
		bots.push({ id: b.id, use: b.use_id, name: b.name, rooms: JSON.parse(b.rooms), settings: JSON.parse(b.settings), token: await botToken(env, b.bot_id) });
	}
	// known: the rest are gone for good, with their saved data.
	return Response.json({ bots, known: (results || []).map((b) => b.id) }, { headers: { 'Cache-Control': 'no-store' } });
}

// ---------------------------------------------------------------------------
// The admin panel (admin/service.js checks who asks)
// ---------------------------------------------------------------------------

async function roomChoices() {
	const { PERMANENT_LOBBIES } = await import('../../config/lobbies.js');
	const { JAIL_ROOMS } = await import('./rooms.js');
	const { t } = await import('../../config/locales.js');
	// The Teens Lounge takes only bots of its own age group's members (botCanAccess).
	return PERMANENT_LOBBIES.filter((l) => !JAIL_ROOMS.has(l.id) && l.id !== 'lobby_teens_sfw').map((l) => ({ id: l.id, name: l.custom ? l.name_key : t('en', l.name_key), nsfw: l.type === 'nsfw' }));
}

export async function storeView(env) {
	const state = await readState(env);
	const online = Date.now() - state.seen < ONLINE_MS;
	const { results } = await env.DB.prepare('SELECT s.*, b.last_seen, b.kind FROM store_bots s LEFT JOIN bots b ON b.user_id = s.bot_id ORDER BY s.created_at, s.id').all();
	const { isBotRunning } = await import('./index.js');
	return {
		runner: { set_up: String(env.BOT_RUNNER_TOKEN || '').length >= 32, online, max: state.max },
		store: state.bots,
		rooms: await roomChoices(),
		bots: (results || []).map((b) => {
			const settings = JSON.parse(b.settings);
			const s = online ? state.status[b.id] : null;
			return {
				id: b.id,
				use: b.use_id,
				bot_id: b.bot_id,
				name: b.name,
				rooms: JSON.parse(b.rooms),
				enabled: !!b.enabled,
				// Keys go in, never out again.
				settings: Object.fromEntries(Object.entries(settings).map(([k, v]) => [k, SECRET.test(k) ? '' : v])),
				saved: Object.keys(settings),
				running: online && !!b.enabled && s?.state === 'running' && isBotRunning(b),
				error: (b.enabled && s?.error) || null,
			};
		}),
	};
}

/** Checks a form against what the store says about the bot. */
async function check(env, state, use, { name, rooms, settings }, old = {}) {
	const bot = state.bots.find((b) => b.id === use);
	if (!bot) throw new StoreError('store_no_such_bot');
	const { botNameProblem, cleanBotName } = await import('./index.js');
	const cleanName = cleanBotName(name || bot.bot_name);
	const bad = botNameProblem(cleanName);
	if (bad) throw new StoreError(bad);

	const known = new Set((await roomChoices()).map((r) => r.id));
	const list = [...new Set(Array.isArray(rooms) ? rooms : [])];
	if (!list.length) throw new StoreError('store_pick_a_room');
	if (list.some((r) => !known.has(r))) throw new StoreError('store_no_such_room');
	if (bot.one_room && list.length > 1) throw new StoreError('store_one_room');

	const values = {};
	for (const s of bot.settings) {
		const given = settings?.[s.key];
		// A key left empty stays as it was: the form never shows it.
		const v = typeof given === 'string' && given.trim() ? given.trim() : given === undefined || SECRET.test(s.key) ? old[s.key] || '' : '';
		if (v.length > 1000 || /[\0\r\n]/.test(v) || (s.key.startsWith('--') && v.startsWith('-'))) throw new StoreError('store_bad_setting');
		if (v) values[s.key] = v;
		else if (s.required) throw new StoreError('store_setting_missing');
	}
	return { name: cleanName, rooms: list, settings: values };
}

const enabledCount = async (env) => (await env.DB.prepare('SELECT COUNT(*) n FROM store_bots WHERE enabled = 1').first()).n;

export async function addStoreBot(env, ownerId, form) {
	const state = await readState(env);
	const v = await check(env, state, form?.use, form || {});
	if ((await enabledCount(env)) >= state.max) throw new StoreError('store_full');
	const { createBot, botProfileFor } = await import('./index.js');
	const owner = await getUser(env, ownerId);
	const { userId } = await createBot(env, {
		name: v.name,
		ownerId,
		profile: { ...botProfileFor(owner), gender: 'a', bio: `🤖 ${state.bots.find((b) => b.id === form.use).tagline}`.slice(0, 200) },
	});
	const id = newCode().slice(0, 16);
	await env.DB.prepare('INSERT INTO store_bots (id, use_id, bot_id, name, rooms, settings, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)')
		.bind(id, form.use, userId, v.name, JSON.stringify(v.rooms), JSON.stringify(v.settings), Date.now())
		.run();
	return { id };
}

async function load(env, id) {
	const row = await env.DB.prepare('SELECT * FROM store_bots WHERE id = ?').bind(String(id)).first();
	if (!row) throw new StoreError('store_no_such_bot');
	return row;
}

/** Its form again, and/or { enabled }. */
export async function changeStoreBot(env, id, form) {
	const row = await load(env, id);
	const state = await readState(env);
	const { botRooms, botLeave } = await import('./rooms.js');
	let { name, rooms, settings } = { name: row.name, rooms: JSON.parse(row.rooms), settings: JSON.parse(row.settings) };
	if (form.rooms || form.name || form.settings) {
		({ name, rooms, settings } = await check(env, state, row.use_id, { name, rooms, ...form }, settings));
	}
	const enabled = typeof form.enabled === 'boolean' ? form.enabled : !!row.enabled;
	if (enabled && !row.enabled && (await enabledCount(env)) >= state.max) throw new StoreError('store_full');
	await env.DB.prepare('UPDATE store_bots SET name = ?, rooms = ?, settings = ?, enabled = ? WHERE id = ?').bind(name, JSON.stringify(rooms), JSON.stringify(settings), enabled ? 1 : 0, id).run();
	if (name !== row.name) {
		const user = await getUser(env, row.bot_id);
		user.profile.nickname = name;
		await saveUser(env, row.bot_id, user);
		await env.DB.prepare('UPDATE bots SET name = ? WHERE user_id = ?').bind(name, row.bot_id).run();
		(await import('./index.js')).forgetBots();
	}
	// Out of the rooms it was taken from (switched off: all of them), without waiting for its program.
	const { PERMANENT_LOBBIES } = await import('../../config/lobbies.js');
	const lobbies = new Set(PERMANENT_LOBBIES.map((l) => l.id));
	for (const r of await botRooms(env, row.bot_id)) if (!enabled || (lobbies.has(r) && !rooms.includes(r))) await botLeave(env, row.bot_id, r);
	return { id };
}

/** Its account goes too; deleteBot() removes the row. */
export async function removeStoreBot(env, actor, id) {
	const row = await load(env, id);
	const r = await (await import('./index.js')).deleteBot(env, { id: actor.id, isAdmin: true }, row.bot_id);
	if (!r.ok) await env.DB.prepare('DELETE FROM store_bots WHERE id = ?').bind(id).run();
	return { removed: true };
}
