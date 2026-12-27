// src/index.js — Cloudflare Workers entrypoint.
//
// Platform-independent logic lives in handlers/ and platform/; this file only
// wires Cloudflare's fetch/scheduled events and the UserHub Durable Object.

// Exported under the Durable Object class name already deployed (see wrangler.toml).
export { UserHub as LoungeRoom } from './objects/UserHub.js';
export { FederationRelay } from './objects/FederationRelay.js';

import { processUpdate, runScheduledSequencer } from './handlers/update.js';
import { ensureInstanceSettings, nsfwAllowed } from './config/instance.js';
import { socketToken } from './lib/socket-token.js';
import { quietConsole } from './lib/log.js';
import { setFederationLinkProxy } from './platform/federation/home.js';
import { RELAY_PATH, authorizeRelay, handleRelayed } from './platform/federation/relay.js';

quietConsole();

// Visiting another server: a request can't hold a WebSocket, so the visitor's
// own UserHub Durable Object holds the link to the host (objects/UserHub.js).
const hubFor = (env, userId) => env.USER_HUB.get(env.USER_HUB.idFromName(String(userId)));
const hubPost = (env, userId, path, body) =>
	hubFor(env, userId)
		.fetch(`https://hub/fedlink/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
		.then(() => true)
		.catch((e) => (console.error('[FED-PROXY]', e?.message || e), false));
setFederationLinkProxy({
	open: (env, visit, opts) => hubPost(env, visit.user_id, 'open', { visit, opts }),
	send: (env, visit, frame) => hubPost(env, visit.user_id, 'send', { visit, frame }),
	close: (userId) => globalThis.env?.USER_HUB && hubPost(globalThis.env, userId, 'close', { userId }),
});

/** The Android app's own page (puretalk-webapp, android/). Logins are Bearer tokens, never cookies, so an origin gives no rights by itself. */
const APP_ORIGIN = 'https://app.puretalk.invalid';

function corsOrigin(request, env) {
	const origin = request.headers.get('Origin');
	if (!origin) return null;
	const allowed = (env.ALLOWED_ORIGINS || '')
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
	// None set: web apps of other servers may use this one too (their server menu).
	if (allowed.length === 0 || origin === APP_ORIGIN) return origin;
	return allowed.includes(origin) ? origin : null;
}

function withCors(response, origin) {
	if (!origin || response.status === 101) return response;
	const headers = new Headers(response.headers);
	headers.set('Access-Control-Allow-Origin', origin);
	headers.set('Vary', 'Origin');
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** Resolves a web session token to its user id, honouring expiry. */
export async function sessionUserId(env, token) {
	if (!token) return null;
	const row = await env.DB.prepare('SELECT user_id FROM user_sessions WHERE session_id = ? AND expires_at > ?')
		.bind(token, Date.now())
		.first();
	return row ? String(row.user_id) : null;
}

const FED_PROXY_PATHS = new Set([
	'/api/rooms/lobbies',
	'/api/rooms/roster',
	'/api/rooms/join',
	'/api/rooms/leave',
	'/api/rooms/member',
	'/api/matching/enqueue',
	'/api/matching/dequeue',
	'/api/matching/stop',
	'/api/matching/next',
	'/api/media/presign',
]);

async function proxyForVisitor(request, env) {
	const auth = request.headers.get('Authorization') || '';
	const userId = await sessionUserId(env, auth.replace(/^Bearer\s+/i, ''));
	if (!userId) return null;
	const { getVisit } = await import('./platform/federation/home.js');
	const visit = await getVisit(env, userId).catch(() => null);
	if (!visit) return null;
	const url = new URL(request.url);
	const headers = { Authorization: `Bearer ${visit.token}` };
	if (request.headers.get('Content-Type')) headers['Content-Type'] = request.headers.get('Content-Type');
	const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.arrayBuffer();
	const res = await fetch(`${visit.host_url}${url.pathname}${url.search}`, { method: request.method, headers, body, redirect: 'manual' }).catch(() => null);
	if (!res || (res.status >= 300 && res.status < 400)) return Response.json({ error: 'host_unreachable' }, { status: 502 });
	return new Response(res.body, { status: res.status, headers: { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' } }); // never a page from another server on our address
}

/**
 * Bot management for the signed-in user (docs/BOTS.md):
 *   GET /api/bots · POST /api/bots {name} · POST /api/bots/<id>/token · DELETE /api/bots/<id>
 */
async function handleBotsApi(request, env) {
	const auth = request.headers.get('Authorization') || '';
	const userId = await sessionUserId(env, auth.replace(/^Bearer\s+/i, ''));
	if (!userId) return Response.json({ error: 'unauthorized' }, { status: 401 });
	const { getUser } = await import('./lib/db.js');
	const user = await getUser(env, userId);
	if (!user) return Response.json({ error: 'unauthorized' }, { status: 401 });
	const bots = await import('./platform/bots/index.js');
	const parts = new URL(request.url).pathname.split('/').filter(Boolean); // api, bots, id?, token?

	if (parts.length === 2 && request.method === 'GET') return Response.json({ bots: await bots.botsOf(env, userId) });
	if (parts.length === 2 && request.method === 'POST') {
		const body = await request.json().catch(() => ({}));
		const r = await bots.createUserBot(env, user, body.name);
		return Response.json(r.ok ? { id: r.userId, token: r.token } : { error: r.error }, { status: r.ok ? 201 : 400 });
	}
	const botId = parts[2];
	if (!botId || !(await bots.canManageBot(env, user, botId))) return Response.json({ error: 'not_found' }, { status: 404 });
	if (parts[3] === 'token' && request.method === 'POST') {
		await bots.revokeBotTokens(env, botId);
		return Response.json({ id: botId, token: await bots.issueBotToken(env, botId) });
	}
	if (parts.length === 3 && request.method === 'DELETE') return Response.json(await bots.deleteBot(env, user, botId));
	return Response.json({ error: 'not_found' }, { status: 404 });
}

export default {
	async fetch(request, env, ctx) {
		globalThis.env = env;
		globalThis.ctx = ctx;
		await ensureInstanceSettings(env);
		const url = new URL(request.url);
		// An address under our relay belongs to another server: nothing below applies to it.
		if (env.RELAY_DOMAIN) {
			const relayed = await handleRelayed(request, env);
			if (relayed) return relayed;
		}
		const origin = corsOrigin(request, env);

		if (request.method === 'OPTIONS') {
			return new Response(null, {
				status: 204,
				headers: {
					...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
					'Access-Control-Allow-Methods': 'GET, POST, OPTIONS, PUT, DELETE',
					'Access-Control-Allow-Headers': 'Content-Type, Authorization',
					'Access-Control-Max-Age': '86400',
				},
			});
		}

		// Web client socket: authenticated here, then handed to the user's hub.
		if (url.pathname === '/api/ws') {
			if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
				return new Response('Expected Upgrade: websocket', { status: 426 });
			}
			const userId = await sessionUserId(env, socketToken(request.headers.get('Sec-WebSocket-Protocol'), request.headers.get('Authorization'), url));
			if (!userId) return new Response('Unauthorized', { status: 401 });

			const headers = new Headers(request.headers);
			headers.set('X-PureTalk-User', userId);
			headers.delete('Authorization');
			const stub = env.USER_HUB.get(env.USER_HUB.idFromName(userId));
			return stub.fetch(new Request('https://hub/connect', { method: 'GET', headers }));
		}

		// A server without an address of its own connects here (platform/federation/relay.js).
		if (url.pathname === RELAY_PATH) {
			if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('Expected Upgrade: websocket', { status: 426 });
			const { label, error } = await authorizeRelay(request, env);
			if (error) return error;
			return env.FED_RELAY.get(env.FED_RELAY.idFromName(label)).fetch(new Request('https://relay/connect', { headers: { Upgrade: 'websocket' } }));
		}

		if (url.pathname.startsWith('/api/media/put/') && request.method === 'PUT') {
			const { handleSignedPut } = await import('./platform/storage.js');
			return withCors(await handleSignedPut(request, env), origin);
		}
		if (url.pathname.startsWith('/api/media/files/') && request.method === 'GET') {
			const { handleMediaFile } = await import('./platform/storage.js');
			return handleMediaFile(request, env);
		}

		if (url.pathname.startsWith('/api/media/tg/') && request.method === 'GET') {
			const { handleTelegramMediaProxy } = await import('./platform/web/media.js');
			return handleTelegramMediaProxy(request, env);
		}

		if (url.pathname.startsWith('/api/federation/')) {
			const { handleFederationRequest } = await import('./platform/federation/host.js');
			return withCors(await handleFederationRequest(request, env), origin);
		}

		// While a user visits another instance, room and matching endpoints answer from there.
		if (FED_PROXY_PATHS.has(url.pathname)) {
			const proxied = await proxyForVisitor(request, env);
			if (proxied) return withCors(proxied, origin);
		}

		// Public instance facts for the web app (landing pages, links).
		if (url.pathname === '/api/config' && request.method === 'GET') {
			const { serverName } = await import('./platform/federation/keys.js');
			const { brand } = await import('./config/brand.js');
			const { inNetwork } = await import('./platform/federation/network.js');
			const { signupMode } = await import('./config/signups.js');
			const { resetMode } = await import('./core/password-reset.js');
			// google_client_id: public by nature (it's in Google's sign-in button); the web app reads it here,
			// so one prebuilt image works for every server.
			return withCors(
				Response.json({ name: serverName(env), brand: brand(env), network: inNetwork(env), bot_username: env.BOT_USERNAME || null, webapp_url: env.WEBAPP_URL || null, nsfw: nsfwAllowed(), signups: await signupMode(env), password_reset: resetMode(env), google_client_id: env.GOOGLE_CLIENT_ID || null }),
				origin,
			);
		}

		if (url.pathname === '/api/brand/logo' && request.method === 'GET') {
			return withCors(await (await import('./config/brand.js')).logoResponse(env), origin);
		}

		if (url.pathname.startsWith('/api/admin/')) {
			const { handleAdminApi } = await import('./handlers/api/admin.js');
			return withCors(await handleAdminApi(request, env), origin);
		}

		// The container that runs the store's bots (platform/bots/store.js). No CORS: never a browser.
		if (url.pathname === '/api/bot-runner/sync' && request.method === 'POST') return (await import('./platform/bots/store.js')).handleRunnerSync(request, env);

		if (url.pathname === '/api/bots' || url.pathname.startsWith('/api/bots/')) {
			return withCors(await handleBotsApi(request, env), origin);
		}

		// Telegram's webhook can also come to /api/telegram (on Cloudflare only /api/* reaches the
		// Worker; the web app has the rest). Only with a secret, so nobody can post fake updates.
		const telegramPath = url.pathname === '/api/telegram' && request.method === 'POST';
		if (telegramPath && !env.WEBHOOK_SECRET) return new Response('Not Found', { status: 404 });

		if (url.pathname.startsWith('/api/') && !telegramPath) {
			const { handleApiRequest } = await import('./handlers/api/auth.js');
			return withCors(await handleApiRequest(request, env, ctx), origin);
		}

		if (request.method !== 'POST') return new Response('OK');

		// Telegram webhook
		const secretHeader = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
		if (env.WEBHOOK_SECRET && secretHeader !== env.WEBHOOK_SECRET) {
			return new Response('Unauthorized', { status: 403 });
		}

		let payload;
		try {
			payload = await request.json();
		} catch {
			return new Response('OK');
		}

		ctx.waitUntil(processUpdate(payload, env, ctx));
		return new Response('OK');
	},

	async scheduled(event, env, ctx) {
		globalThis.env = env;
		await ensureInstanceSettings(env);
		ctx.waitUntil(runScheduledSequencer(env, env.BOT_TOKEN));
	},
};
