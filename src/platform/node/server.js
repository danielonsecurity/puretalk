// src/platform/node/server.js
//
// Runs PureTalk as a plain Node process (VPS, Docker, a Raspberry Pi), with the
// same code as the Cloudflare Worker:
//
//   SQL        node:sqlite file          (DATABASE_PATH, default ./data/puretalk.db)
//   Media      folder or any S3 store    (MEDIA_DIR, default ./data/media; or S3_*)
//   Realtime   in-process socket hub     (one process; see docs/SELF_HOSTING.md)
//   Telegram   long polling or webhook   (TELEGRAM_MODE=polling|webhook|off)
//   Cron       a 60 s timer
//
// Start with:  npm run start:node    (reads .env if present)

import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { existsSync, readFileSync, mkdirSync, writeFileSync, accessSync, statSync, constants } from 'node:fs';
import { join, resolve, extname, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

import { D1Sqlite } from './d1-sqlite.js';
import { createFsBucket } from './bucket.js';
import { SOCKET_PROTOCOL, socketToken } from '../../lib/socket-token.js';
import { migrate } from './migrate.js';
import { setRealtimeDriver, createMemoryHub } from '../realtime.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const DISCONNECT_GRACE_MS = 15000;
const HEARTBEAT_MS = 30000;
const MAX_BODY_BYTES = 55 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function loadDotEnv(file) {
	if (!existsSync(file)) return;
	for (const line of readFileSync(file, 'utf8').split('\n')) {
		const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
		if (!m || m[1] in process.env) continue;
		process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
	}
}

export function buildEnv(vars = process.env) {
	const env = { ...vars };
	if (!env.BOT_TOKEN) console.warn('[CONFIG] BOT_TOKEN is not set: Telegram is disabled, web only.');
	if (!env.PUBLIC_BASE_URL) {
		env.PUBLIC_BASE_URL = `http://localhost:${env.PORT || 8787}`;
		console.warn(`[CONFIG] PUBLIC_BASE_URL is not set; using ${env.PUBLIC_BASE_URL} in links and media URLs.`);
	}

	const dbPath = env.DATABASE_PATH || join(ROOT, 'data/puretalk.db');
	// The database folder and the media folder must be writable (in Docker, deploy/entrypoint.sh sees to it).
	for (const dir of [dirname(dbPath), ...((env.S3_ACCESS_KEY_ID || env.R2_ACCESS_KEY_ID) && (env.S3_ENDPOINT || env.R2_ACCOUNT_ID) ? [] : [env.MEDIA_DIR || join(ROOT, 'data/media')])]) {
		try {
			mkdirSync(dir, { recursive: true });
			accessSync(dir, constants.W_OK);
		} catch (e) {
			const uid = process.getuid?.();
			console.error(`[CONFIG] ${dir} isn't writable by this process (uid ${uid ?? '?'}): ${e.code || e.message}.`);
			console.error(`[CONFIG] Fix it with: sudo chown -R ${uid ?? 1000}:${uid ?? 1000} ${dir}`);
			process.exit(1);
		}
	}
	try {
		env.DB = new D1Sqlite(dbPath);
	} catch (e) {
		const uid = process.getuid?.();
		console.error(`[CONFIG] Cannot open the database at ${dbPath}: ${e.message}.`);
		// Say exactly which file is in the way.
		for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, dirname(dbPath)]) {
			try {
				const st = statSync(f);
				let writable = true;
				try {
					accessSync(f, constants.W_OK);
				} catch {
					writable = false;
				}
				console.error(`[CONFIG]   ${f}: owner uid ${st.uid}, mode ${(st.mode & 0o777).toString(8)}${writable ? '' : '  <- not writable by this process'}`);
			} catch {
				/* doesn't exist */
			}
		}
		console.error(`[CONFIG] Fix: sudo chown -R ${uid ?? 1000}:${uid ?? 1000} ${dirname(dbPath)}  (in Docker, restarting the container does it).`);
		console.error('[CONFIG] On a network or FUSE share (NFS, SMB, some NAS user shares), SQLite may not work: put the data folder on a local disk.');
		process.exit(1);
	}
	migrate(env.DB, ROOT);
	if (!env.MEDIA_SIGNING_KEY && !env.BOT_TOKEN) {
		// Web-only instance: sign media URLs with a random key kept in the database.
		const raw = env.DB._raw;
		let row = raw.prepare("SELECT value FROM kv_store WHERE key = 'media_signing_key'").get();
		if (!row) {
			const value = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
			raw.prepare("INSERT INTO kv_store (key, value, updated_at) VALUES ('media_signing_key', ?, ?)").run(value, Date.now());
			row = { value };
		}
		env.MEDIA_SIGNING_KEY = row.value;
	}
	const hasS3 = (env.S3_ACCESS_KEY_ID || env.R2_ACCESS_KEY_ID) && (env.S3_ENDPOINT || env.R2_ACCOUNT_ID);
	if (!hasS3) env.MEDIA_BUCKET = createFsBucket(env.MEDIA_DIR || join(ROOT, 'data/media'));
	return env;
}

// ---------------------------------------------------------------------------
// Background work (ctx.waitUntil)
// ---------------------------------------------------------------------------

const inflight = new Set();
function track(p) {
	const task = Promise.resolve(p)
		.catch((e) => console.error('[WAITUNTIL]', e?.stack || e))
		.finally(() => inflight.delete(task));
	inflight.add(task);
	return task;
}
const ctx = { waitUntil: track, passThroughOnException() {} };

// ---------------------------------------------------------------------------
// HTTP <-> Fetch API
// ---------------------------------------------------------------------------

/**
 * TRUST_PROXY: how many proxies of yours are in front. Each adds the address it was
 * called from at the end of X-Forwarded-For; what comes before those, the visitor wrote.
 */
export function clientIp(req, env) {
	if (env.TRUST_PROXY) {
		const fwd = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
		if (fwd.length) return fwd[Math.max(0, fwd.length - (Number(env.TRUST_PROXY) || 1))];
		if (req.headers['x-real-ip']) return String(req.headers['x-real-ip']);
	}
	return req.socket.remoteAddress || '127.0.0.1';
}

async function readBody(req) {
	const chunks = [];
	let size = 0;
	for await (const c of req) {
		size += c.length;
		if (size > MAX_BODY_BYTES) throw Object.assign(new Error('body too large'), { status: 413 });
		chunks.push(c);
	}
	return Buffer.concat(chunks);
}

async function toRequest(req, env) {
	const proto = env.TRUST_PROXY && req.headers['x-forwarded-proto'] ? String(req.headers['x-forwarded-proto']).split(',')[0] : 'http';
	const url = `${proto}://${req.headers.host || 'localhost'}${req.url}`;
	const headers = new Headers();
	for (const [k, v] of Object.entries(req.headers)) {
		if (v === undefined) continue;
		headers.set(k, Array.isArray(v) ? v.join(', ') : v);
	}
	// The app reads the client IP from CF-Connecting-IP; never trust one sent by the client.
	headers.set('CF-Connecting-IP', clientIp(req, env));
	const method = req.method || 'GET';
	const body = method === 'GET' || method === 'HEAD' ? undefined : await readBody(req);
	return new Request(url, { method, headers, body });
}

async function sendResponse(res, response) {
	const headers = {};
	response.headers.forEach((v, k) => {
		headers[k] = v;
	});
	res.writeHead(response.status, headers);
	if (!response.body) return res.end();
	for await (const chunk of response.body) res.write(chunk);
	res.end();
}

// ---------------------------------------------------------------------------
// Static web app (optional): WEBAPP_DIR=../puretalk-webapp/dist
// ---------------------------------------------------------------------------

const MIME = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.webp': 'image/webp',
	'.ico': 'image/x-icon',
	'.woff2': 'font/woff2',
	'.webmanifest': 'application/manifest+json',
};

async function serveStatic(dir, pathname, res) {
	const root = resolve(dir);
	let file = normalize(join(root, decodeURIComponent(pathname)));
	if (!file.startsWith(root)) return false;
	try {
		if ((await stat(file)).isDirectory()) file = join(file, 'index.html');
	} catch {
		if (extname(pathname)) return false; // a missing asset is a 404, not the SPA
		file = join(root, 'index.html'); // client-side route
	}
	try {
		const data = await readFile(file);
		const immutable = file.includes(`${root}/assets/`);
		res.writeHead(200, {
			'Content-Type': MIME[extname(file)] || 'application/octet-stream',
			'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
		});
		res.end(data);
		return true;
	} catch {
		return false;
	}
}

// ---------------------------------------------------------------------------
// Telegram long polling (no public HTTPS needed)
// ---------------------------------------------------------------------------

async function pollTelegram(env, processUpdate, signal) {
	const api = (m) => `https://api.telegram.org/bot${env.BOT_TOKEN}/${m}`;
	const info = await fetch(api('getWebhookInfo'))
		.then((r) => r.json())
		.catch(() => null);
	if (info?.result?.url) {
		console.error(
			`[TELEGRAM] This bot has a webhook set (${new URL(info.result.url).host}), so long polling can't receive updates.\n` +
				'           Use TELEGRAM_MODE=webhook, or remove the webhook (deleteWebhook) if this server should take over.',
		);
		return;
	}
	console.log('[TELEGRAM] long polling for updates');
	let offset = 0;
	while (!signal.aborted) {
		try {
			const res = await fetch(api('getUpdates'), {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ offset, timeout: 50 }),
				signal,
			});
			const data = await res.json();
			if (!data.ok) {
				console.error('[TELEGRAM] getUpdates failed:', data.description);
				await new Promise((r) => setTimeout(r, 5000));
				continue;
			}
			for (const update of data.result) {
				offset = update.update_id + 1;
				track(processUpdate(update, env, ctx));
			}
		} catch (e) {
			if (signal.aborted) return;
			console.error('[TELEGRAM] polling error:', e?.message || e);
			await new Promise((r) => setTimeout(r, 3000));
		}
	}
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export async function startServer({ env, port = Number(process.env.PORT || 8787), host = process.env.HOST || undefined } = {}) {
	globalThis.env = env;
	const hub = createMemoryHub();
	setRealtimeDriver(hub.driver);

	const worker = (await import('../../index.js')).default;
	const { sessionUserId } = await import('../../index.js');
	const { processUpdate, runScheduledSequencer } = await import('../../handlers/update.js');
	const { handleWebFrame, buildWebState } = await import('../web/inbound.js');
	const { onWebUserGone } = await import('../web/presence.js');

	// Email: SMTP needs raw sockets, which only the Node server has.
	const { setSmtpDriver, emailProvider, verificationRequired } = await import('../email.js');
	const { sendSmtp } = await import('./smtp.js');
	setSmtpDriver(sendSmtp);
	if (verificationRequired(env) && emailProvider(env) === 'off') {
		console.warn('[CONFIG] No email provider (EMAIL_PROVIDER / RESEND_API_KEY / SMTP_HOST): new accounts cannot verify. Set one up, or EMAIL_VERIFICATION=off.');
	}

	// Federation: this server opens outbound sockets to the instances its users visit.
	const { setFederationLinkDriver, resumeAllVisits } = await import('../federation/home.js');
	const { default: WebSocketClient } = await import('ws');
	// Addresses for servers that have none (RELAY_DOMAIN).
	const { RELAY_PATH, authorizeRelay, createMemoryRelay, setRelayDriver } = await import('../federation/relay.js');
	const relay = createMemoryRelay();
	setRelayDriver(relay);
	const relayWss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
	setFederationLinkDriver((url, token) => new WebSocketClient(url, token ? { headers: { Authorization: `Bearer ${token}` } } : undefined));

	// A Telegram bot connected in the setup wizard comes from the database (webhook mode).
	await (await import('../../config/instance.js')).ensureInstanceSettings(env, { force: true });
	const mode = (env.TELEGRAM_MODE || (env.BOT_TOKEN ? 'polling' : 'off')).toLowerCase();
	const webhookMode = () => (env.TELEGRAM_MODE || mode).toLowerCase() === 'webhook';

	const server = http.createServer(async (req, res) => {
		try {
			const path = (req.url || '/').split('?')[0];
			// For Docker's HEALTHCHECK and uptime monitors: the process is up and the database answers.
			if (path === '/api/health') {
				const ok = await env.DB.prepare('SELECT 1 AS ok').first().then((r) => r?.ok === 1, () => false);
				res.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok }));
				return;
			}
			if (env.WEBAPP_DIR && (req.method === 'GET' || req.method === 'HEAD') && !path.startsWith('/api/')) {
				if (await serveStatic(env.WEBAPP_DIR, path, res)) return;
			}
			if (req.method === 'POST' && !path.startsWith('/api/') && !webhookMode()) {
				res.writeHead(404).end();
				return;
			}
			await sendResponse(res, await worker.fetch(await toRequest(req, env), env, ctx));
		} catch (e) {
			if (!res.headersSent) res.writeHead(e.status || 500);
			res.end();
			if (!e.status) console.error('[HTTP]', e?.stack || e);
		}
	});

	// Web client sockets: same protocol as the Cloudflare UserHub.
	const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, handleProtocols: (offered) => (offered.has(SOCKET_PROTOCOL) ? SOCKET_PROTOCOL : false) });
	const goneTimers = new Map();

	server.on('upgrade', async (req, socket, head) => {
		const url = new URL(req.url || '/', 'http://localhost');
		if (url.pathname === RELAY_PATH) {
			const { label, error } = await authorizeRelay(await toRequest(req, env), env).catch(() => ({ error: new Response(null, { status: 500 }) }));
			if (error) {
				const body = await error.text();
				socket.write(`HTTP/1.1 ${error.status} Refused\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
				return socket.destroy();
			}
			return relayWss.handleUpgrade(req, socket, head, (ws) => {
				ws.isAlive = true;
				ws.on('pong', () => (ws.isAlive = true));
				ws.on('error', () => {});
				const link = relay.add(label, ws);
				ws.on('message', (raw) => {
					ws.isAlive = true;
					const text = raw.toString();
					if (text === '{"type":"ping"}') ws.send('{"type":"pong"}');
					else link.message(text);
				});
				ws.on('close', () => {
					relay.remove(label, ws);
					link.closed();
				});
			});
		}
		if (url.pathname !== '/api/ws') return socket.destroy();
		const userId = await sessionUserId(env, socketToken(req.headers['sec-websocket-protocol'], req.headers.authorization, url)).catch(() => null);
		if (!userId) {
			socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
			return socket.destroy();
		}
		wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, userId));
	});

	wss.on('connection', async (ws, userId) => {
		clearTimeout(goneTimers.get(userId));
		goneTimers.delete(userId);
		ws.isAlive = true;
		ws.userId = userId;
		ws.on('pong', () => (ws.isAlive = true));
		let ended = false; // its session is over (session_terminated)
		const sink = {
			send: (s) => ws.readyState === ws.OPEN && ws.send(s),
			close: () => {
				ended = true;
				ws.close(4003, 'session ended');
				setTimeout(() => ws.terminate(), 2000).unref();
			},
		};
		hub.add(userId, sink);

		let queue = Promise.resolve(); // frames from one socket are handled in order
		ws.on('message', (raw) => {
			ws.isAlive = true;
			queue = queue.then(async () => {
				if (ended) return;
				let frame;
				try {
					frame = JSON.parse(raw.toString());
				} catch {
					return;
				}
				await handleWebFrame(env, userId, frame, ctx, (ev) => sink.send(JSON.stringify(ev))).catch((e) =>
					console.error('[WS-FRAME]', e?.stack || e),
				);
			});
		});
		ws.on('close', () => {
			hub.remove(userId, sink);
			if (hub.count(userId) > 0) return;
			goneTimers.set(
				userId,
				setTimeout(() => {
					goneTimers.delete(userId);
					if (hub.count(userId) === 0) track(onWebUserGone(env, userId));
				}, DISCONNECT_GRACE_MS),
			);
		});

		sink.send(JSON.stringify(await buildWebState(env, userId)));
	});

	// Drop sockets whose browser vanished without closing them (sleeping phone, lost network).
	// A bot whose socket still answers is running (platform/bots, noteBotAlive).
	const { noteBotAlive } = await import('../bots/index.js');
	const heartbeat = setInterval(() => {
		for (const ws of wss.clients) {
			if (!ws.isAlive) {
				ws.terminate();
				continue;
			}
			track(noteBotAlive(env, ws.userId).catch(() => {}));
			ws.isAlive = false;
			ws.ping();
		}
		for (const ws of relayWss.clients) {
			if (!ws.isAlive) ws.terminate();
			else {
				ws.isAlive = false;
				ws.ping();
			}
		}
	}, HEARTBEAT_MS);

	let cronRunning = false;
	const cron = setInterval(async () => {
		if (cronRunning) return;
		cronRunning = true;
		try {
			await runScheduledSequencer(env, env.BOT_TOKEN);
		} catch (e) {
			console.error('[CRON]', e?.stack || e);
		} finally {
			cronRunning = false;
		}
	}, 60000);

	const abort = new AbortController();
	await new Promise((r) => server.listen(port, host, r));
	console.log(`[PURETALK] listening on port ${server.address().port} (telegram: ${mode})`);
	if (mode === 'polling') pollTelegram(env, processUpdate, abort.signal);
	track(resumeAllVisits(env));
	if (env.RUN_CRON_ON_START !== '0') track(runScheduledSequencer(env, env.BOT_TOKEN)); // bots, sweepers: don't wait a minute

	return {
		server,
		hub,
		port: server.address().port,
		async close() {
			abort.abort();
			clearInterval(heartbeat);
			clearInterval(cron);
			for (const t of goneTimers.values()) clearTimeout(t);
			for (const ws of [...wss.clients, ...relayWss.clients]) ws.terminate();
			setRelayDriver(null);
			await new Promise((r) => server.close(r));
			await Promise.allSettled([...inflight]);
			setRealtimeDriver(null);
			setFederationLinkDriver(null);
		},
	};
}

/** BOT_RUNNER_DIR: a folder the bots container reads too; the secret they share is made there (bots/store.js). */
export function shareRunnerToken(env) {
	if (env.BOT_RUNNER_TOKEN || !env.BOT_RUNNER_DIR) return;
	const file = join(env.BOT_RUNNER_DIR, 'token');
	mkdirSync(env.BOT_RUNNER_DIR, { recursive: true });
	if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600 });
	env.BOT_RUNNER_TOKEN = readFileSync(file, 'utf8').trim();
}

// Run directly: node --experimental-sqlite src/platform/node/server.js
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	loadDotEnv(join(process.cwd(), '.env'));
	if (process.env.OUTGOING_PUBLIC_ONLY === '1') (await import('./public-only.js')).onlyPublicConnections();
	const env = buildEnv();
	shareRunnerToken(env);
	const app = await startServer({ env });
	const stop = async () => {
		console.log('[PURETALK] shutting down');
		await app.close();
		env.DB.close();
		process.exit(0);
	};
	process.on('SIGINT', stop);
	process.on('SIGTERM', stop);
}
