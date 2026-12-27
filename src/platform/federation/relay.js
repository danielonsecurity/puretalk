// src/platform/federation/relay.js
//
// Addresses for servers that have none. A server without a domain, open port or
// tunnel connects out to us with a WebSocket, and is then reachable at
// https://pt-xxxxxxxxxxxxxxxx.<RELAY_DOMAIN>. We pass on requests for that
// address and its answers (docs/PROTOCOL.md, "Relays").
//
//   - The name is made from the server's key, so only the key's owner can take it
//     and every server can check it. Even we can't pass off another key under it.
//   - Requests are signed end to end: we can read them, not change them.
//   - Only federation JSON goes through: no pages, no files. Such an address can't
//     be used for phishing.
//
// Off unless RELAY_DOMAIN is set (docs/DEPLOY.md: it needs a wildcard DNS record).

import { verifyRequest } from './keys.js';
import { keyLabel, isKeyLabel } from './keyname.js';
import { limited, readBody } from './limits.js';
import { once } from './protocol.js';

const API = '/api/federation/v1/';
export const RELAY_PATH = `${API}relay`;
export const ANSWER_MS = 8000;
const MAX_REQUEST = 16 * 1024;
export const MAX_ANSWER = 64 * 1024;
const REQUESTS_PER_MINUTE = 600; // to one relayed server
const CONNECTS_PER_MINUTE = 20; // from one network
const NEW_PER_HOUR = 5; // new addresses from one network
const MAX_SERVERS = 500; // seen in the last day
const DAY_MS = 24 * 60 * 60 * 1000;
const SIGNED = ['x-pt-server', 'x-pt-key', 'x-pt-to', 'x-pt-time', 'x-pt-nonce', 'x-pt-signature-2'];

const json = (data, status = 200) => Response.json(data, { status, headers: { 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'", 'Cache-Control': 'no-store' } });

export const relayDomain = (env) => String(env.RELAY_DOMAIN || '').trim().toLowerCase() || null;

/** 'pt-…' when `host` is an address under our relay, else null. */
export function relayLabel(env, host) {
	const domain = relayDomain(env);
	host = String(host || '').toLowerCase();
	if (!domain || !host.endsWith(`.${domain}`)) return null;
	const label = host.slice(0, -domain.length - 1);
	return isKeyLabel(label) ? label : null;
}

// --- the connection to a relayed server -------------------------------------------

/**
 * One relayed server's connection, whatever holds the socket. send(text) returns false
 * when there is no socket.
 */
export function createLink(send) {
	const waiting = new Map(); // id -> resolve
	let window = 0;
	let count = 0;
	return {
		/** @returns {{status, body} | 'offline' | 'no_answer' | 'slow_down'} */
		request(frame) {
			const minute = Math.floor(Date.now() / 60000);
			if (minute !== window) [window, count] = [minute, 0];
			if (++count > REQUESTS_PER_MINUTE) return Promise.resolve('slow_down');
			const id = crypto.randomUUID();
			return new Promise((resolve) => {
				const done = (r) => {
					clearTimeout(timer);
					waiting.delete(id);
					resolve(r);
				};
				const timer = setTimeout(() => done('no_answer'), ANSWER_MS);
				waiting.set(id, done);
				if (!send(JSON.stringify({ type: 'request', id, ...frame }))) done('offline');
			});
		},
		/** The socket is gone: nobody will answer what's still open. */
		closed() {
			for (const done of [...waiting.values()]) done('offline');
		},
		message(raw) {
			if (typeof raw !== 'string' || raw.length > MAX_ANSWER * 2) return;
			let m;
			try {
				m = JSON.parse(raw);
			} catch {
				return;
			}
			if (m?.type === 'response') waiting.get(m.id)?.({ status: m.status, body: m.body });
		},
	};
}

let driver = null;
/** Node keeps the sockets in this process (createMemoryRelay); Workers in a Durable Object. */
export const setRelayDriver = (d) => (driver = d);

const durable = (env) => ({
	request: async (label, frame) => {
		const res = await env.FED_RELAY.get(env.FED_RELAY.idFromName(label)).fetch('https://relay/request', { method: 'POST', body: JSON.stringify(frame) });
		return res.json();
	},
});
const driverFor = (env) => driver || (env.FED_RELAY ? durable(env) : null);

export const relayEnabled = (env) => !!relayDomain(env) && env.FEDERATION !== 'off' && !!driverFor(env);

export function createMemoryRelay() {
	const links = new Map(); // label -> { link, ws }
	return {
		request: (label, frame) => links.get(label)?.link.request(frame) ?? Promise.resolve('offline'),
		/** ws: { send(text), close(code, reason) }. A newer connection replaces an older one. */
		add(label, ws) {
			links.get(label)?.ws.close(4001, 'replaced');
			const link = createLink((text) => (ws.send(text), true));
			links.set(label, { link, ws });
			return link;
		},
		remove(label, ws) {
			if (links.get(label)?.ws === ws) links.delete(label);
		},
	};
}

/** Does this WebSocket request come from the owner of an address? Returns { label } or { error: Response }. */
export async function authorizeRelay(request, env) {
	try {
		if (!relayEnabled(env)) throw { status: 404, error: 'no_relay' };
		const from = await network(request);
		if (await limited(env, `fedrelay:${from}`, CONNECTS_PER_MINUTE)) throw { status: 429, error: 'slow_down' };
		const signer = await verifyRequest(env, request, '');
		const label = await keyLabel(signer.publicKey);
		if (signer.name !== `${label}.${relayDomain(env)}`) throw { status: 400, error: 'name_mismatch' };
		if (!(await once(env, signer.onceKey, 10 * 60 * 1000))) throw { status: 401, error: 'replayed' };
		if (await isBlocked(env, signer.name)) throw { status: 403, error: 'blocked' };

		const now = Date.now();
		const known = await env.DB.prepare('UPDATE fed_relays SET seen_at = ? WHERE label = ?').bind(now, label).run();
		if (!known?.meta?.changes) {
			if (await limited(env, `fedrelaynew:${from}`, NEW_PER_HOUR, 60 * 60)) throw { status: 429, error: 'too_many_new' };
			const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM fed_relays WHERE seen_at > ?').bind(now - DAY_MS).first();
			if (n >= MAX_SERVERS) throw { status: 503, error: 'full' };
			await env.DB.prepare('INSERT OR IGNORE INTO fed_relays (label, created_at, seen_at) VALUES (?, ?, ?)').bind(label, now, now).run();
		}
		return { label };
	} catch (e) {
		if (!e?.status) console.error('[FED-RELAY]', e?.message || e);
		return { error: json({ error: e?.error || 'internal' }, e?.status || 500) };
	}
}

const isBlocked = async (env, name) => !!(await env.DB.prepare("SELECT 1 FROM fed_peers WHERE name = ? AND status = 'blocked'").bind(name).first());

/** The caller's network (an IPv4 address, an IPv6 /64), hashed: only for counting. */
async function network(request) {
	let ip = (request.headers.get('CF-Connecting-IP') || 'unknown').replace(/^::ffff:/, '');
	if (ip.includes(':')) ip = expand(ip).slice(0, 4).join(':');
	const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip)));
	return [...hash.slice(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function expand(ip) {
	const [a, b] = ip.split('::').map((s) => s.split(':').filter(Boolean));
	return b ? [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b] : a;
}

// --- requests for a relayed server ------------------------------------------------

/** Passes one request on. Always answers JSON, whatever the relayed server sent. */
export async function relayRequest(env, label, { method, path, headers = {}, body = '' }) {
	if (!relayEnabled(env)) return json({ error: 'no_relay' }, 404);
	const rest = path.startsWith(API) ? path.slice(API.length) : '';
	if (!['GET', 'POST'].includes(method) || !/^[a-z]+(\/[a-z]+)?$/.test(rest) || rest === 'relay' || rest.startsWith('media/')) return json({ error: 'not_found' }, 404);
	if (body.length > MAX_REQUEST) return json({ error: 'too_large' }, 413);
	const row = await env.DB.prepare('SELECT seen_at FROM fed_relays WHERE label = ?').bind(label).first();
	if (!row || (await isBlocked(env, `${label}.${relayDomain(env)}`))) return json({ error: 'unknown_server' }, 404);

	const h = new Headers(headers);
	const signed = Object.fromEntries(SIGNED.filter((k) => h.has(k)).map((k) => [k, h.get(k).slice(0, 200)]));
	const answer = await driverFor(env).request(label, { method, path, headers: signed, body });
	if (answer === 'slow_down') return json({ error: 'slow_down' }, 429);
	if (answer === 'offline') return json({ error: 'offline' }, 503);
	if (answer === 'no_answer') return json({ error: 'no_answer' }, 504);
	if (row.seen_at < Date.now() - DAY_MS / 2) await env.DB.prepare('UPDATE fed_relays SET seen_at = ? WHERE label = ?').bind(Date.now(), label).run();

	const { status, body: text } = answer || {};
	const ok = (Number.isInteger(status) && status >= 400 && status <= 599) || status === 200;
	if (!ok || typeof text !== 'string' || text.length > MAX_ANSWER) return json({ error: 'bad_answer' }, 502);
	try {
		return json(JSON.parse(text), status);
	} catch {
		return json({ error: 'bad_answer' }, 502);
	}
}

/** A request from outside for an address under our relay, or null when it's for something else. */
export async function handleRelayed(request, env) {
	const url = new URL(request.url);
	const label = relayLabel(env, url.host);
	if (!label) return null;
	try {
		const body = request.method === 'POST' ? new TextDecoder().decode(await readBody(request, MAX_REQUEST)) : '';
		return await relayRequest(env, label, { method: request.method, path: url.pathname, headers: request.headers, body });
	} catch (e) {
		if (!e?.status) console.error('[FED-RELAY]', e?.message || e);
		return json({ error: e?.error || 'internal' }, e?.status || 500);
	}
}

/**
 * fetch() for another server's address. Ones under our own relay are answered here: a
 * Worker can't fetch its own zone's routes.
 */
export async function fedFetch(env, url, init = {}) {
	const u = new URL(url);
	const label = relayLabel(env, u.host);
	if (!label) return fetch(url, init);
	return relayRequest(env, label, { method: init.method || 'GET', path: u.pathname, headers: init.headers, body: init.body || '' });
}

/** Cron: forget addresses nobody has used for a month. Their owners can take them again. */
export const relayTick = (env, now = Date.now()) => env.DB.prepare('DELETE FROM fed_relays WHERE seen_at < ?').bind(now - 30 * DAY_MS).run();
