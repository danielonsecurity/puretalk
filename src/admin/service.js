// src/admin/service.js
//
// Staff operations, by account id (uuid), used by the web admin panel. Each
// action checks the actor's role and writes an audit entry.
//
//   moderator: view everything, ban/unban, jail/release, kick, verify,
//              message a user, clear reports, reset room games
//   admin:     all of that, plus roles, coins, premium, bots, federation

import { brandName } from '../config/brand.js';
import { getUser, saveUser, resolveIdentity, banUser, unbanUser, isUserBanned, getJailSentence, logTransaction } from '../lib/db.js';
import { sendMessageHTML } from '../lib/telegram.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class AdminError extends Error {
	constructor(status, code) {
		super(code);
		this.status = status;
		this.code = code;
	}
}

export function roleOf(user, env) {
	if (!user) return null;
	if (user.isAdmin) return 'admin';
	if (user.isMod) return 'mod';
	return null;
}

function need(actor, role) {
	const have = actor?.role;
	if (!have) throw new AdminError(403, 'staff_only');
	if (role === 'admin' && have !== 'admin') throw new AdminError(403, 'admin_only');
}

async function audit(env, actor, action, targetId, details = null) {
	await env.DB.prepare('INSERT INTO admin_audit (actor_id, action, target_id, details, created_at) VALUES (?, ?, ?, ?, ?)')
		.bind(actor.id, action, targetId || null, details ? JSON.stringify(details) : null, Date.now())
		.run()
		.catch((e) => console.error('[AUDIT]', e?.message));
}

const displayName = (row) => {
	const n = row?.nickname ?? row?.profile?.nickname;
	return n && n !== 'identity_anon' && n !== 'Anon' ? n : row?.temp_name ?? row?.tempName ?? 'Anon';
};

/** Accepts a uuid, alias (u_...), Telegram id or exact nickname. */
export async function resolveUser(env, query) {
	const q = String(query || '').trim();
	if (!q) return null;
	const id = await resolveIdentity(env, q.replace(/^@/, ''));
	if (id) return (await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(id).first())?.id || null;
	const row = await env.DB.prepare('SELECT id FROM users WHERE lower(nickname) = lower(?) LIMIT 1').bind(q.replace(/^@/, '')).first();
	return row?.id || null;
}

async function loadTarget(env, uuid) {
	if (!UUID_RE.test(String(uuid))) throw new AdminError(400, 'bad_user_id');
	const user = await getUser(env, uuid);
	if (!user) throw new AdminError(404, 'user_not_found');
	return user;
}

function protectStaff(actor, target) {
	if ((target.isAdmin || target.isMod) && actor.role !== 'admin') throw new AdminError(403, 'cannot_act_on_staff');
	if (target.isAdmin && target.id !== actor.id) throw new AdminError(403, 'cannot_act_on_admin');
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export async function overview(env, actor) {
	need(actor);
	const now = Date.now();
	const q = (sql, ...a) =>
		env.DB.prepare(sql)
			.bind(...a)
			.first()
			.then((r) => r?.n ?? 0)
			.catch(() => 0);
	const states = await env.DB.prepare("SELECT state, COUNT(*) n FROM users WHERE state IN ('searching','in_1v1','in_group') GROUP BY state").all();
	return {
		users: await q('SELECT COUNT(*) n FROM users'),
		active24h: await q('SELECT COUNT(*) n FROM users WHERE last_action_ts > ?', now - 86400000),
		active1h: await q('SELECT COUNT(*) n FROM users WHERE last_action_ts > ?', now - 3600000),
		new24h: await q('SELECT COUNT(*) n FROM users WHERE created_at > ?', now - 86400000),
		states: Object.fromEntries((states.results || []).map((r) => [r.state, r.n])),
		banned: await q('SELECT COUNT(*) n FROM banned_users'),
		jailed: await q('SELECT COUNT(*) n FROM jail_sentences WHERE expires_at = 0 OR expires_at > ?', now),
		reported: await q('SELECT COUNT(*) n FROM users WHERE reports_count > 0 AND id NOT IN (SELECT user_id FROM banned_users)'),
		shoutoutsPending: await q("SELECT COUNT(*) n FROM shoutouts WHERE status = 'pending'"),
		unverified: await q("SELECT COUNT(*) n FROM users WHERE account_status = 'unverified'"),
		bots: await q('SELECT COUNT(*) n FROM bots'),
		peersPending: await q("SELECT COUNT(*) n FROM fed_peers WHERE status = 'pending'"),
		visitors: await q('SELECT COUNT(*) n FROM fed_accounts'),
		games: {
			werewolf: await q('SELECT COUNT(*) n FROM werewolf_games'),
			poker: await q('SELECT COUNT(*) n FROM poker_tables'),
			masquerade: await q('SELECT COUNT(*) n FROM masquerade_games'),
		},
		coins: await q('SELECT COALESCE(SUM(coins), 0) n FROM users'),
	};
}

const USER_COLUMNS = `u.id, u.bot_id, u.nickname, u.temp_name, u.state, u.group_id, u.age, u.gender, u.account_status, u.is_admin, u.is_mod,
	u.reports_count, u.last_action_ts, u.created_at, u.coins, u.email, i.telegram_id,
	(SELECT 1 FROM banned_users b WHERE b.user_id = u.id) AS banned,
	(SELECT expires_at FROM jail_sentences j WHERE j.user_id = u.id AND (j.expires_at = 0 OR j.expires_at > ?)) AS jail_until,
	(SELECT 1 FROM bots bt WHERE bt.user_id = u.id) AS is_bot,
	(SELECT peer FROM fed_accounts f WHERE f.user_id = u.id) AS fed_peer`;

function userRow(r) {
	return {
		id: r.id,
		alias: r.bot_id,
		name: displayName(r),
		nickname: r.nickname,
		state: r.state,
		room: r.group_id,
		age: r.age,
		gender: r.gender,
		status: r.account_status || 'registered',
		role: r.is_admin ? 'admin' : r.is_mod ? 'mod' : null,
		reports: r.reports_count || 0,
		lastActive: r.last_action_ts || 0,
		createdAt: r.created_at || 0,
		coins: r.coins || 0,
		email: r.email || null,
		telegramId: r.telegram_id || null,
		banned: !!r.banned,
		jailedUntil: r.jail_until ?? null,
		isBot: !!r.is_bot,
		fedPeer: r.fed_peer || null,
	};
}

const FILTERS = {
	all: '1 = 1',
	reported: 'u.reports_count > 0',
	banned: 'u.id IN (SELECT user_id FROM banned_users)',
	jailed: 'u.id IN (SELECT user_id FROM jail_sentences WHERE expires_at = 0 OR expires_at > ?)',
	staff: '(u.is_admin = 1 OR u.is_mod = 1)',
	unverified: "u.account_status = 'unverified'",
	active: "u.state IN ('searching','in_1v1','in_group')",
	bots: 'u.id IN (SELECT user_id FROM bots)',
	visitors: 'u.id IN (SELECT user_id FROM fed_accounts)',
};

export async function searchUsers(env, actor, { q = '', filter = 'all', limit = 50, offset = 0 } = {}) {
	need(actor);
	const now = Date.now();
	const args = [now]; // the jail column in USER_COLUMNS
	const where = [FILTERS[filter] || FILTERS.all];
	if (filter === 'jailed') args.push(now);
	const text = String(q).trim();
	if (text) {
		const exact = await resolveUser(env, text);
		const like = `%${text.toLowerCase()}%`;
		where.push('(u.id = ? OR lower(u.nickname) LIKE ? OR lower(u.temp_name) LIKE ? OR u.bot_id = ? OR lower(u.email) LIKE ?)');
		args.push(exact || text, like, like, text, like);
	}
	const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
	const off = Math.max(Number(offset) || 0, 0);
	const { results } = await env.DB.prepare(
		`SELECT ${USER_COLUMNS} FROM users u LEFT JOIN identities i ON i.id = u.id
		 WHERE ${where.join(' AND ')} ORDER BY u.last_action_ts DESC LIMIT ${lim} OFFSET ${off}`,
	)
		.bind(...args)
		.all();
	return { users: (results || []).map(userRow), limit: lim, offset: off };
}

export async function userDetail(env, actor, uuid) {
	need(actor);
	const user = await loadTarget(env, uuid);
	const row = await env.DB.prepare(`SELECT ${USER_COLUMNS} FROM users u LEFT JOIN identities i ON i.id = u.id WHERE u.id = ?`)
		.bind(Date.now(), uuid)
		.first();
	const base = userRow(row);
	const sentence = await getJailSentence(env, uuid);
	const ban = await env.DB.prepare('SELECT reason, banned_by, banned_at FROM banned_users WHERE user_id = ?').bind(uuid).first();
	const { results: reports } = await env.DB.prepare(
		'SELECT r.reporter_id, r.reason, r.created_at, u.nickname, u.temp_name FROM user_reports r LEFT JOIN users u ON u.id = r.reporter_id WHERE r.target_id = ? ORDER BY r.created_at DESC LIMIT 50',
	)
		.bind(uuid)
		.all();
	const { results: tx } = await env.DB.prepare('SELECT amount, type, created_at FROM user_transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 20')
		.bind(uuid)
		.all()
		.catch(() => ({ results: [] }));
	const sessions = await env.DB.prepare('SELECT COUNT(*) n FROM user_sessions WHERE user_id = ? AND expires_at > ?').bind(uuid, Date.now()).first();
	const bot = await env.DB.prepare('SELECT kind, owner_id, created_at FROM bots WHERE user_id = ?').bind(uuid).first();
	const partner = user.partnerId ? await getUser(env, user.partnerId) : null;
	const { results: history } = await env.DB.prepare(
		'SELECT a.action, a.details, a.created_at, u.nickname, u.temp_name FROM admin_audit a LEFT JOIN users u ON u.id = a.actor_id WHERE a.target_id = ? ORDER BY a.created_at DESC LIMIT 30',
	)
		.bind(uuid)
		.all();
	return {
		...base,
		bio: user.profile?.bio || '',
		country: user.profile?.country || null,
		nsfw: !!user.profile?.nsfwEnabled,
		lang: user.profile?.botLang || 'en',
		premiumUntil: user.wallet?.premiumUntil || 0,
		partner: partner ? { id: partner.id, name: displayName(partner) } : null,
		sentence: sentence ? { jail: sentence.jailId, until: sentence.expiresAt || 0 } : null,
		ban: ban ? { reason: ban.reason, by: ban.banned_by, at: ban.banned_at } : null,
		reportList: (reports || []).map((r) => ({ reporterId: r.reporter_id, reporter: displayName(r), reason: r.reason, at: r.created_at })),
		transactions: tx || [],
		activeSessions: sessions?.n || 0,
		bot: bot ? { kind: bot.kind, ownerId: bot.owner_id, createdAt: bot.created_at } : null,
		history: (history || []).map((h) => ({ action: h.action, by: displayName(h), at: h.created_at, details: h.details ? JSON.parse(h.details) : null })),
	};
}

export async function reportQueue(env, actor) {
	need(actor);
	const { results } = await env.DB.prepare(
		`SELECT ${USER_COLUMNS} FROM users u LEFT JOIN identities i ON i.id = u.id
		 WHERE u.reports_count > 0 AND u.id NOT IN (SELECT user_id FROM banned_users) AND u.state != 'deactivated'
		 ORDER BY u.reports_count DESC LIMIT 100`,
	)
		.bind(Date.now())
		.all();
	const out = [];
	for (const r of results || []) {
		const { results: why } = await env.DB.prepare('SELECT reason, COUNT(*) n, MAX(created_at) last FROM user_reports WHERE target_id = ? GROUP BY reason ORDER BY n DESC')
			.bind(r.id)
			.all();
		out.push({ ...userRow(r), reasons: why || [] });
	}
	return { reports: out };
}

export async function rooms(env, actor) {
	need(actor);
	const { results } = await env.DB.prepare(
		`SELECT r.id, r.type, r.topic, r.is_lobby, r.status, COUNT(m.user_id) members
		 FROM rooms r LEFT JOIN room_members m ON m.room_id = r.id GROUP BY r.id ORDER BY members DESC, r.id LIMIT 300`,
	)
		.all()
		.catch(async () => ({ results: [] }));
	const { roomGames } = await import('../games/reset.js');
	const out = [];
	for (const r of results || []) {
		const games = r.members > 0 || r.is_lobby ? await roomGames(env, r.id) : [];
		out.push({ id: r.id, type: r.type, topic: r.topic, isLobby: !!r.is_lobby, status: r.status, members: r.members, games: games.map((g) => ({ kind: g.kind, status: g.status, players: g.players.length, lastActionTs: g.lastActionTs })) });
	}
	return { rooms: out };
}

export async function roomDetail(env, actor, roomId) {
	need(actor);
	const { results } = await env.DB.prepare(
		`SELECT ${USER_COLUMNS} FROM room_members m JOIN users u ON u.id = m.user_id LEFT JOIN identities i ON i.id = u.id WHERE m.room_id = ?`,
	)
		.bind(Date.now(), roomId)
		.all();
	const { roomGames } = await import('../games/reset.js');
	return { id: roomId, members: (results || []).map(userRow), games: await roomGames(env, roomId) };
}

export async function auditLog(env, actor, { limit = 100, before = null } = {}) {
	need(actor);
	const { results } = await env.DB.prepare(
		`SELECT a.id, a.actor_id, a.action, a.target_id, a.details, a.created_at, ua.nickname a_nick, ua.temp_name a_temp, ut.nickname t_nick, ut.temp_name t_temp
		 FROM admin_audit a LEFT JOIN users ua ON ua.id = a.actor_id LEFT JOIN users ut ON ut.id = a.target_id
		 ${before ? 'WHERE a.id < ?' : ''} ORDER BY a.id DESC LIMIT ${Math.min(Number(limit) || 100, 500)}`,
	)
		.bind(...(before ? [Number(before)] : []))
		.all();
	return {
		entries: (results || []).map((r) => ({
			id: r.id,
			actorId: r.actor_id,
			actor: displayName({ nickname: r.a_nick, temp_name: r.a_temp }),
			action: r.action,
			targetId: r.target_id,
			target: r.target_id ? displayName({ nickname: r.t_nick, temp_name: r.t_temp }) : null,
			details: r.details ? JSON.parse(r.details) : null,
			at: r.created_at,
		})),
	};
}

// ---------------------------------------------------------------------------
// Actions on users
// ---------------------------------------------------------------------------

/** Ends what the user is doing: a 1v1 (partner told), a room, a queue. */
async function kickOut(env, uuid, user) {
	const { dispatchCallback } = await import('../handlers/api/dispatch.js');
	const data = user.state === 'in_1v1' ? 'confirm_stop_yes' : 'force_stop';
	await dispatchCallback(env, uuid, data, null, { transport: 'internal' }).catch(() => {});
}

async function notify(env, uuid, html) {
	await sendMessageHTML(uuid, html, env.BOT_TOKEN).catch(() => {});
}

const ACTIONS = {
	async ban(env, actor, target, { reason = '' }) {
		need(actor, 'mod');
		protectStaff(actor, target);
		if (await isUserBanned(env, target.id)) throw new AdminError(409, 'already_banned');
		const { executeBan } = await import('../core/user.js');
		await executeBan(env, target.id, String(reason || 'Banned by staff').slice(0, 300), actor.id, env.BOT_TOKEN);
		// Web sessions end too (Telegram users just stop getting answers).
		const { deliverToWeb } = await import('../platform/realtime.js');
		await deliverToWeb(env, target.id, [{ type: 'session_terminated', reason: 'banned' }]);
		await env.DB.prepare('DELETE FROM user_sessions WHERE user_id = ?').bind(target.id).run();
		return { banned: true };
	},
	async unban(env, actor, target) {
		need(actor, 'mod');
		await unbanUser(env, target.id);
		await env.DB.prepare("UPDATE users SET state = 'idle' WHERE id = ? AND state = 'deactivated'").bind(target.id).run();
		await notify(env, target.id, '✨ <b>Your account has been reinstated.</b>');
		return { banned: false };
	},
	async jail(env, actor, target, { minutes = 0, reason = '' }) {
		need(actor, 'mod');
		protectStaff(actor, target);
		const { imprison } = await import('../core/jail.js');
		const r = await imprison(env, target.id, { durationMs: Math.max(0, Number(minutes) || 0) * 60000, reason: String(reason || '').slice(0, 200) });
		if (!r.ok) throw new AdminError(409, r.error);
		return { jail: r.jailId };
	},
	async release(env, actor, target) {
		need(actor, 'mod');
		const { release } = await import('../core/jail.js');
		const r = await release(env, target.id);
		if (!r.wasJailed) throw new AdminError(409, 'not_jailed');
		return { released: true };
	},
	async kick(env, actor, target) {
		need(actor, 'mod');
		protectStaff(actor, target);
		await kickOut(env, target.id, target);
		return { state: 'idle' };
	},
	async verify(env, actor, target) {
		need(actor, 'mod');
		await env.DB.prepare("UPDATE users SET account_status = 'registered' WHERE id = ?").bind(target.id).run();
		await env.DB.prepare('DELETE FROM email_verifications WHERE user_id = ?').bind(target.id).run().catch(() => {});
		await notify(env, target.id, '✅ <b>Your account has been verified.</b>');
		return { status: 'registered' };
	},
	async message(env, actor, target, { text = '' }) {
		need(actor, 'mod');
		const body = String(text).trim().slice(0, 2000);
		if (!body) throw new AdminError(400, 'empty_message');
		const { esc } = await import('../lib/utils.js');
		await notify(env, target.id, `📣 <b>Message from the ${brandName()} team</b>\n\n${esc(body)}`);
		return { sent: true };
	},
	async clear_reports(env, actor, target) {
		need(actor, 'mod');
		await env.DB.prepare('DELETE FROM user_reports WHERE target_id = ?').bind(target.id).run();
		await env.DB.prepare('UPDATE users SET reports_count = 0 WHERE id = ?').bind(target.id).run();
		return { reports: 0 };
	},
	async reset_name(env, actor, target) {
		need(actor, 'mod');
		protectStaff(actor, target);
		const fresh = await getUser(env, target.id);
		fresh.profile.nickname = 'identity_anon';
		await saveUser(env, target.id, fresh);
		await notify(env, target.id, 'ℹ️ Your nickname was reset by a moderator. You can choose a new one in your profile.');
		return { nickname: null };
	},
	/** Start a private 1-on-1 between the staff member and this user (ends what they're doing). */
	async summon(env, actor, target) {
		need(actor, 'mod');
		protectStaff(actor, target);
		const staff = await getUser(env, actor.id);
		if (!staff) throw new AdminError(404, 'user_not_found');
		const { performConnection } = await import('../handlers/callbacks/chat/join.js');
		await performConnection(staff.id, staff, target.id, await getUser(env, target.id), env, env.BOT_TOKEN, { id: '0' }, { via: 'staff' });
		return { state: 'in_1v1', partner: target.id };
	},
	async set_role(env, actor, target, { role = null }) {
		need(actor, 'admin');
		if (target.isAdmin) throw new AdminError(403, 'cannot_act_on_admin');
		if (role !== 'mod' && role !== null) throw new AdminError(400, 'bad_role');
		const { getBot } = await import('../platform/bots/index.js');
		if (role === 'mod' && (await getBot(env, target.id))) throw new AdminError(400, 'bots_cannot_be_staff');
		await env.DB.prepare('UPDATE users SET is_mod = ? WHERE id = ?').bind(role === 'mod' ? 1 : 0, target.id).run();
		if (role === 'mod') await notify(env, target.id, `🛡️ <b>You are now a ${brandName()} moderator.</b> The admin panel is in the web app.`);
		return { role };
	},
	/** A link to set a new password, for the admin to pass on (servers without email). */
	async reset_password(env, actor, target) {
		need(actor, 'admin');
		protectStaff(actor, target);
		const row = await env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(target.id).first();
		if (!row?.email) throw new AdminError(400, 'no_email_login'); // Telegram, Google or guest
		const { adminResetLink } = await import('../core/password-reset.js');
		return { link: await adminResetLink(env, target.id) };
	},
	async coins(env, actor, target, { amount = 0, reason = '' }) {
		need(actor, 'admin');
		const n = Math.trunc(Number(amount));
		if (!n || Math.abs(n) > 1_000_000) throw new AdminError(400, 'bad_amount');
		const { mint } = await import('../core/wallet.js');
		const { coins } = await mint(env, target.id, n, `admin_${n > 0 ? 'grant' : 'deduct'}`);
		if (n > 0) await notify(env, target.id, `🎁 <b>You received ${n} 🪙</b>${reason ? ` — ${String(reason).replace(/[<>&]/g, '').slice(0, 200)}` : ''}`);
		return { coins };
	},
	async premium(env, actor, target, { days = 0 }) {
		need(actor, 'admin');
		const d = Math.trunc(Number(days));
		if (!d || d < 0 || d > 3650) throw new AdminError(400, 'bad_days');
		const { grantPremium } = await import('../core/user.js');
		const fresh = await getUser(env, target.id);
		grantPremium(fresh, d);
		await saveUser(env, target.id, fresh);
		await notify(env, target.id, `✨ <b>You have Premium for ${d} days.</b> Enjoy!`);
		return { premiumUntil: fresh.wallet.premiumUntil };
	},
};

export const USER_ACTIONS = Object.keys(ACTIONS);

export async function actOnUser(env, actor, uuid, action, params = {}) {
	const fn = ACTIONS[action];
	if (!fn) throw new AdminError(400, 'unknown_action');
	const target = await loadTarget(env, uuid);
	if (target.id === actor.id && !['message', 'verify'].includes(action)) throw new AdminError(400, 'not_on_yourself');
	const result = await fn(env, actor, target, params || {});
	const details = { ...params };
	if (details.text) details.text = String(details.text).slice(0, 200);
	await audit(env, actor, action, target.id, Object.keys(details).length ? details : null);
	return result;
}

// ---------------------------------------------------------------------------
// Rooms, bots, federation
// ---------------------------------------------------------------------------

export async function resetRoomGame(env, actor, roomId, kind) {
	need(actor, 'mod');
	const { resetGame, KINDS } = await import('../games/reset.js');
	if (!KINDS.includes(kind)) throw new AdminError(400, 'bad_game');
	if (!(await resetGame(env, roomId, kind, 'reset'))) throw new AdminError(404, 'no_game');
	await audit(env, actor, 'reset_game', null, { room: roomId, game: kind });
	return { reset: true };
}

export async function botList(env, actor) {
	need(actor);
	const { results } = await env.DB.prepare(
		`SELECT b.user_id, b.kind, b.name, b.owner_id, b.created_at, b.last_seen, u.state, u.group_id, o.nickname o_nick, o.temp_name o_temp
		 FROM bots b JOIN users u ON u.id = b.user_id LEFT JOIN users o ON o.id = b.owner_id ORDER BY b.created_at DESC`,
	).all();
	const { isBotRunning } = await import('../platform/bots/index.js');
	return {
		bots: (results || []).map((r) => ({
			running: isBotRunning(r),
			lastSeen: Number(r.last_seen) || null,
			id: r.user_id,
			name: r.name,
			kind: r.kind,
			ownerId: r.owner_id,
			owner: r.owner_id ? displayName({ nickname: r.o_nick, temp_name: r.o_temp }) : null,
			state: r.state,
			room: r.group_id,
			createdAt: r.created_at,
		})),
	};
}

/** The Coins page: how many there are, where they come from, rewards and prices. */
export async function coinsView(env, actor) {
	need(actor, 'admin');
	const { COIN_RULES, coinRule, coinStats } = await import('../core/coin-rules.js');
	return { stats: await coinStats(env), rules: COIN_RULES.map((r) => ({ key: r.key, group: r.group, label: r.label, hint: r.hint || null, max: r.max, usual: r.value, value: coinRule(r.key) })) };
}

export async function saveCoins(env, actor, { rules } = {}) {
	need(actor, 'admin');
	const { saveCoinRules } = await import('../core/coin-rules.js');
	const changes = await saveCoinRules(env, rules);
	if (!changes) throw new AdminError(400, 'bad_amount');
	if (Object.keys(changes).length) await audit(env, actor, 'coin_rules', null, changes);
	return coinsView(env, actor);
}

/** Bots from the store: see, add, change, remove (platform/bots/store.js). */
export async function botStore(env, actor, method, id, body) {
	need(actor, 'admin');
	const store = await import('../platform/bots/store.js');
	try {
		let done;
		if (method === 'POST' && !id) done = await store.addStoreBot(env, actor.id, body);
		else if (method === 'POST') done = await store.changeStoreBot(env, id, body || {});
		else if (method === 'DELETE' && id) done = await store.removeStoreBot(env, actor, id);
		else if (method !== 'GET' || id) throw new AdminError(404, 'not_found');
		if (done) await audit(env, actor, `store_bot_${method === 'DELETE' ? 'remove' : id ? 'change' : 'add'}`, null, { bot: id || done.id, use: body?.use, enabled: body?.enabled });
	} catch (e) {
		if (e instanceof store.StoreError) throw new AdminError(400, e.message);
		throw e;
	}
	return store.storeView(env);
}

export async function deleteBotAsStaff(env, actor, botId) {
	need(actor, 'admin');
	const { deleteBot } = await import('../platform/bots/index.js');
	const r = await deleteBot(env, { ...actor, isAdmin: true }, botId);
	if (!r.ok) throw new AdminError(404, r.error);
	await audit(env, actor, 'delete_bot', botId);
	return r;
}

export async function peerList(env, actor) {
	need(actor);
	const { results } = await env.DB.prepare(
		`SELECT p.name, p.url, p.status, p.remote_status, p.remote_mode, p.source, p.verified, p.last_error, p.public_key, p.created_at, p.last_seen, p.protocol, p.hidden, p.blocked_by, p.block_reason,
		        (SELECT COUNT(*) FROM fed_accounts f WHERE f.peer = p.name) visitors
		 FROM fed_peers p ORDER BY p.status = 'pending' DESC, p.last_seen DESC`,
	).all();
	const { federationMode, ownUrl, activePeers } = await import('../platform/federation/peers.js');
	const { serverName } = await import('../platform/federation/keys.js');
	const { followedBlocklists, isListed } = await import('../platform/federation/network.js');
	const { instanceSettings } = await import('../config/instance.js');
	return {
		listed: isListed(env),
		shareBlocks: !!instanceSettings().federation?.shareBlocks,
		followBlocks: followedBlocklists(),
		peers: results || [],
		mode: federationMode(env),
		self: { name: serverName(env), url: ownUrl(env) },
		active: (await activePeers(env)).length,
	};
}

/** Adds a server by address (domain, IP or IP:port) and introduces us to it. */
export async function addPeer(env, actor, url) {
	need(actor, 'admin');
	const { introduce } = await import('../platform/federation/peers.js');
	try {
		const peer = await introduce(env, url, 'manual');
		await audit(env, actor, 'peer_add', null, { peer: peer.name, url: peer.url });
		return { peer };
	} catch (e) {
		if (e?.error) throw new AdminError(400, e.message || e.error);
		throw e;
	}
}

export async function removePeer(env, actor, name) {
	need(actor, 'admin');
	await env.DB.prepare('DELETE FROM fed_peers WHERE name = ?').bind(name).run();
	await audit(env, actor, 'peer_remove', null, { peer: name });
	return { ok: true };
}

export async function setFederationMode(env, actor, mode) {
	need(actor, 'admin');
	if (!['open', 'private'].includes(mode)) throw new AdminError(400, 'bad_mode');
	const { saveInstanceSettings, instanceSettings } = await import('../config/instance.js');
	await saveInstanceSettings(env, { federation: { ...(instanceSettings().federation || {}), mode } });
	await audit(env, actor, 'federation_mode', null, { mode });
	if (mode === 'open') {
		const { federationMaintenance } = await import('../platform/federation/peers.js');
		await federationMaintenance(env, { force: true }).catch(() => {});
	}
	return peerList(env, actor);
}

export async function syncFederation(env, actor) {
	need(actor, 'admin');
	const { federationMaintenance } = await import('../platform/federation/peers.js');
	await federationMaintenance(env, { force: true });
	return peerList(env, actor);
}

/** Admin → Federation → Check connection: tries a whole match with another server, without any person. */
export async function checkFederation(env, actor, url) {
	need(actor, 'admin');
	const { checkConnection } = await import('../platform/federation/testchat.js');
	return checkConnection(env, typeof url === 'string' && url ? url : null);
}

export async function setPeerStatus(env, actor, name, status, reason) {
	need(actor, 'admin');
	if (!['approved', 'blocked', 'pending'].includes(status)) throw new AdminError(400, 'bad_status');
	const row = await env.DB.prepare('SELECT public_key FROM fed_peers WHERE name = ?').bind(name).first();
	if (!row) throw new AdminError(404, 'peer_not_found');
	if (!row.public_key && status !== 'blocked') {
		// Only known from a blocklist: adding it is a decision of our own, which lists don't touch.
		await env.DB.prepare('DELETE FROM fed_peers WHERE name = ?').bind(name).run();
		await addPeer(env, actor, name);
		return { name, status };
	}
	const { cleanText } = await import('../platform/federation/limits.js');
	// Allowing one a blocklist blocked makes it ours (source: manual), so the list won't block it again.
	await env.DB.prepare("UPDATE fed_peers SET status = ?, source = CASE WHEN blocked_by IS NOT NULL AND ? != 'blocked' THEN 'manual' ELSE source END, blocked_by = NULL, block_reason = ? WHERE name = ?")
		.bind(status, status, status === 'blocked' ? cleanText(reason, 200) || null : null, name)
		.run();
	await audit(env, actor, `peer_${status}`, null, { peer: name });
	return { name, status };
}

/** Leaves a server out of this server's public directory, or puts it back. */
export async function setPeerHidden(env, actor, name, hidden) {
	need(actor, 'admin');
	const r = await env.DB.prepare('UPDATE fed_peers SET hidden = ? WHERE name = ?').bind(hidden ? 1 : 0, name).run();
	if (!r?.meta?.changes) throw new AdminError(404, 'peer_not_found');
	(await import('../platform/federation/peers.js')).forgetDirectory();
	await audit(env, actor, hidden ? 'peer_hidden' : 'peer_shown', null, { peer: name });
	return { ok: true };
}

/** listed: in the public directory; shareBlocks: others may follow our blocks; followBlocks: whose blocks we follow. */
export async function setFederationOptions(env, actor, { listed, shareBlocks, followBlocks }) {
	need(actor, 'admin');
	const { saveInstanceSettings, instanceSettings } = await import('../config/instance.js');
	const next = { ...(instanceSettings().federation || {}) };
	if (typeof listed === 'boolean') next.listed = listed;
	if (typeof shareBlocks === 'boolean') next.shareBlocks = shareBlocks;
	if (Array.isArray(followBlocks)) next.followBlocks = [...new Set(followBlocks.filter((n) => typeof n === 'string' && /^[a-z0-9.:[\]-]{1,100}$/.test(n)))].slice(0, 20);
	await saveInstanceSettings(env, { federation: next });
	await audit(env, actor, 'federation_options', null, { listed: next.listed, shareBlocks: next.shareBlocks, followBlocks: next.followBlocks });
	const { syncBlocklists } = await import('../platform/federation/network.js');
	if (Array.isArray(followBlocks)) await syncBlocklists(env);
	return peerList(env, actor);
}
