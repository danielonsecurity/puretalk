// src/platform/bots/index.js
//
// Bots are PureTalk accounts flagged in the `bots` table. They take part like
// anyone else (join rooms, chat, play, press buttons) through the same web
// protocol as the browser app:
//
//   - External bots connect to /api/ws?token=<bot token> and exchange the same
//     frames and events as the web app (see docs/BOTS.md).
//   - Built-in bots (src/platform/bots/<kind>.js) run inside the server and
//     receive those events as a function call, so they work on Workers too.

import { saveUser } from '../../lib/db.js';
import { freshUser } from '../../core/user.js';
import welcome from './welcome.js';

/**
 * Built-in bot kinds (modules exporting { name, profile, enabled?, tick?, onEvents? }).
 * WelcomeBot greets people in the lobbies; community bots, Melissa included, are
 * external programs.
 */
export const BUILTIN = { welcome };

export const MAX_BOTS_PER_USER = 3;
const RESERVED_NAMES = /^(pure\s*talk|admin|moderator|mod|system|support|telegram|official)\b/i;

const BOT_TOKEN_TTL_MS = 100 * 365 * 24 * 60 * 60 * 1000;
const cache = { at: 0, bots: new Map(), owners: new Set() };

export async function listBots(env, { fresh = false } = {}) {
	if (!fresh && Date.now() - cache.at < 10000) return cache.bots;
	const bots = new Map();
	const owners = new Set();
	try {
		const { results } = await env.DB.prepare('SELECT user_id, kind, name, owner_id FROM bots').all();
		for (const r of results || []) {
			bots.set(String(r.user_id), r);
			if (r.owner_id) owners.add(String(r.owner_id));
		}
	} catch {}
	cache.at = Date.now();
	cache.bots = bots;
	cache.owners = owners;
	return bots;
}

/** Does this user own any bots? (cached, so it's cheap to ask on every save) */
export async function ownsBots(env, userId) {
	await listBots(env);
	return cache.owners.has(String(userId));
}

/**
 * The age and NSFW setting a member's bot gets from its owner: it can only go
 * where its owner could. Admins' bots (room hosts like Melissa) are adults.
 */
export function botProfileFor(owner) {
	const age = owner.isAdmin ? Math.max(Number(owner.profile?.age) || 25, 18) : Number(owner.profile?.age) || 18;
	const adult = age >= 18;
	return {
		age: String(Math.max(age, 13)),
		nsfwEnabled: adult && (owner.isAdmin || !!owner.profile?.nsfwEnabled),
		ageMin: adult ? 18 : 13,
	};
}

/**
 * Keeps a member's bots in step with their profile: turning NSFW on (or off),
 * or correcting their age, applies to their bots too. A bot that may no longer
 * be in a room (18+ with NSFW off, the Teens Lounge for adults) leaves it.
 * Admins' bots keep what they were given. Returns the bots that changed.
 */
export async function syncBotsWithOwner(env, owner) {
	if (!owner?.id || owner.isAdmin || !(await ownsBots(env, owner.id))) return [];
	const p = botProfileFor(owner);
	const { results } = await env.DB.prepare(
		`UPDATE users SET age = ?, nsfw_enabled = ?, age_min = ?
		 WHERE id IN (SELECT user_id FROM bots WHERE owner_id = ?)
		   AND (age IS NOT ? OR nsfw_enabled IS NOT ? OR age_min IS NOT ?)
		 RETURNING id`,
	)
		.bind(p.age, p.nsfwEnabled ? 1 : 0, p.ageMin, String(owner.id), p.age, p.nsfwEnabled ? 1 : 0, p.ageMin)
		.all();
	const changed = (results || []).map((r) => String(r.id));
	if (!changed.length) return [];

	const { getUser, getRoom } = await import('../../lib/db.js');
	const { PERMANENT_LOBBIES } = await import('../../config/lobbies.js');
	const { botRooms, botLeave } = await import('./rooms.js');
	for (const botId of changed) {
		const bot = await getUser(env, botId);
		if (!bot) continue;
		for (const roomId of await botRooms(env, botId)) {
			const lobby = PERMANENT_LOBBIES.find((l) => l.id === roomId);
			const meta = lobby ? null : await getRoom(env, roomId).catch(() => null);
			const nsfwRoom = (lobby?.type || meta?.type) === 'nsfw';
			const allowed = (!nsfwRoom || p.nsfwEnabled) && (!lobby?.canAccess || lobby.canAccess(bot));
			if (!allowed) await botLeave(env, botId, roomId);
		}
	}
	return changed;
}

export async function getBot(env, userId) {
	return (await listBots(env)).get(String(userId)) || null;
}

/** Creates a bot account. Returns its user id and (for external bots) a connection token. */
export async function createBot(env, { name, kind = 'external', ownerId = null, profile = {} }) {
	const userId = crypto.randomUUID();
	const user = freshUser();
	user.id = userId;
	user.account_status = 'registered';
	Object.assign(user.profile, { nickname: name, setupCompleted: true, age: '25', ...profile });
	await saveUser(env, userId, user);
	await env.DB.prepare("UPDATE users SET account_status = 'registered' WHERE id = ?").bind(userId).run();
	await env.DB.prepare('INSERT INTO bots (user_id, kind, name, owner_id, created_at) VALUES (?, ?, ?, ?, ?)')
		.bind(userId, kind, name, ownerId, Date.now())
		.run();

	let token = null;
	if (kind === 'external') token = await issueBotToken(env, userId);
	cache.at = 0;
	return { userId, token };
}

/** Bots owned by a user. */
export async function botsOf(env, ownerId) {
	const { results } = await env.DB.prepare('SELECT user_id, kind, name, created_at FROM bots WHERE owner_id = ? ORDER BY created_at').bind(String(ownerId)).all();
	return results || [];
}

/**
 * Any verified user can create a few bots. A bot gets its owner's age and NSFW
 * setting, so it can only go where its owner could.
 * @returns {{ ok: true, userId, token } | { ok: false, error }}
 */
export async function createUserBot(env, owner, rawName) {
	const name = String(rawName || '')
		.replace(/[<>\n\r]/g, '')
		.trim()
		.slice(0, 32);
	if (name.length < 2) return { ok: false, error: 'name_required' };
	if (RESERVED_NAMES.test(name)) return { ok: false, error: 'name_reserved' };
	if (!owner?.id || (owner.account_status || 'registered') !== 'registered') return { ok: false, error: 'verify_first' };
	if (await getBot(env, owner.id)) return { ok: false, error: 'bots_cannot_own_bots' };
	const limit = owner.isAdmin ? 50 : Number(env.BOTS_PER_USER) || MAX_BOTS_PER_USER;
	if ((await botsOf(env, owner.id)).length >= limit) return { ok: false, error: 'limit_reached' };

	// Admin bots (e.g. a room host like Melissa) are adults; others mirror their owner (and keep doing so: syncBotsWithOwner).
	const { userId, token } = await createBot(env, {
		name,
		ownerId: owner.id,
		profile: {
			...botProfileFor(owner),
			gender: 'a',
			bio: `🤖 Bot by ${owner.profile?.nickname || 'a PureTalk user'}`,
		},
	});
	return { ok: true, userId, token };
}

/** Owner (or admin) deletes a bot: its account, room seats and tokens go with it. */
export async function deleteBot(env, actor, botId) {
	const bot = await getBot(env, botId);
	if (!bot) return { ok: false, error: 'not_found' };
	const row = await env.DB.prepare('SELECT owner_id FROM bots WHERE user_id = ?').bind(String(botId)).first();
	if (!actor?.isAdmin && row?.owner_id !== actor?.id) return { ok: false, error: 'not_owner' };
	const { dispatchCallback } = await import('../../handlers/api/dispatch.js');
	await dispatchCallback(env, String(botId), 'force_stop').catch(() => {});
	await revokeBotTokens(env, botId);
	await env.DB.prepare('DELETE FROM bots WHERE user_id = ?').bind(String(botId)).run();
	await env.DB.prepare('DELETE FROM room_members WHERE user_id = ?').bind(String(botId)).run(); // all its rooms
	await env.DB.prepare("UPDATE users SET state = 'deactivated', group_id = NULL, partner_id = NULL WHERE id = ?").bind(String(botId)).run();
	cache.at = 0;
	return { ok: true };
}

/** Is `actor` allowed to manage `botId`? */
export async function canManageBot(env, actor, botId) {
	const row = await env.DB.prepare('SELECT owner_id FROM bots WHERE user_id = ?').bind(String(botId)).first();
	return !!row && (actor?.isAdmin || row.owner_id === actor?.id);
}

/** A new token for an external bot; older tokens keep working until revoked. */
export async function issueBotToken(env, userId) {
	const token = `bot_${crypto.randomUUID().replace(/-/g, '')}`;
	await env.DB.prepare('INSERT INTO user_sessions (session_id, user_id, expires_at, ip_address, user_agent) VALUES (?, ?, ?, ?, ?)')
		.bind(token, userId, Date.now() + BOT_TOKEN_TTL_MS, 'bot', 'PureTalk bot')
		.run();
	return token;
}

export async function revokeBotTokens(env, userId) {
	await env.DB.prepare("DELETE FROM user_sessions WHERE user_id = ? AND session_id LIKE 'bot_%'").bind(userId).run();
}

/** Called for every event addressed to a user; hands it to a built-in bot if it is one. */
export async function deliverToBuiltinBot(env, userId, events) {
	const bot = await getBot(env, userId);
	const impl = bot && BUILTIN[bot.kind];
	if (!impl?.onEvents) return false;
	if (impl.enabled && !impl.enabled(env)) return true; // switched off: hears nothing
	await impl.onEvents(botContext(env, bot), events);
	return true;
}

/** What a built-in bot can do: the same things a web client can. */
export function botContext(env, bot) {
	const userId = String(bot.user_id);
	const frame = async (f) => {
		const { handleWebFrame } = await import('../web/inbound.js');
		const pending = [];
		const ctx = { waitUntil: (p) => pending.push(Promise.resolve(p).catch((e) => console.error('[BOT]', e))) };
		await handleWebFrame(env, userId, f, ctx, () => {});
		// Background work can queue more background work (e.g. the group relay); drain it all.
		while (pending.length) await Promise.allSettled(pending.splice(0));
	};
	return {
		env,
		bot,
		userId,
		say: (text, extra = {}) => frame({ type: 'send', client_id: `bot-${Date.now()}`, text, ...extra }),
		press: (messageId, data) => frame({ type: 'callback', message_id: messageId, data }),
		async action(data) {
			const { dispatchCallback } = await import('../../handlers/api/dispatch.js');
			const pending = [];
			await dispatchCallback(env, userId, data, { waitUntil: (p) => pending.push(Promise.resolve(p).catch((e) => console.error('[BOT]', e))) });
			while (pending.length) await Promise.allSettled(pending.splice(0));
		},
		async state() {
			return env.DB.prepare('SELECT state, group_id FROM users WHERE id = ?').bind(userId).first();
		},
		kv: {
			get: async (k) => (await import('../../lib/kv.js')).getKV(env, `bot:${userId}:${k}`, null),
			put: async (k, v) => (await import('../../lib/kv.js')).putKV(env, `bot:${userId}:${k}`, v),
		},
	};
}

/** Creates missing built-in bots and lets each one do its periodic work (cron). */
export async function runBuiltinBots(env) {
	for (const [kind, impl] of Object.entries(BUILTIN)) {
		try {
			let row = await env.DB.prepare('SELECT user_id, kind, name FROM bots WHERE kind = ?').bind(kind).first();
			if (!row) {
				if (impl.enabled && !impl.enabled(env)) continue;
				const { userId } = await createBot(env, { name: impl.name, kind, profile: impl.profile || {} });
				row = { user_id: userId, kind, name: impl.name };
				console.log(`[BOTS] created built-in bot ${impl.name} (${userId})`);
			}
			if (impl.enabled && !impl.enabled(env)) {
				await impl.disable?.(botContext(env, row)); // e.g. leave its rooms
				continue;
			}
			await impl.tick?.(botContext(env, row));
		} catch (e) {
			console.error(`[BOTS] ${kind} failed`, e?.stack || e);
		}
	}
}
