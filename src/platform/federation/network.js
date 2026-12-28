// src/platform/federation/network.js
//
// What the network does for the people who run a server: numbers, a public
// directory, how matching uses other servers, and shared blocklists.

import { instanceSettings } from '../../config/instance.js';
import { signedFetch } from './client.js';
import { serverName } from './keys.js';
import { activePeers, federationMode, ownUrl, serverDirectory } from './peers.js';
import { supports } from './protocol.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const hour = (ms) => new Date(ms).toISOString().slice(0, 13); // 'YYYY-MM-DDTHH'
// Real people here: not bots, not accounts standing in for visitors from elsewhere.
const LOCAL_USERS = "id NOT IN (SELECT user_id FROM bots) AND id NOT IN (SELECT user_id FROM fed_accounts) AND id NOT LIKE 'fedfed%'";
// Live accounts: the above, and not deactivated. Account/growth counts use this so they agree.
const LIVE_USERS = `state != 'deactivated' AND ${LOCAL_USERS}`;

// --- numbers ------------------------------------------------------------------------

/** Counts something the network did today: 'match', 'visit_in' or 'visit_out'. Numbers only. */
export async function countNetwork(env, what) {
	await env.DB.prepare('INSERT INTO economy_logs (date, type, amount) VALUES (?, ?, 1) ON CONFLICT(date, type) DO UPDATE SET amount = amount + 1')
		.bind(day(Date.now()), `fed_${what}`)
		.run()
		.catch((e) => console.error('[FED-STATS]', e?.message || e));
}

/** This server right now, as others see it. Visitors and stand-ins count on their own server. */
export async function hereNow(env, now = Date.now()) {
	const local = "id NOT IN (SELECT user_id FROM bots) AND id NOT IN (SELECT user_id FROM fed_accounts) AND id NOT LIKE 'fedfed%'";
	const row = await env.DB.prepare(`SELECT COALESCE(SUM(last_action_ts > ?), 0) online, COALESCE(SUM(state IN ('searching', 'fed_pending')), 0) searching FROM users WHERE (last_action_ts > ? OR state IN ('searching', 'fed_pending')) AND ${local}`)
		.bind(now - 10 * 60 * 1000, now - 10 * 60 * 1000)
		.first();
	return { online: row?.online || 0, searching: row?.searching || 0 };
}

/** One more message was sent here. Counted by the hour (numbers only), for the network stats. */
export async function recordMessage(env, now = Date.now()) {
	await env.DB.prepare("INSERT INTO economy_logs (date, type, amount) VALUES (?, 'msgs', 1) ON CONFLICT(date, type) DO UPDATE SET amount = amount + 1")
		.bind(hour(now))
		.run()
		.catch((e) => console.error('[MSG-STAT]', e?.message || e));
}

/** Messages sent here since a moment, from the hourly buckets. */
async function msgsSince(env, sinceMs) {
	const row = await env.DB.prepare("SELECT COALESCE(SUM(amount), 0) n FROM economy_logs WHERE type = 'msgs' AND date >= ?").bind(hour(sinceMs)).first();
	return row?.n || 0;
}

/** This server's own numbers: who's about, how many accounts, how many messages lately. */
export async function localStats(env, now = Date.now()) {
	const here = await hereNow(env, now);
	const activeSince = (ms) => env.DB.prepare(`SELECT COUNT(*) n FROM users WHERE last_action_ts > ? AND ${LOCAL_USERS}`).bind(ms).first().then((r) => r?.n || 0);
	const [active24h, active7d, active30d] = await Promise.all([activeSince(now - DAY_MS), activeSince(now - 7 * DAY_MS), activeSince(now - 30 * DAY_MS)]);
	const pop = await env.DB
		.prepare(
			`SELECT COALESCE(SUM(account_status = 'registered'), 0) registered, COALESCE(SUM(account_status = 'guest'), 0) guests, COUNT(*) users
			 FROM users WHERE ${LIVE_USERS}`,
		)
		.first();
	const newSince = (ms) => env.DB.prepare(`SELECT COUNT(*) n FROM users WHERE created_at > ? AND ${LIVE_USERS}`).bind(ms).first().then((r) => r?.n || 0);
	const [new24h, new7d, new30d] = await Promise.all([newSince(now - DAY_MS), newSince(now - 7 * DAY_MS), newSince(now - 30 * DAY_MS)]);
	const [h1, h24, d7, d30] = await Promise.all([msgsSince(env, now - HOUR_MS), msgsSince(env, now - DAY_MS), msgsSince(env, now - 7 * DAY_MS), msgsSince(env, now - 30 * DAY_MS)]);
	const mt = await env.DB.prepare(`SELECT COALESCE(SUM(msg_sent), 0) n FROM users WHERE ${LOCAL_USERS}`).first();
	return {
		...here,
		active24h,
		active7d,
		active30d,
		users: pop?.users || 0,
		registered: pop?.registered || 0,
		guests: pop?.guests || 0,
		new24h,
		new7d,
		new30d,
		msgs: { h1, h24, d7, d30 },
		msgsTotal: mt?.n || 0, // all-time, from the per-user counter (has history; the hourly buckets don't)
	};
}

/** Keep the hourly message buckets from growing without bound (lazy; runs on an admin view). */
async function pruneMsgs(env, now) {
	await env.DB.prepare("DELETE FROM economy_logs WHERE type = 'msgs' AND date < ?").bind(hour(now - 45 * DAY_MS)).run().catch(() => {});
}

/** For the admin panel: the whole network now and lately, plus a per-instance breakdown. */
export async function networkStats(env, now = Date.now()) {
	const [here, others] = await Promise.all([localStats(env, now), serverDirectory(env)]);
	const up = others.filter((s) => s.reachable);
	const sum = (k) => up.reduce((n, s) => n + (s[k] || 0), 0);

	// Cross-server activity (this server's own daily tallies).
	const { results } = await env.DB.prepare("SELECT date, type, amount FROM economy_logs WHERE date > ? AND type IN ('fed_match', 'fed_visit_in', 'fed_visit_out')").bind(day(now - 7 * DAY_MS)).all();
	const days = Array.from({ length: 7 }, (_, i) => day(now - (6 - i) * DAY_MS));
	const of = (type) => days.map((d) => (results || []).find((r) => r.date === d && r.type === type)?.amount || 0);
	const total = (list) => list.reduce((a, b) => a + b, 0);
	const matches = of('fed_match');

	// Message series for this server: last 24 hours by the hour, last 30 days by the day.
	const { results: msgRows } = await env.DB.prepare("SELECT date, amount FROM economy_logs WHERE type = 'msgs' AND date >= ?").bind(hour(now - 30 * DAY_MS)).all();
	const msgAt = new Map((msgRows || []).map((r) => [r.date, r.amount]));
	const hours = Array.from({ length: 24 }, (_, i) => hour(now - (23 - i) * HOUR_MS));
	const msgsHourly = hours.map((t) => ({ t, n: msgAt.get(t) || 0 }));
	const days30 = Array.from({ length: 30 }, (_, i) => day(now - (29 - i) * DAY_MS));
	const msgsDaily = days30.map((date) => {
		let n = 0;
		for (const [k, v] of msgAt) if (k.startsWith(date)) n += v;
		return { date, n };
	});

	// User growth for this server: new accounts per day (from created_at, which has full history),
	// plus a running total. Baseline = everyone created before the 30-day window. We bucket the
	// timestamps in JS with the same day() helper as the x-axis, so no SQL date function is needed
	// (keeps D1 and the Node adapter in lockstep; a strftime format mismatch would zero every day).
	const { results: newRows } = await env.DB.prepare(`SELECT created_at FROM users WHERE created_at > ? AND ${LIVE_USERS}`).bind(now - 30 * DAY_MS).all();
	const baseRow = await env.DB.prepare(`SELECT COUNT(*) n FROM users WHERE created_at > 0 AND created_at <= ? AND ${LIVE_USERS}`).bind(now - 30 * DAY_MS).first();
	const newAt = new Map();
	for (const r of newRows || []) {
		const d = day(r.created_at);
		newAt.set(d, (newAt.get(d) || 0) + 1);
	}
	let cum = baseRow?.n || 0;
	const userGrowth = days30.map((date) => {
		const added = newAt.get(date) || 0;
		cum += added;
		return { date, new: added, total: cum };
	});
	const firstMsg = await env.DB.prepare("SELECT MIN(date) d FROM economy_logs WHERE type = 'msgs'").first();
	await pruneMsgs(env, now);

	// Per-instance rows: this server first, then reachable peers, then the unreachable.
	const { brand } = await import('../../config/brand.js');
	const { getLobbyIds } = await import('../../config/lobbies.js');
	const { nsfwAllowed } = await import('../../config/instance.js');
	const b = brand(env);
	const row = (s) => ({
		name: s.name,
		url: s.url,
		title: s.title,
		here: s.here,
		reachable: s.reachable,
		online: s.online,
		active24h: s.active24h,
		msgs24h: s.msgs24h ?? s.msgs?.h24 ?? null,
		msgsTotal: s.msgsTotal ?? null,
		users: s.users ?? null,
		registered: s.registered,
		new7d: s.new7d ?? null,
		rooms: s.rooms,
		nsfw: s.nsfw,
	});
	const self = { name: serverName(env), url: (env.WEBAPP_URL || ownUrl(env) || '').replace(/\/$/, ''), title: b.name, here: true, reachable: true, ...here, rooms: getLobbyIds().filter((id) => !/jail/.test(id)).length, nsfw: nsfwAllowed() };
	const instances = [row(self), ...up.map((s) => row({ ...s, here: false })), ...others.filter((s) => !s.reachable).map((s) => row({ ...s, here: false }))];

	return {
		here,
		self: { name: self.name, url: self.url },
		servers: up.length, // legacy: count of other servers
		online: here.online + sum('online'), // legacy network totals
		searching: here.searching + sum('searching'),
		week: { matches: total(matches), visitsIn: total(of('fed_visit_in')), visitsOut: total(of('fed_visit_out')) },
		days: days.map((date, i) => ({ date, matches: matches[i] })),
		totals: {
			servers: up.length + 1,
			online: here.online + sum('online'),
			searching: here.searching + sum('searching'),
			active24h: here.active24h + sum('active24h'),
			active7d: here.active7d + sum('active7d'),
			users: here.users + sum('users'),
			registered: here.registered + sum('registered'),
			new7d: here.new7d + sum('new7d'),
			msgs24h: here.msgs.h24 + sum('msgs24h'),
			msgs7d: here.msgs.d7 + sum('msgs7d'),
			msgsTotal: here.msgsTotal + sum('msgsTotal'),
		},
		instances,
		msgsSince: firstMsg?.d || null, // when the hourly message counter started (its windows fill from here)
		series: { msgsHourly, msgsDaily, matchesDaily: days.map((date, i) => ({ date, n: matches[i] })), userGrowth },
		cross: { matches7d: total(matches), visitsIn7d: total(of('fed_visit_in')), visitsOut7d: total(of('fed_visit_out')) },
	};
}

// --- directory ----------------------------------------------------------------------

/** What this server says about itself to people choosing one (also in GET /server). */
export async function selfDescription(env) {
	const { brand } = await import('../../config/brand.js');
	const { getLobbyIds } = await import('../../config/lobbies.js');
	const { nsfwAllowed } = await import('../../config/instance.js');
	const b = brand(env);
	const s = await localStats(env);
	return {
		title: b.name,
		description: b.tagline,
		topic: b.topic,
		languages: b.languages,
		online: s.online,
		searching: s.searching,
		active24h: s.active24h,
		active7d: s.active7d,
		users: s.users,
		registered: s.registered,
		new24h: s.new24h,
		new7d: s.new7d,
		msgs24h: s.msgs.h24,
		msgs7d: s.msgs.d7,
		msgsTotal: s.msgsTotal,
		rooms: getLobbyIds().filter((id) => !/jail/.test(id)).length,
		nsfw: nsfwAllowed(),
		listed: isListed(env),
	};
}

/** Connected to the open network (not a private group of servers)? */
export const inNetwork = (env) => env.FEDERATION !== 'off' && federationMode(env) === 'open';

export const isListed = (env) => federationMode(env) === 'open' && instanceSettings().federation?.listed !== false;

/** GET /api/network/directory: open servers that agreed to be listed, this one included. Public. */
export async function publicDirectory(env) {
	if (env.FEDERATION === 'off' || federationMode(env) !== 'open') return { servers: [] };
	const others = (await serverDirectory(env)).filter((s) => s.reachable && s.listed && !s.hidden);
	const servers = others.map(({ name, url, title, description, topic, languages, online, rooms, nsfw }) => ({ name, url, title, description, topic, languages, online, rooms, nsfw, here: false }));
	const url = ownUrl(env);
	if (url && isListed(env)) {
		const { title, description, topic, languages, online, rooms, nsfw } = await selfDescription(env);
		servers.unshift({ name: serverName(env), url: (env.WEBAPP_URL || url).replace(/\/$/, ''), title, description, topic, languages, online, rooms, nsfw, here: true });
	}
	return { servers: servers.sort((a, b) => (b.online || 0) - (a.online || 0) || a.name.localeCompare(b.name)) };
}

// --- how matching uses the network --------------------------------------------------

export const NETWORK_WAIT_MS = 20 * 1000;

/** network: 'now' (own members first, then others at once), 'wait' (others after 20 s) or 'off'. */
export function matchingRules() {
	const m = instanceSettings().matching || {};
	return { network: ['wait', 'off'].includes(m.network) ? m.network : 'now', languages: Array.isArray(m.languages) ? m.languages : [] };
}

/** May someone here be matched with this person from another server? */
export function networkMatchAllowed(remote) {
	const { network, languages } = matchingRules();
	return network !== 'off' && (!languages.length || languages.includes(String(remote?.botLang || '').slice(0, 2)));
}

// --- shared blocklists --------------------------------------------------------------

/** GET /blocklist (signed): the servers blocked here by hand, when the admin shares them. */
export async function sharedBlocks(env) {
	if (!instanceSettings().federation?.shareBlocks) return [];
	const { results } = await env.DB.prepare("SELECT name, block_reason FROM fed_peers WHERE status = 'blocked' AND blocked_by IS NULL ORDER BY name LIMIT 500").all();
	return (results || []).map((r) => ({ name: r.name, reason: r.block_reason || null }));
}

export const followedBlocklists = () => instanceSettings().federation?.followBlocks || [];

async function lift(env, row) {
	// Only known from the list: forget it. Otherwise it's as before.
	if (!row.public_key) await env.DB.prepare('DELETE FROM fed_peers WHERE name = ?').bind(row.name).run();
	else await env.DB.prepare("UPDATE fed_peers SET status = 'approved', blocked_by = NULL, block_reason = NULL WHERE name = ?").bind(row.name).run();
}

/**
 * Applies the blocklists this server follows, and lifts what they no longer contain.
 * A list never touches a server the admin added or blocked themselves, or one whose
 * list we follow. A list that can't be fetched right now stays as it was.
 */
export async function syncBlocklists(env) {
	const followed = followedBlocklists();
	const peers = new Map((await activePeers(env)).map((p) => [p.name, p]));
	const self = serverName(env).toLowerCase();
	const { results: current } = await env.DB.prepare('SELECT name, public_key, blocked_by FROM fed_peers WHERE blocked_by IS NOT NULL').all();
	for (const row of current || []) if (!followed.includes(row.blocked_by)) await lift(env, row);

	for (const from of followed) {
		const peer = peers.get(from);
		if (!peer || !(await supports(env, peer.url, 'blocklist'))) continue;
		const { status, data } = await signedFetch(env, 'GET', `${peer.url}/api/federation/v1/blocklist`);
		if (status !== 200 || !Array.isArray(data.servers)) continue;
		const { cleanText } = await import('./limits.js');
		const listed = new Map(
			data.servers
				.filter((s) => typeof s?.name === 'string' && /^[a-z0-9.:[\]-]{1,100}$/.test(s.name))
				.slice(0, 500)
				.map((s) => [s.name, cleanText(s.reason, 200) || null]),
		);
		for (const row of current || []) if (row.blocked_by === from && !listed.has(row.name)) await lift(env, row);
		for (const [name, reason] of listed) {
			if (name === self || followed.includes(name)) continue;
			await env.DB.prepare(
				`INSERT INTO fed_peers (name, public_key, status, created_at, source, blocked_by, block_reason) VALUES (?, '', 'blocked', ?, 'inbound', ?, ?)
				 ON CONFLICT(name) DO UPDATE SET status = 'blocked', blocked_by = excluded.blocked_by, block_reason = excluded.block_reason
				 WHERE fed_peers.source != 'manual' AND (fed_peers.status != 'blocked' OR fed_peers.blocked_by = excluded.blocked_by)`,
			)
				.bind(name, Date.now(), from, reason)
				.run();
		}
	}
}
