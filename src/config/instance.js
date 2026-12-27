// src/config/instance.js
//
// Per-instance settings chosen by the admin in the setup wizard (/admin#setup):
// whether the instance allows 18+ (NSFW) content, which of the built-in rooms it
// offers, its own custom rooms, and optionally a Telegram bot connected from the
// web. Stored as one JSON row in kv_store ('instance_settings').
//
// Instances that existed before this (production) get a row from migration 0027
// with everything on, so nothing changes for them. A fresh instance has no row:
// it behaves the same (all rooms) until its first admin finishes the setup.
//
// The settings are applied to process state (the PERMANENT_LOBBIES list, the
// NSFW switch, Telegram settings on env) at each entry point, cached for a few
// seconds, so a change made on one Cloudflare isolate reaches the others quickly.

import { BUILTIN_LOBBIES, PERMANENT_LOBBIES } from './lobbies.js';
import { setBrandName, t } from './locales.js';

const KEY = 'instance_settings';
const TTL_MS = 15_000;

// Rooms every instance keeps (moderation needs them).
const ALWAYS = new Set(['sfw_jail', 'nsfw_jail']);

// How the built-in rooms are grouped in the setup wizard.
const GROUP_OF = {
	global_sfw_lounge: 'general',
	lobby_casino_sfw: 'general',
	lobby_tech_sfw: 'interests',
	lobby_game_sfw: 'interests',
	lobby_anime_sfw: 'interests',
	lobby_meme_sfw: 'interests',
	lobby_deep_sfw: 'interests',
	lobby_music_sfw: 'interests',
	lobby_movie_sfw: 'interests',
	lobby_romance_sfw: 'interests',
	lobby_ladies_sfw: 'people',
	lobby_teens_sfw: 'people',
	lobby_asia_sfw: 'regions',
	lobby_europe_sfw: 'regions',
	lobby_namerica_sfw: 'regions',
};
const GATE_HINT = {
	lobby_tech_sfw: 'for people interested in coding',
	lobby_game_sfw: 'for gamers',
	lobby_anime_sfw: 'for anime fans',
	lobby_meme_sfw: 'for meme lovers',
	lobby_deep_sfw: 'psychology and philosophy',
	lobby_music_sfw: 'for music fans',
	lobby_movie_sfw: 'for movie fans',
	lobby_romance_sfw: 'dating and breakups',
	lobby_ladies_sfw: 'women only',
	lobby_teens_sfw: 'ages 13 to 17 only',
	lobby_casino_sfw: 'games and betting with coins',
	lobby_casino_nsfw: 'games and betting with coins, 18+',
};
const groupOf = (l) => (l.type === 'nsfw' ? 'nsfw' : GROUP_OF[l.id] || (l.id.endsWith('_sfw') && l.canAccess ? 'countries' : 'general'));

export const DEFAULTS = Object.freeze({ setupDone: false, nsfw: true, rooms: null, custom: [], telegram: null });

let current = { ...DEFAULTS };
let loadedAt = 0;
let loading = null;

/** True when this instance allows 18+ content (rooms, profiles, matching). */
export function nsfwAllowed() {
	return current.nsfw !== false;
}

/** The settings as last applied (no secrets). */
export function instanceSettings() {
	return current;
}

async function read(env) {
	const row = await env.DB.prepare('SELECT value FROM kv_store WHERE key = ?').bind(KEY).first().catch(() => null);
	if (!row) return { ...DEFAULTS, exists: false };
	try {
		return { ...DEFAULTS, ...JSON.parse(row.value), exists: true };
	} catch {
		return { ...DEFAULTS, exists: true };
	}
}

/** Loads (at most every TTL_MS) and applies the settings. Call at every entry point. */
export async function ensureInstanceSettings(env, { force = false } = {}) {
	if (!env?.DB) return current;
	if (!force && Date.now() - loadedAt < TTL_MS) {
		applyTelegram(env, current);
		return current;
	}
	if (!loading) {
		loading = read(env)
			.then((s) => {
				apply(env, s);
				loadedAt = Date.now();
				return s;
			})
			.finally(() => (loading = null));
	}
	await loading;
	return current;
}

function apply(env, s) {
	current = s;
	setBrandName(s.brand?.name);
	const enabled = Array.isArray(s.rooms) ? new Set(s.rooms) : null;
	const rooms = BUILTIN_LOBBIES.filter((l) => {
		if (l.type === 'nsfw' && s.nsfw === false) return false;
		return ALWAYS.has(l.id) || !enabled || enabled.has(l.id);
	});
	for (const c of s.custom || []) {
		if (c.type === 'nsfw' && s.nsfw === false) continue;
		rooms.push({ id: c.id, name_key: c.name, type: c.type === 'nsfw' ? 'nsfw' : 'sfw', custom: true });
	}
	PERMANENT_LOBBIES.splice(0, PERMANENT_LOBBIES.length, ...rooms);
	applyTelegram(env, s);
}

// A bot connected in the setup wizard. A bot configured in the environment
// (BOT_TOKEN in .env / secrets) always wins and can't be changed from the web.
function applyTelegram(env, s) {
	if (env._envBotToken === undefined) env._envBotToken = env.BOT_TOKEN || '';
	if (env._envBotToken) return;
	const tg = s.telegram;
	if (tg?.token) {
		env.BOT_TOKEN = tg.token;
		env.BOT_USERNAME = tg.username;
		env.WEBHOOK_SECRET = tg.secret;
		env.TELEGRAM_MODE = 'webhook';
		env._webBotToken = tg.token;
	} else if (env._webBotToken && env.BOT_TOKEN === env._webBotToken) {
		// Only ever remove a bot this code put there (disconnected in the wizard).
		delete env._webBotToken;
		delete env.BOT_TOKEN;
		delete env.BOT_USERNAME;
		delete env.WEBHOOK_SECRET;
		env.TELEGRAM_MODE = 'off';
	}
}

/** Saves a change (merged into the stored settings) and applies it at once. */
export async function saveInstanceSettings(env, patch) {
	const stored = await read(env);
	delete stored.exists;
	const next = { ...stored, ...patch };
	await env.DB.prepare('INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
		.bind(KEY, JSON.stringify(next), Date.now())
		.run();
	apply(env, { ...next, exists: true });
	loadedAt = Date.now();
	return next;
}

/** The built-in rooms for the setup wizard, grouped, with English names. */
export function roomCatalog() {
	return BUILTIN_LOBBIES.filter((l) => !ALWAYS.has(l.id)).map((l) => ({
		id: l.id,
		name: t('en', l.name_key),
		type: l.type,
		group: groupOf(l),
		hint: GATE_HINT[l.id] || (groupOf(l) === 'countries' ? 'for people from that country' : null),
	}));
}

/** A custom room id: its type is part of it, as some code reads it from the id. */
export function customRoomId(name, type) {
	const slug =
		String(name)
			.toLowerCase()
			.replace(/nsfw|sfw/g, '')
			.replace(/[^a-z0-9]+/g, '_')
			.replace(/^_+|_+$/g, '')
			.slice(0, 24) || 'room';
	return `custom_${slug}_${Math.random().toString(36).slice(2, 6)}_${type === 'nsfw' ? 'nsfw' : 'sfw'}`;
}

/**
 * The first real account of a new instance becomes its admin (no ADMIN_ID or
 * command line needed). Guests, bots and federated visitors don't count.
 * Returns true if this user was made admin.
 */
export async function claimFirstAdmin(env, userId) {
	const res = await env.DB.prepare('UPDATE users SET is_admin = 1 WHERE id = ? AND NOT EXISTS (SELECT 1 FROM users WHERE is_admin = 1)')
		.bind(String(userId))
		.run()
		.catch(() => null);
	const made = (res?.meta?.changes ?? res?.changes ?? 0) > 0;
	if (made) {
		console.log(`[SETUP] ${userId} is the first account: made admin`);
		await env.DB.prepare("DELETE FROM kv_store WHERE key = 'setup_link'").run().catch(() => {}); // used (config/signups.js)
	}
	return made;
}

/** Whether any admin exists yet (a Telegram user starting the bot first claims it). */
export async function hasAdmin(env) {
	return !!(await env.DB.prepare('SELECT 1 FROM users WHERE is_admin = 1 LIMIT 1').first().catch(() => null));
}
