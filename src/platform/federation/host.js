// src/platform/federation/host.js
//
// The host side of a visit: another PureTalk server asks for a guest account
// for one of its users. The guest is an ordinary web user here (so matching,
// lounges and games need nothing special); the visiting server connects to
// /api/ws with the returned token and relays for its user.
//
//   GET  /api/federation/v1/server   who we are (name, url, public key, mode)
//   POST /api/federation/v1/hello    signed: { url } -> { status }   a server introduces itself
//   GET  /api/federation/v1/peers    signed: servers we federate with (open mode only)
//   POST /api/federation/v1/visit    signed: { user } -> { user_id, token }
//   POST /api/federation/v1/leave    signed: { remote_user_id }
//   POST /api/federation/v1/media/<ext>   signed: a file one of its users sends here (media.js)
//   POST /api/federation/v1/match/offer|confirm, /chat/send|end   1-on-1 across servers (match.js)

import { MAX_SKEW_MS, serverKey, verifyRequest } from './keys.js';
import { CAPABILITIES, MIN_PROTOCOL, NETWORK, PROTOCOL, once, refreshInfo } from './protocol.js';
import { limited, readBody, remoteProfile } from './limits.js';
import { saveUser, getUser } from '../../lib/db.js';
import { freshUser } from '../../core/user.js';

const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const json = (data, status = 200) => Response.json(data, { status });

export function federationEnabled(env) {
	return env.FEDERATION !== 'off';
}

/** Is this local account a guest from another server? Returns { peer } or null. */
export async function getFederatedAccount(env, userId) {
	return env.DB.prepare('SELECT peer, remote_user_id FROM fed_accounts WHERE user_id = ?').bind(String(userId)).first().catch(() => null);
}

const REQUESTS_PER_MINUTE = 1200; // from one server
const NEWCOMERS_PER_MINUTE = 30; // introductions, all together: each makes us fetch an address
const MAX_BODY_BYTES = 16 * 1024;
const LEGACY_CHECK_MS = 5 * 60 * 1000;

/**
 * An old-style signature isn't tied to this server: another one may be passing on what
 * it was sent. Refuse it from any server known to sign the new way. (One that went back
 * to an older version is believed when its own https address says so.)
 */
async function checkLegacySignature(env, peer) {
	let signsV2 = !!peer.signs_v2 || String(peer.capabilities || '').includes('"sig2"');
	const reachable = peer.verified && peer.url;
	if (reachable && (!(peer.checked_at > Date.now() - LEGACY_CHECK_MS) || (signsV2 && peer.url.startsWith('https://')))) {
		const info = await refreshInfo(env, peer.url);
		if (info?.capabilities.includes('sig2')) signsV2 = true;
		else if (info && peer.url.startsWith('https://')) signsV2 = false;
	}
	if (signsV2) throw { status: 401, error: 'signature_outdated' };
}

async function authorizePeer(env, request, body) {
	const signer = await verifyRequest(env, request, body);
	const { name, publicKey } = signer;
	const find = () => env.DB.prepare('SELECT * FROM fed_peers WHERE name = ?').bind(name).first();
	let peer = await find();
	if (!peer) {
		// Unknown servers introduce themselves first (POST /hello), which checks their address.
		if (await limited(env, 'fedhello', NEWCOMERS_PER_MINUTE)) throw { status: 429, error: 'slow_down' };
		const { acceptHello } = await import('./peers.js');
		const status = await acceptHello(env, { name, publicKey }, {});
		if (status !== 'approved') throw { status: 403, error: 'pending_approval' };
		peer = await find();
	} else if (peer.public_key !== publicKey) {
		const { acceptRotatedKey } = await import('./peers.js');
		if (!(await acceptRotatedKey(env, peer, publicKey))) throw { status: 403, error: 'key_mismatch' };
	}
	if (peer.status === 'pending') throw { status: 403, error: 'pending_approval' };
	if (peer.status !== 'approved') throw { status: 403, error: 'blocked' };
	if (await limited(env, `fedreq:${name}`, REQUESTS_PER_MINUTE)) throw { status: 429, error: 'slow_down' };
	if (signer.version < 2) await checkLegacySignature(env, peer);
	if (!(await once(env, signer.onceKey, 2 * MAX_SKEW_MS))) throw { status: 401, error: 'replayed' };
	await env.DB.prepare('UPDATE fed_peers SET last_seen = ?, down_until = NULL, signs_v2 = ? WHERE name = ?')
		.bind(Date.now(), signer.version >= 2 ? 1 : 0, name)
		.run();
	return name;
}

/** Admin buttons/commands. Returns true when handled. */
export async function handlePeerAdmin(env, user, data) {
	const m = data.match(/^fedpeer_(approve|block)_(.+)$/);
	if (!m || !user?.isAdmin) return null;
	const status = m[1] === 'approve' ? 'approved' : 'blocked';
	await env.DB.prepare('UPDATE fed_peers SET status = ? WHERE name = ?').bind(status, m[2]).run();
	return `${status === 'approved' ? '✅ Approved' : '🚫 Blocked'} ${m[2]}`;
}

/** Creates or refreshes the local guest account for a remote user. */
async function upsertGuest(env, peer, remote) {
	const r = remoteProfile(remote);
	const remoteId = r.id;
	if (!remoteId) throw { status: 400, error: 'missing_user_id' };

	const existing = await env.DB.prepare('SELECT user_id FROM fed_accounts WHERE peer = ? AND remote_user_id = ?').bind(peer, remoteId).first();
	let user = existing ? await getUser(env, existing.user_id) : null;
	const userId = existing?.user_id || crypto.randomUUID();
	if (!user) {
		user = freshUser();
		user.id = userId;
	}

	// The home server vouches for these; its key signs every request.
	Object.assign(user.profile, {
		nickname: r.nickname || 'Visitor',
		age: r.age || user.profile.age || '18',
		gender: remote.gender === r.gender ? r.gender : user.profile.gender || 'a',
		nsfwEnabled: r.nsfwEnabled,
		ageMin: r.nsfwEnabled ? 18 : user.profile.ageMin || 13,
		botLang: r.botLang,
		setupCompleted: true,
	});
	if (typeof remote.bio === 'string') user.profile.bio = r.bio;
	if (typeof remote.country === 'string') user.profile.country = r.country;
	user.account_status = r.verified ? 'registered' : 'guest';
	await saveUser(env, userId, user);
	await env.DB.prepare('UPDATE users SET account_status = ? WHERE id = ?').bind(user.account_status, userId).run();
	if (!existing) {
		await env.DB.prepare('INSERT INTO fed_accounts (user_id, peer, remote_user_id, created_at) VALUES (?, ?, ?, ?)')
			.bind(userId, peer, remoteId, Date.now())
			.run();
	}

	const token = `fed_${crypto.randomUUID().replace(/-/g, '')}`;
	await env.DB.prepare("DELETE FROM user_sessions WHERE user_id = ? AND session_id LIKE 'fed_%'").bind(userId).run();
	await env.DB.prepare('INSERT INTO user_sessions (session_id, user_id, expires_at, ip_address, user_agent) VALUES (?, ?, ?, ?, ?)')
		.bind(token, userId, Date.now() + TOKEN_TTL_MS, `peer:${peer}`, 'PureTalk federation')
		.run();
	return { user_id: userId, token };
}

export async function handleFederationRequest(request, env) {
	const url = new URL(request.url);
	if (!federationEnabled(env)) return json({ error: 'federation_disabled' }, 404);

	if (url.pathname === '/api/federation/v1/server' && request.method === 'GET') {
		const key = await serverKey(env);
		const { ownUrl, federationMode } = await import('./peers.js');
		// What people choosing a server to visit see (peers.js serverDirectory).
		const now = Date.now();
		const online = await env.DB.prepare('SELECT COUNT(*) n FROM users WHERE last_action_ts > ? AND id NOT IN (SELECT user_id FROM bots)').bind(now - 10 * 60 * 1000).first().catch(() => null);
		const { getLobbyIds } = await import('../../config/lobbies.js');
		return json({
			name: key.name,
			key: key.publicKey,
			url: ownUrl(env),
			mode: federationMode(env),
			network: NETWORK,
			software: 'puretalk',
			protocol: PROTOCOL,
			min_protocol: MIN_PROTOCOL,
			capabilities: CAPABILITIES,
			description: String(env.INSTANCE_DESCRIPTION || '').slice(0, 200) || null,
			online: online?.n || 0,
			rooms: getLobbyIds().length,
			nsfw: (await import('../../config/instance.js')).nsfwAllowed(),
		});
	}

	if (url.pathname === '/api/federation/v1/peers' && request.method === 'GET') {
		try {
			const asking = await authorizePeer(env, request, '');
			const { shareablePeers } = await import('./peers.js');
			return json({ peers: await shareablePeers(env, asking) });
		} catch (e) {
			return json({ error: e?.error || 'internal' }, e?.status || 500);
		}
	}

	if (request.method !== 'POST') return json({ error: 'not_found' }, 404);

	if (url.pathname.startsWith('/api/federation/v1/media/')) {
		try {
			const { receiveMedia } = await import('./media.js');
			const { status, data } = await receiveMedia(env, request, (bytes) => authorizePeer(env, request, bytes));
			return json(data, status);
		} catch (e) {
			if (!e?.status) console.error('[FEDERATION-MEDIA]', e?.message || e);
			return json({ error: e?.error || 'internal' }, e?.status || 500);
		}
	}

	const parse = (text) => {
		try {
			const v = JSON.parse(text || '{}');
			if (v && typeof v === 'object' && !Array.isArray(v)) return v;
		} catch {}
		throw { status: 400, error: 'bad_json' };
	};

	try {
		const body = new TextDecoder().decode(await readBody(request, MAX_BODY_BYTES));
		if (url.pathname === '/api/federation/v1/hello') {
			const { acceptHello } = await import('./peers.js');
			if (await limited(env, 'fedhello', NEWCOMERS_PER_MINUTE)) throw { status: 429, error: 'slow_down' };
			const signer = await verifyRequest(env, request, body);
			const status = await acceptHello(env, signer, parse(body));
			if (status !== 'approved') return json({ error: 'pending_approval', status }, 403);
			return json({ status, name: (await serverKey(env)).name });
		}

		const peer = await authorizePeer(env, request, body);
		const data = parse(body);

		const MATCH = Object.assign(Object.create(null), { '/api/federation/v1/match/offer': 'handleOffer', '/api/federation/v1/match/confirm': 'handleConfirm', '/api/federation/v1/chat/send': 'handleChatSend', '/api/federation/v1/chat/end': 'handleChatEnd', '/api/federation/v1/report': 'handleReport' });
		if (MATCH[url.pathname]) {
			const m = await import('./match.js');
			const { status, data: out } = await m[MATCH[url.pathname]](env, peer, data);
			return json(out, status);
		}

		if (url.pathname === '/api/federation/v1/visit') {
			return json({ host: (await serverKey(env)).name, ...(await upsertGuest(env, peer, data.user || {})) });
		}

		if (url.pathname === '/api/federation/v1/leave') {
			const row = await env.DB.prepare('SELECT user_id FROM fed_accounts WHERE peer = ? AND remote_user_id = ?')
				.bind(peer, String(data.remote_user_id || ''))
				.first();
			if (row) {
				const { dispatchCallback } = await import('../../handlers/api/dispatch.js');
				const st = await env.DB.prepare('SELECT state FROM users WHERE id = ?').bind(row.user_id).first();
				// In a 1v1 the partner must be told; elsewhere just leave the room / queue.
				await dispatchCallback(env, row.user_id, st?.state === 'in_1v1' ? 'confirm_stop_yes' : 'force_stop').catch(() => {});
				await env.DB.prepare("DELETE FROM user_sessions WHERE user_id = ? AND session_id LIKE 'fed_%'").bind(row.user_id).run();
			}
			return json({ ok: true });
		}
		return json({ error: 'not_found' }, 404);
	} catch (e) {
		if (e?.status) return json({ error: e.error, message: e.message }, e.status);
		console.error('[FEDERATION-HOST]', e?.stack || e);
		return json({ error: 'internal' }, 500);
	}
}
