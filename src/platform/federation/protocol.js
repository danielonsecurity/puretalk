// src/platform/federation/protocol.js
//
// What this server speaks, and what the others do. GET /api/federation/v1/server
// carries { protocol, min_protocol, capabilities }. Everything in PROTOCOL.md that isn't
// a capability is there in every server. Check a capability, never a version number,
// before relying on something new.

import { nameFitsKey } from './keyname.js';
import { fedFetch } from './relay.js';

export const NETWORK = 'puretalk';
export const PROTOCOL = 2;
/** The oldest protocol we still talk to. */
export const MIN_PROTOCOL = 2;

export const CAPABILITIES = [
	'media', // takes files at /media/<ext> (media.js)
	'blocklist', // answers GET /blocklist (network.js)
	'friends', // friends across servers: /friend and /friends/status (friends.js)
	'test', // has a test partner: POST /match/test (testchat.js)
];

const TIMEOUT_MS = 8000;
const FRESH_MS = 10 * 60 * 1000;
const UNREACHABLE_MS = 30 * 1000;

export const nameOf = (url) => new URL(url).host.toLowerCase();

/** Follows redirects only within the same host: an address must answer for itself. */
async function fetchSameHost(env, url) {
	for (let hop = 0; hop < 3; hop++) {
		const res = await fedFetch(env, url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'manual' });
		const to = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
		if (!to) return res;
		const next = new URL(to, url);
		if (next.hostname !== new URL(url).hostname) return res;
		url = next.href;
	}
	throw new Error('too many redirects');
}

/** GET <url>/api/federation/v1/server, checked: the server must call itself by its address. */
export async function fetchServerInfo(env, url) {
	let res;
	try {
		res = await fetchSameHost(env, `${url}/api/federation/v1/server`);
	} catch (e) {
		throw { error: 'unreachable', message: `${nameOf(url)} is not reachable (${e?.name || 'network error'})` };
	}
	if (!res.ok) throw { error: 'not_puretalk', message: `${nameOf(url)} answered HTTP ${res.status}: is it a PureTalk server?` };
	const info = (await res.json().catch(() => null)) || {};
	// Any software may speak the protocol; `network` names it.
	if (info.network !== NETWORK || !info.key || !info.name)
		throw { error: 'not_puretalk', message: `${nameOf(url)} is not on the PureTalk network.` };
	if (String(info.name).toLowerCase() !== nameOf(url)) {
		throw { error: 'name_mismatch', message: `${nameOf(url)} calls itself "${info.name}". Its FEDERATION_NAME must match its address.` };
	}
	if (!(await nameFitsKey(nameOf(url), info.key))) throw { error: 'name_mismatch', message: `${nameOf(url)} doesn't have the key its name was made from.` };
	return {
		name: nameOf(url),
		key: info.key,
		mode: info.mode || 'open',
		url,
		protocol: Number(info.protocol) || 1,
		min_protocol: Number(info.min_protocol) || 1,
		capabilities: Array.isArray(info.capabilities) ? info.capabilities.filter((c) => typeof c === 'string' && c.length <= 40).slice(0, 50) : [],
	};
}

/** Why we can't talk to a server that says this about itself, or null. */
export function incompatibility(info) {
	if (info.min_protocol > PROTOCOL) return `${info.name} needs a newer PureTalk than this server runs. Update this server.`;
	if (info.protocol < MIN_PROTOCOL) return `${info.name} runs a PureTalk too old for this server. Its admin has to update it.`;
	return null;
}

const memory = new Map(); // server name -> { info, until }
const refreshing = new Map();

const isFresh = (row) => row?.checked_at > Date.now() - FRESH_MS;
const fromRow = (row) => {
	let capabilities = [];
	try {
		capabilities = JSON.parse(row.capabilities || '[]');
	} catch {}
	return { name: row.name, protocol: row.protocol, min_protocol: row.min_protocol || 1, capabilities };
};

/** Records what a server just said about itself. */
export async function rememberInfo(env, info) {
	memory.set(info.name, { info, until: Date.now() + FRESH_MS });
	await env.DB.prepare('UPDATE fed_peers SET protocol = ?, min_protocol = ?, capabilities = ?, checked_at = ? WHERE name = ?')
		.bind(info.protocol, info.min_protocol, JSON.stringify(info.capabilities), Date.now(), info.name)
		.run();
}

/** Asks the server now. Null when it doesn't answer. */
export function refreshInfo(env, url) {
	const name = nameOf(url);
	if (!refreshing.has(name)) {
		const p = fetchServerInfo(env, url)
			.then(async (info) => {
				await rememberInfo(env, info);
				return info;
			})
			.catch(() => null)
			.finally(() => refreshing.delete(name));
		refreshing.set(name, p);
	}
	return refreshing.get(name);
}

/**
 * What the server at `url` supports: { protocol, min_protocol, capabilities }, or
 * null when unknown. An old answer is used while a new one is fetched.
 */
export async function peerInfo(env, url) {
	const name = nameOf(url);
	const hit = memory.get(name);
	if (hit && hit.until > Date.now()) return hit.info;
	const row = await env.DB.prepare('SELECT name, protocol, min_protocol, capabilities, checked_at FROM fed_peers WHERE name = ?').bind(name).first();
	if (row?.protocol) {
		const info = fromRow(row);
		memory.set(name, { info, until: isFresh(row) ? row.checked_at + FRESH_MS : Date.now() + UNREACHABLE_MS });
		if (!isFresh(row)) {
			const p = refreshInfo(env, url);
			globalThis.ctx?.waitUntil?.(p);
		}
		return info;
	}
	const info = await refreshInfo(env, url);
	if (!info) memory.set(name, { info: null, until: Date.now() + UNREACHABLE_MS });
	return info;
}

export const supports = async (env, url, capability) => !!(await peerInfo(env, url))?.capabilities.includes(capability);

/** For tests: forget what other servers said. */
export const forgetPeerInfo = () => memory.clear();

// --- handled once ---------------------------------------------------------------

/** True the first time `key` is seen, false after that (atomic, for `ttlMs`). */
export async function once(env, key, ttlMs) {
	const r = await env.DB.prepare('INSERT OR IGNORE INTO fed_seen (key, expires_at) VALUES (?, ?)').bind(key, Date.now() + ttlMs).run();
	return (r?.meta?.changes ?? 0) > 0;
}
export const undoOnce = (env, key) => env.DB.prepare('DELETE FROM fed_seen WHERE key = ?').bind(key).run();
