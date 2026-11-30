// src/worker.js
//
// One Durable Object runs all the room bots (../personas.mjs: Melissa, Chris,
// Mia, Bob), each with its own WebSocket to PureTalk, bot token and Groq key,
// and GifBot (../gif-bot.mjs). A persona starts once <PREFIX>_BOT_TOKEN and
// <PREFIX>_GROQ_KEY are set; GifBot once GIFBOT_BOT_TOKEN and GIPHY_API_KEY are. The object
// stays in memory while the sockets are open; every minute the cron pokes it, so
// if Cloudflare stopped it (or a bot stopped), it starts again.
// One object for all of them keeps the Durable Object cost the same as for one.

import { preload } from './fs-shim.js';
import { PERSONAS } from '../../personas.mjs';
import { startRoomBot } from '../../room-bot.mjs';
import { GIF_BOTS, startGifBot } from '../../gif-bot.mjs';

// /status: each bot's connection, and recent log lines. (They log on the open
// WebSockets, after any request has ended, so `wrangler tail` rarely shows them.)
const log = [];
function capture(level, args) {
	const line = `${new Date().toISOString().slice(11, 19)} ${level} ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`;
	log.push(line.slice(0, 400));
	if (log.length > 150) log.shift();
}
for (const level of ['log', 'warn', 'error']) {
	const orig = console[level].bind(console);
	console[level] = (...args) => {
		capture(level, args);
		orig(...args);
	};
}

/**
 * A WebSocket that connects through the PURETALK service binding (when set):
 * same API as the platform's.
 */
let binding = null;
class BindingWebSocket {
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSING = 2;
	static CLOSED = 3;
	constructor(url) {
		this.url = url;
		this._listeners = { open: [], message: [], close: [], error: [] };
		this.readyState = 0;
		this.onopen = this.onmessage = this.onclose = this.onerror = null;
		this._connect();
	}
	addEventListener(type, fn) {
		this._listeners[type]?.push(fn);
	}
	removeEventListener(type, fn) {
		const list = this._listeners[type];
		if (list) list.splice(list.indexOf(fn) >>> 0, 1);
	}
	// Each handler (listeners and the on<type> property) runs exactly once per event.
	_fire(type, init = {}) {
		const ev = { type, target: this, ...init };
		for (const fn of [...this._listeners[type]]) fn(ev);
		this[`on${type}`]?.(ev);
	}
	async _connect() {
		try {
			const res = await binding.fetch(this.url.replace(/^ws/, 'http'), { headers: { Upgrade: 'websocket' } });
			const ws = res.webSocket;
			if (!ws) throw new Error(`upgrade refused: HTTP ${res.status}`);
			ws.accept();
			this._ws = ws;
			ws.addEventListener('message', (e) => this._fire('message', { data: e.data }));
			ws.addEventListener('close', (e) => {
				this.readyState = 3;
				this._fire('close', { code: e.code, reason: e.reason });
			});
			ws.addEventListener('error', (e) => this._fire('error', { error: e.error, message: e.message }));
			this.readyState = 1;
			this._fire('open');
		} catch (e) {
			this.readyState = 3;
			this._fire('error', { error: e, message: e?.message });
			this._fire('close', { code: 1006, reason: String(e?.message || e) });
		}
	}
	send(data) {
		if (this.readyState !== 1) throw new Error('WebSocket is not open');
		this._ws.send(data);
	}
	close(code, reason) {
		this.readyState = 2;
		this._ws?.close(code, reason);
	}
}

const PlatformWebSocket = globalThis.WebSocket;

/** A WebSocket class for one bot: binding or platform, counted in that bot's diag. */
function trackedWebSocket(diag) {
	return class {
		constructor(url, protocols) {
			const ws = binding ? new BindingWebSocket(url) : new PlatformWebSocket(url, protocols);
			diag.connects++;
			ws.addEventListener('open', () => (diag.lastOpen = Date.now()));
			ws.addEventListener('message', () => {
				diag.messagesIn++;
				diag.lastMessageAt = Date.now();
			});
			ws.addEventListener('close', (e) => {
				diag.lastClose = Date.now();
				diag.lastCloseCode = e.code;
			});
			ws.addEventListener('error', (e) => (diag.lastError = String(e?.message || e?.error || 'error')));
			const send = ws.send.bind(ws);
			ws.send = (data) => {
				diag.framesOut++;
				return send(data);
			};
			return ws;
		}
	};
}

const bots = {}; // key -> { handle, diag } (per isolate)
let filesLoaded = null;

export class RoomRunner {
	constructor(ctx, env) {
		this.ctx = ctx;
		this.env = env;
	}

	async start() {
		binding = this.env.PURETALK || null;
		if (!filesLoaded) {
			filesLoaded = (async () => {
				const files = (await this.ctx.storage.get('files')) || {};
				preload(Object.entries(files), (name, content) => {
					files[name] = content;
					this.ctx.storage.put('files', files);
				});
				await this.ctx.storage.put('startedAt', Date.now());
			})().catch((e) => {
				filesLoaded = null;
				throw e;
			});
		}
		await filesLoaded;
		// Settings: every string var/secret (bindings are objects and are left out).
		const env = {};
		for (const [k, v] of Object.entries(this.env)) if (typeof v === 'string') env[k] = v;
		// [key, ready?, start(socket class, onFatal)] for every bot this worker can run.
		const all = [
			...Object.entries(PERSONAS).map(([key, persona]) => {
				const token = env[`${persona.prefix}_BOT_TOKEN`] || (persona.legacyEnv && env.PURETALK_BOT_TOKEN);
				const groq = env[`${persona.prefix}_GROQ_KEY`] || (persona.legacyEnv && env.GROQ_API_KEY);
				return [key, !!(token && groq), (WebSocket, onFatal) => startRoomBot(persona, env, { WebSocket, onFatal })];
			}),
			...Object.entries(GIF_BOTS).map(([key, config]) => [
				key,
				!!(env[`${config.prefix}_BOT_TOKEN`] && (env[`${config.prefix}_GIPHY_API_KEY`] || env.GIPHY_API_KEY)),
				(WebSocket, onFatal) => startGifBot(config, env, { WebSocket, onFatal }),
			]),
		];
		for (const [key, ready, startBot] of all) {
			if (bots[key]?.handle || !ready) continue;
			const diag = bots[key]?.diag || { connects: 0, lastOpen: null, lastClose: null, lastCloseCode: null, lastMessageAt: null, messagesIn: 0, framesOut: 0, lastError: null, startedAt: null };
			try {
				diag.startedAt = Date.now();
				const handle = startBot(trackedWebSocket(diag), (why) => {
					console.error(`[runner] ${key} stopped (${why}); restarting on the next cron tick`);
					bots[key].handle = null;
				});
				bots[key] = { handle, diag };
				console.log(`[runner] ${key} started`);
			} catch (e) {
				bots[key] = { handle: null, diag };
				console.error(`[runner] ${key} failed to start:`, e?.message || e);
			}
		}
	}

	async fetch(request) {
		// A deploy doesn't stop a running object: the bots would keep the old code and
		// settings. Every request from the Worker carries its version; on a mismatch the
		// object resets, and the next cron tick (within a minute) starts it on the new code.
		const wanted = request.headers.get('x-runner-version');
		const mine = this.env.VERSION?.id;
		if (wanted && mine && wanted !== mine) {
			console.log(`[runner] new version ${wanted} (running ${mine}); restarting`);
			for (const b of Object.values(bots)) b.handle?.stop();
			this.ctx.abort('new version deployed');
		}
		await this.start().catch((e) => console.error('[runner] start failed:', e?.message || e));
		const url = new URL(request.url);
		if (url.pathname === '/status') {
			const iso = (t) => (t ? new Date(t).toISOString() : null);
			const report = {};
			for (const [key, { handle, diag }] of Object.entries(bots)) {
				report[key] = {
					running: !!handle,
					connected: !!diag.lastOpen && (!diag.lastClose || diag.lastClose < diag.lastOpen),
					startedAt: iso(diag.startedAt),
					connects: diag.connects,
					lastClose: iso(diag.lastClose),
					lastCloseCode: diag.lastCloseCode,
					lastMessageAt: iso(diag.lastMessageAt),
					messagesIn: diag.messagesIn,
					framesOut: diag.framesOut,
					lastError: diag.lastError,
				};
			}
			const missing = [
				...Object.entries(PERSONAS)
					.filter(([key]) => !bots[key])
					.map(([, p]) => `${p.name}: set ${p.prefix}_BOT_TOKEN and ${p.prefix}_GROQ_KEY`),
				...Object.entries(GIF_BOTS)
					.filter(([key]) => !bots[key])
					.map(([, c]) => `${c.name}: set ${c.prefix}_BOT_TOKEN and GIPHY_API_KEY`),
			];
			return Response.json({
				version: this.env.VERSION?.id || null,
				connected: Object.values(report).length > 0 && Object.values(report).every((b) => b.connected),
				bots: report,
				notConfigured: missing,
				// Log lines contain what people said in the rooms: only with STATUS_KEY.
				log:
					this.env.STATUS_KEY && url.searchParams.get('key') === this.env.STATUS_KEY
						? log
						: `${log.length} lines; set the STATUS_KEY secret and add ?key=... to see them`,
			});
		}
		return new Response('ok');
	}
}

const stub = (env) => env.RUNNER.get(env.RUNNER.idFromName('melissa'));
const toRunner = (env, path) => stub(env).fetch(`https://runner${path}`, { headers: { 'x-runner-version': env.VERSION?.id || '' } });

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		if (url.pathname === '/status') return toRunner(env, `/status${url.search}`);
		return new Response('PureTalk room bots run here. GET /status');
	},
	async scheduled(_event, env, ctx) {
		ctx.waitUntil(toRunner(env, '/tick').catch((e) => console.log('[runner] tick:', e?.message || e)));
	},
};
