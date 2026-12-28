// src/platform/federation/peers.js
//
// Which servers this one federates with, and how it finds them.
//
// A server is identified by its address: its name is the host[:port] of its
// public URL (an IP address works as well as a domain). Before a server is
// trusted, its URL must serve the same name and key (GET /api/federation/v1/server),
// so nobody can speak for another server's name.
//
// Modes (setup wizard / admin panel, default open):
//   open     start from the seed servers (puretalk.chat by default), let any
//            verified server introduce itself, and learn the peers of our peers:
//            A–B and B–C means A–C. The admin can block any of them.
//   private  only servers the admin added (or approved after they asked);
//            nothing is learned from others, and our peers aren't shared.

import { serverKey, serverName } from './keys.js';
import { signedFetch } from './client.js';
import { cleanText } from './limits.js';
import { fedFetch } from './relay.js';
import { PROTOCOL, fetchServerInfo, incompatibility, nameOf, rememberInfo } from './protocol.js';
import { instanceSettings } from '../../config/instance.js';

const MAX_PEERS = 500;
const MAX_PENDING = 50;
const DISCOVER_PER_RUN = 25;
const MAINTENANCE_EVERY_MS = 30 * 60 * 1000;
const SOURCE_RANK = { inbound: 0, discovered: 1, seed: 2, manual: 3 };

export function federationMode(env) {
	// The admin's choice (setup / admin panel), then the environment, then open.
	const mode = instanceSettings().federation?.mode || env.FEDERATION_MODE;
	return mode === 'private' ? 'private' : 'open';
}

/** "example.com", "1.2.3.4:8787", "https://x.org/path" -> an origin, or null. */
export function normalizeUrl(input) {
	let s = String(input || '').trim();
	if (!s) return null;
	if (!/^https?:\/\//i.test(s)) {
		// A bare IP (or localhost) usually has no certificate; a domain should.
		const host = s.split('/')[0];
		const isIp = /^(\d{1,3}\.){3}\d{1,3}(:\d+)?$/.test(host) || /^\[[0-9a-f:]+\](:\d+)?$/i.test(host) || /^localhost(:\d+)?$/i.test(host);
		s = `${isIp ? 'http' : 'https'}://${s}`;
	}
	try {
		const u = new URL(s);
		if (!['http:', 'https:'].includes(u.protocol) || !u.hostname) return null;
		return u.origin;
	} catch {
		return null;
	}
}

export function ownUrl(env) {
	return normalizeUrl(env.PUBLIC_BASE_URL);
}

async function getPeer(env, name) {
	return env.DB.prepare('SELECT * FROM fed_peers WHERE name = ?').bind(name).first();
}

async function savePeer(env, existing, row) {
	if (existing) {
		await env.DB.prepare(
			'UPDATE fed_peers SET url = ?, public_key = ?, status = ?, source = ?, remote_status = ?, verified = ?, last_error = ?, remote_mode = ?, last_seen = ? WHERE name = ?',
		)
			.bind(row.url, row.public_key, row.status, row.source, row.remote_status, row.verified, row.last_error, row.remote_mode || null, Date.now(), row.name)
			.run();
	} else {
		await env.DB.prepare(
			'INSERT INTO fed_peers (name, public_key, status, created_at, last_seen, url, source, remote_status, verified, last_error, remote_mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
		)
			.bind(row.name, row.public_key, row.status, Date.now(), Date.now(), row.url, row.source, row.remote_status, row.verified, row.last_error, row.remote_mode || null)
			.run();
	}
}

/**
 * A known server shows up with a different key (it reinstalled, or lost its
 * database). We trust a server by what its https address serves, so the new key
 * is accepted when that address serves it too; over plain http it never is.
 */
export async function acceptRotatedKey(env, peer, presentedKey) {
	if (!peer?.url?.startsWith('https://')) return false;
	const info = await fetchServerInfo(env, peer.url).catch(() => null);
	// It must be that server's own address, not just any address serving this key.
	if (info?.name !== peer.name || info.key !== presentedKey) return false;
	await env.DB.prepare('UPDATE fed_peers SET public_key = ?, verified = 1, last_error = NULL WHERE name = ?').bind(presentedKey, peer.name).run();
	console.log(`[FEDERATION] ${peer.name} has a new key; its https address confirms it`);
	return true;
}

/**
 * Introduces this server to the one at `url` and records it as a peer.
 * Returns the peer row; throws { error, message } if it isn't a usable server.
 */
export async function introduce(env, url, source = 'manual') {
	url = normalizeUrl(url);
	if (!url) throw { error: 'bad_url', message: 'That is not a server address. Use e.g. chat.example.com or 203.0.113.5:8787.' };
	const info = await fetchServerInfo(env, url);
	const me = await serverKey(env);
	if (info.name === serverName(env).toLowerCase() || info.key === me.publicKey) throw { error: 'self', message: 'That is this server.' };

	const problem = incompatibility(info);
	if (problem) throw { error: 'incompatible', message: problem };

	const existing = await getPeer(env, info.name);
	if (existing && existing.public_key !== info.key && existing.verified && !(url.startsWith('https://') && (await acceptRotatedKey(env, { ...existing, url }, info.key)))) {
		// A pinned server suddenly has a different key, and not over https: refuse until an admin removes the old entry.
		await env.DB.prepare('UPDATE fed_peers SET last_error = ? WHERE name = ?').bind('key changed', info.name).run();
		throw { error: 'key_mismatch', message: `${info.name} has a different key than before. Remove it first if that's expected.` };
	}
	if (!existing && source !== 'manual') {
		const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM fed_peers WHERE public_key != ''").first();
		if (n >= MAX_PEERS) throw { error: 'too_many', message: 'Too many known servers.' };
	}

	let remoteStatus = existing?.remote_status || null;
	let lastError = null;
	const mine = ownUrl(env);
	if (mine && (mine.startsWith('https://') || url.startsWith('http://'))) {
		{
			const { status, data } = await signedFetch(env, 'POST', `${url}/api/federation/v1/hello`, { url: mine });
			if (status === 0) lastError = `hello failed (${data.error})`;
			else if (status === 200) remoteStatus = data.status || 'approved';
			else if (data.error === 'pending_approval') remoteStatus = 'pending';
			else if (data.error === 'blocked') remoteStatus = 'blocked';
			else lastError = data.message || data.error || `HTTP ${status}`;
		}
	} else {
		lastError = 'This server has no public address (PUBLIC_BASE_URL), so others can only be visited, not introduced to.';
	}

	const keepSource = existing && SOURCE_RANK[existing.source] > SOURCE_RANK[source] ? existing.source : source;
	const row = {
		name: info.name,
		url,
		public_key: info.key,
		// Adding it is our approval; a block stays a block.
		status: existing?.status === 'blocked' ? 'blocked' : 'approved',
		source: keepSource,
		remote_status: remoteStatus,
		verified: 1,
		last_error: lastError,
		remote_mode: info.mode === 'private' ? 'private' : 'open',
	};
	await savePeer(env, existing, row);
	await rememberInfo(env, info);
	return row;
}

/** Someone introduced themselves (POST /hello). Returns our status for them. */
export async function acceptHello(env, { name, publicKey }, body) {
	const claimed = normalizeUrl(body?.url);
	// Before anything is looked up or changed: only a server's own address says anything about it.
	if (claimed && nameOf(claimed) !== name) throw { status: 400, error: 'name_mismatch', message: 'X-PT-Server must be the host of url' };
	const existing = await getPeer(env, name);
	if (existing?.status === 'blocked') throw { status: 403, error: 'blocked' };

	const info = claimed ? await fetchServerInfo(env, claimed).catch(() => null) : null;
	if (info && info.key !== publicKey) throw { status: 403, error: 'key_mismatch' };
	if (existing && existing.public_key !== publicKey) {
		// A known name with another key. Its address has to confirm it; for a server that never
		// had a checked address (behind NAT) nothing can, so its admin here removes the old entry.
		const proven = existing.verified ? await acceptRotatedKey(env, { ...existing, url: claimed || existing.url }, publicKey) : !!info;
		if (!proven) throw { status: 403, error: 'key_mismatch' };
	}
	if (info) {
		const problem = incompatibility(info);
		if (problem) throw { status: 400, error: 'incompatible', message: problem };
	}
	const verified = info ? 1 : 0;
	const remoteMode = info ? (info.mode === 'private' ? 'private' : 'open') : existing?.remote_mode || null;

	const auto = (env.FEDERATION_AUTO_APPROVE || '').split(',').map((s) => s.trim());
	const open = federationMode(env) === 'open';
	const status =
		existing?.status === 'approved' || auto.includes('*') || auto.includes(name) || (open && verified) ? 'approved' : existing?.status || 'pending';
	if (!existing) {
		// Nobody can fill the list (or the admin's inbox) with made-up servers.
		const { n, waiting } = await env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(status = 'pending'), 0) AS waiting FROM fed_peers WHERE public_key != ''").first();
		if (n >= MAX_PEERS || (status === 'pending' && waiting >= MAX_PENDING)) throw { status: 429, error: 'too_many_servers' };
	}
	await savePeer(env, existing, {
		name,
		url: claimed || existing?.url || null,
		public_key: publicKey,
		status,
		source: existing?.source || 'inbound',
		remote_status: existing?.remote_status || 'approved',
		verified: verified || existing?.verified || 0,
		last_error: null,
		remote_mode: remoteMode,
	});
	if (info) await rememberInfo(env, info);
	if (status === 'pending' && !existing) await notifyAdminOfPeer(env, name, claimed, publicKey);
	return status;
}

async function notifyAdminOfPeer(env, name, url, publicKey) {
	if (!env.ADMIN_ID || !env.BOT_TOKEN) return;
	const { sendMessageHTML } = await import('../../lib/telegram.js');
	const { esc } = await import('../../lib/utils.js');
	await sendMessageHTML(
		String(env.ADMIN_ID),
		`🌐 <b>Federation request</b>\n\nServer <code>${esc(name)}</code>${url ? ` (${esc(url)})` : ''} wants to federate with this one.\nKey: <code>${esc(publicKey.slice(0, 16))}…</code>\n\nYou can also decide in the admin panel, under Federation.`,
		env.BOT_TOKEN,
		{ reply_markup: { inline_keyboard: [[{ text: '✅ Approve', callback_data: `fedpeer_approve_${name}` }, { text: '🚫 Block', callback_data: `fedpeer_block_${name}` }]] } },
	).catch(() => {});
}

/**
 * Servers we federate with right now: approved by us, accepted by them, with a
 * known address. In private mode, only the ones the admin added or approved.
 */
export async function activePeers(env) {
	const privateOnly = federationMode(env) === 'private' ? "AND source IN ('manual', 'inbound')" : '';
	const { results } = await env.DB.prepare(
		`SELECT name, url, public_key, source, hidden, last_seen, last_offer_at, down_until FROM fed_peers
		 WHERE status = 'approved' AND url IS NOT NULL AND (remote_status IS NULL OR remote_status = 'approved')
		   AND (min_protocol IS NULL OR min_protocol <= ?) ${privateOnly}
		 ORDER BY name`,
	)
		.bind(PROTOCOL)
		.all();
	return results || [];
}

const directoryCache = { at: 0, list: null };
export const forgetDirectory = () => (directoryCache.at = 0);

/**
 * The servers people here can visit, with what each says about itself (people
 * online, rooms, a description). Busiest first; cached for a minute.
 */
export async function serverDirectory(env) {
	if (directoryCache.list && Date.now() - directoryCache.at < 60000) return directoryCache.list;
	const peers = (await activePeers(env)).filter((p) => !(p.down_until > Date.now())).slice(0, 50);
	const list = await Promise.all(
		peers.map(async (p) => {
			const info = await fedFetch(env, `${p.url}/api/federation/v1/server`, { redirect: 'manual', signal: AbortSignal.timeout(2500) })
				.then((r) => (r.ok ? r.json() : null))
				.catch(() => null);
			const count = (n) => (Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), 1e6) : null);
			return {
				name: p.name,
				url: p.url,
				reachable: !!info,
				title: cleanText(info?.title, 40) || p.name,
				description: cleanText(info?.description, 200) || null,
				topic: cleanText(info?.topic, 40) || null,
				languages: Array.isArray(info?.languages) ? info.languages.filter((l) => typeof l === 'string' && /^[a-z]{2,3}$/.test(l)).slice(0, 10) : [],
				online: count(info?.online),
				searching: count(info?.searching),
				active24h: count(info?.active24h),
				active7d: count(info?.active7d),
				users: count(info?.users),
				registered: count(info?.registered),
				new24h: count(info?.new24h),
				new7d: count(info?.new7d),
				msgs24h: count(info?.msgs24h),
				msgs7d: count(info?.msgs7d),
				msgsTotal: count(info?.msgsTotal),
				rooms: count(info?.rooms),
				nsfw: !!info?.nsfw,
				listed: info?.listed !== false && info?.mode !== 'private',
				hidden: !!p.hidden,
				main: p.source === 'seed',
			};
		}),
	);
	list.sort((a, b) => b.reachable - a.reachable || (b.online || 0) - (a.online || 0) || a.name.localeCompare(b.name));
	directoryCache.at = Date.now();
	directoryCache.list = list;
	return list;
}

/** What we tell peers about our network (GET /peers). Nothing in private mode. */
export async function shareablePeers(env, askingName) {
	if (federationMode(env) === 'private') return [];
	const { results } = await env.DB.prepare(
		"SELECT name, url, public_key FROM fed_peers WHERE status = 'approved' AND verified = 1 AND url IS NOT NULL AND name != ? AND (remote_mode IS NULL OR remote_mode != 'private') ORDER BY last_seen DESC LIMIT 200",
	)
		.bind(String(askingName || ''))
		.all();
	return (results || []).map((p) => ({ name: p.name, url: p.url, key: p.public_key }));
}

export function seedUrls(env) {
	const list = (s) =>
		String(s || '')
			.split(',')
			.map(normalizeUrl)
			.filter(Boolean);
	const seeds = env.FEDERATION_SEEDS !== undefined ? list(env.FEDERATION_SEEDS) : ['https://puretalk.chat'];
	return { seeds, manual: list(env.FEDERATION_HOSTS) };
}

/** Learn the peers of our peers (open mode). Returns how many new servers were added. */
export async function discover(env) {
	if (federationMode(env) !== 'open') return 0;
	const known = new Set((await env.DB.prepare('SELECT name FROM fed_peers').all()).results.map((r) => r.name));
	const self = serverName(env).toLowerCase();
	let added = 0;
	for (const peer of await activePeers(env)) {
		if (added >= DISCOVER_PER_RUN) break;
		const { status, data } = await signedFetch(env, 'GET', `${peer.url}/api/federation/v1/peers`);
		if (status !== 200 || !Array.isArray(data.peers)) continue;
		for (const p of data.peers) {
			if (added >= DISCOVER_PER_RUN) break;
			const url = normalizeUrl(p?.url);
			if (!url || known.has(nameOf(url)) || nameOf(url) === self) continue;
			known.add(nameOf(url));
			// Checked directly at its own address, never on the word of the peer that mentioned it.
			await introduce(env, url, 'discovered').then(
				() => added++,
				() => {},
			);
		}
	}
	return added;
}

/** Cron: introduce ourselves to the seeds and configured hosts, then discover. */
export async function federationMaintenance(env, { force = false } = {}) {
	if (env.FEDERATION === 'off') return;
	const { getKV, putKV } = await import('../../lib/kv.js');
	const last = Number(await getKV(env, 'federation_maintenance_at', 0)) || 0;
	if (!force && Date.now() - last < MAINTENANCE_EVERY_MS) return;
	await putKV(env, 'federation_maintenance_at', Date.now());

	const { seeds, manual } = seedUrls(env);
	const targets = [...manual.map((u) => [u, 'manual']), ...(federationMode(env) === 'open' ? seeds.map((u) => [u, 'seed']) : [])];
	for (const [url, source] of targets) {
		const known = await getPeer(env, nameOf(url));
		if (known?.status === 'blocked') continue;
		// Retry while they haven't answered yet; refresh now and then otherwise.
		if (known?.remote_status === 'approved' && known.verified && known.url === url) continue;
		await introduce(env, url, source).catch(() => {});
	}
	await discover(env).catch((e) => console.error('[FEDERATION] discovery:', e?.message || e));
	const { syncBlocklists } = await import('./network.js');
	await syncBlocklists(env).catch((e) => console.error('[FEDERATION] blocklists:', e?.message || e));
}
