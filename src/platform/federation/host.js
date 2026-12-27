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
//   POST /api/federation/v1/friend, /friends/status   friends across servers (friends.js)
//   POST /api/federation/v1/match/test   a test chat, no person involved (testchat.js)
//   GET  /api/federation/v1/relay    WebSocket: an address for a server without one (relay.js)
//   GET  /api/federation/v1/blocklist   signed: servers blocked here, if shared (network.js)

import { MAX_SKEW_MS, serverKey, verifyRequest } from './keys.js';
import { CAPABILITIES, MIN_PROTOCOL, NETWORK, PROTOCOL, once } from './protocol.js';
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
	if (!(await once(env, signer.onceKey, 2 * MAX_SKEW_MS))) throw { status: 401, error: 'replayed' };
	await env.DB.prepare('UPDATE fed_peers SET last_seen = ?, down_until = NULL WHERE name = ?')
		.bind(Date.now(), name)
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
		const { selfDescription } = await import('./network.js');
		const { relayDomain, relayEnabled } = await import('./relay.js');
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
			relay: relayEnabled(env) ? relayDomain(env) : undefined, // gives addresses to servers that have none
			...(await selfDescription(env)), // what people choosing a server see
		});
	}

	if (url.pathname === '/api/federation/v1/blocklist' && request.method === 'GET') {
		try {
			await authorizePeer(env, request, '');
			const { sharedBlocks } = await import('./network.js');
			return json({ servers: await sharedBlocks(env) });
		} catch (e) {
			return json({ error: e?.error || 'internal' }, e?.status || 500);
		}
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
		if (url.pathname === '/api/federation/v1/match/test') {
			const { status, data: out } = await (await import('./testchat.js')).handleTest(env, peer, data);
			return json(out, status);
		}

		if (MATCH[url.pathname]) {
			const m = await import('./match.js');
			const { status, data: out } = await m[MATCH[url.pathname]](env, peer, data);
			return json(out, status);
		}

		if (url.pathname === '/api/federation/v1/friend' || url.pathname === '/api/federation/v1/friends/status') {
			const f = await import('./friends.js');
			const { status, data: out } = await (url.pathname.endsWith('/status') ? f.handleFriendStatus : f.handleFriend)(env, peer, data);
			return json(out, status);
		}

		if (url.pathname === '/api/federation/v1/visit') {
			if (data.user?.bot === true) return json({ error: 'bots_not_accepted' }, 403);
			const guest = await upsertGuest(env, peer, data.user || {});
			await (await import('./network.js')).countNetwork(env, 'visit_in');
			return json({ host: (await serverKey(env)).name, ...guest });
		}

		if (url.pathname === '/api/federation/v1/leave') {
			const row = await env.DB.prepare('SELECT user_id FROM fed_accounts WHERE peer = ? AND remote_user_id = ?')
				.bind(peer, String(data.remote_user_id || ''))
				.first();
			if (row) {
				const { dispatchCallback } = await import('../../handlers/api/dispatch.js');
				const st = await env.DB.prepare('SELECT state FROM users WHERE id = ?').bind(row.user_id).first();
				// In a 1v1 the partner must be told; elsewhere just leave the room / queue.
				await dispatchCallback(env, row.user_id, st?.state === 'in_1v1' ? 'confirm_stop_yes' : 'force_stop', null, { transport: 'internal' }).catch(() => {});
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
