// src/objects/UserHub.js
//
// One Durable Object per web user, holding that user's WebSocket(s) (several
// tabs/devices are fine). It is the only place web sockets live, so any Worker
// can reach a user by POSTing to /deliver on their hub. Uses the WebSocket
// Hibernation API, so idle connections cost nothing.
//
// The Worker authenticates the session before forwarding /connect here; this
// object is never reachable directly from the internet.

import { SOCKET_PROTOCOL, offersPureTalk } from '../lib/socket-token.js';
import { handleWebFrame, buildWebState } from '../platform/web/inbound.js';

const DISCONNECT_GRACE_MS = 15000;
const FED_CHECK_MS = 50000; // while visiting another server: how often the link is checked

/**
 * An outbound WebSocket from a Durable Object, shaped like the one home.js
 * expects (onopen/onmessage/onclose, readyState, send, close).
 */
export function cloudflareSocket(url, token) {
	const sock = { readyState: 0, onopen: null, onmessage: null, onclose: null, onerror: null };
	let inner = null;
	sock.send = (d) => inner?.send(d);
	sock.close = (code, reason) => {
		try {
			inner?.close(code, reason);
		} catch {}
	};
	fetch(url.replace(/^ws/, 'http'), { headers: { Upgrade: 'websocket', ...(token ? { Authorization: `Bearer ${token}` } : {}) } })
		.then((res) => {
			inner = res.webSocket;
			if (!inner) throw new Error(`no websocket (HTTP ${res.status})`);
			inner.accept();
			sock.readyState = 1;
			inner.addEventListener('message', (e) => sock.onmessage?.(e));
			inner.addEventListener('close', () => {
				sock.readyState = 3;
				sock.onclose?.();
			});
			inner.addEventListener('error', () => sock.onerror?.());
			sock.onopen?.();
		})
		.catch((e) => {
			console.error('[FED-LINK]', e?.message || e);
			sock.readyState = 3;
			sock.onclose?.();
		});
	return sock;
}
const SWEEP_MS = 60000; // how often idle sockets are checked
const STALE_MS = 75000; // the client pings every 25 s; three missed pings = gone

export class UserHub {
	constructor(state, env) {
		this.state = state;
		this.env = env;
		globalThis.env = env;
		this.staleMs = Number(env.HUB_STALE_MS) || STALE_MS;
		this.sweepMs = Number(env.HUB_SWEEP_MS) || SWEEP_MS;
		// Answer the client's heartbeat without waking the object (hibernation stays cheap).
		if (typeof WebSocketRequestResponsePair !== 'undefined' && state.setWebSocketAutoResponse) {
			state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
		}
	}

	_lastSeen(ws) {
		const auto = this.state.getWebSocketAutoResponseTimestamp?.(ws)?.getTime?.() || 0;
		const a = ws.deserializeAttachment?.() || {};
		return Math.max(auto, a.lastSeen || 0, a.connectedAt || 0);
	}

	_userId() {
		for (const ws of this.state.getWebSockets()) {
			const a = ws.deserializeAttachment?.();
			if (a?.userId) return a.userId;
		}
		return null;
	}

	sendToSockets(events) {
		const sockets = this.state.getWebSockets();
		let n = 0;
		for (const ws of sockets) {
			try {
				for (const ev of events) ws.send(JSON.stringify(ev));
				if (events.some((ev) => ev.type === 'session_terminated')) {
					// Not left to the client: one that ignores it would stay in.
					ws.serializeAttachment({}); // no userId: nothing it still sends is handled
					ws.close(4003, 'session ended');
				}
				n++;
			} catch {}
		}
		return n;
	}

	async fetch(request) {
		globalThis.env = this.env;
		const url = new URL(request.url);

		if (url.pathname === '/deliver' && request.method === 'POST') {
			const { events } = await request.json().catch(() => ({ events: [] }));
			const delivered = this.sendToSockets(Array.isArray(events) ? events : []);
			return Response.json({ delivered });
		}

		// Visiting another server (platform/federation/home.js): this object holds the link.
		if (url.pathname.startsWith('/fedlink/') && request.method === 'POST') {
			const fed = await import('../platform/federation/home.js');
			const body = await request.json().catch(() => ({}));
			const what = url.pathname.slice(9);
			if (what === 'close') {
				fed.closeLinkHere(body.userId);
				await this.state.storage.delete('fedVisit');
				return Response.json({ ok: true });
			}
			const visit = body.visit;
			if (!visit?.user_id) return Response.json({ ok: false }, { status: 400 });
			await this.state.storage.put('fedVisit', String(visit.user_id));
			await this._fedAlarm();
			if (what === 'open') await fed.openLinkWith(cloudflareSocket, this.env, visit, body.opts || {});
			else if (what === 'send') await fed.forwardWith(cloudflareSocket, this.env, visit, body.frame);
			return Response.json({ ok: true });
		}

		if (url.pathname === '/connect') {
			if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
				return new Response('Expected Upgrade: websocket', { status: 426 });
			}
			const userId = request.headers.get('X-PureTalk-User');
			if (!userId) return new Response('Unauthorized', { status: 401 });

			const [client, server] = Object.values(new WebSocketPair());
			this.state.acceptWebSocket(server);
			const now = Date.now();
			server.serializeAttachment({ userId, connectedAt: now, lastSeen: now });
			await this.state.storage.put('userId', userId);
			await this.state.storage.delete('goneAt');
			await this.state.storage.deleteAlarm();
			await this.state.storage.setAlarm(now + this.sweepMs);
			// Bots: the alarm keeps their heartbeat going while they are connected, since the
			// auto-answered pings never wake this object (platform/bots, noteBotAlive).
			const bots = await import('../platform/bots/index.js');
			const isBot = await bots.noteBotAlive(this.env, userId, now).catch(() => false);
			await this.state.storage.put('isBot', isBot);

			server.send(JSON.stringify(await buildWebState(this.env, userId)));
			return new Response(null, { status: 101, webSocket: client, headers: offersPureTalk(request.headers.get('Sec-WebSocket-Protocol')) ? { 'Sec-WebSocket-Protocol': SOCKET_PROTOCOL } : {} });
		}

		return new Response('Not Found', { status: 404 });
	}

	async webSocketMessage(ws, raw) {
		globalThis.env = this.env;
		const attachment = ws.deserializeAttachment() || {};
		const { userId } = attachment;
		if (!userId) return ws.close(1008, 'No session');
		if (Date.now() - (attachment.lastSeen || 0) > 10000) ws.serializeAttachment({ ...attachment, lastSeen: Date.now() });

		let frame;
		try {
			frame = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw));
		} catch {
			return;
		}

		const pending = [];
		const ctx = { waitUntil: (p) => pending.push(Promise.resolve(p).catch((e) => console.error('[HUB-WAITUNTIL]', e))) };
		try {
			await handleWebFrame(this.env, userId, frame, ctx, (ev) => {
				try {
					ws.send(JSON.stringify(ev));
				} catch {}
			});
			await Promise.all(pending);
		} catch (e) {
			console.error('[HUB-FRAME-FAIL]', e?.stack || e);
		}
	}

	async webSocketClose(ws) {
		await this._onSocketGone(ws);
	}

	async webSocketError(ws) {
		await this._onSocketGone(ws);
	}

	async _onSocketGone(ws) {
		const remaining = this.state.getWebSockets().filter((s) => s !== ws);
		console.log(`[HUB] socket closed, ${remaining.length} remaining`);
		if (remaining.length > 0) return;
		const { userId } = ws.deserializeAttachment?.() || {};
		if (userId) await this.state.storage.put('userId', userId);
		await this.state.storage.put('goneAt', Date.now());
		await this.state.storage.setAlarm(Date.now() + DISCONNECT_GRACE_MS);
	}

	/**
	 * Two jobs: close sockets whose browser vanished without closing them, and,
	 * once no socket is left for the grace period, treat the user as gone.
	 */
	/** While visiting, wake at least every FED_CHECK_MS so the link is reopened if it dropped. */
	async _fedAlarm() {
		const next = Date.now() + FED_CHECK_MS;
		const cur = await this.state.storage.getAlarm();
		if (!cur || cur > next) await this.state.storage.setAlarm(next);
	}

	async _keepFedLink() {
		const userId = await this.state.storage.get('fedVisit');
		if (!userId) return;
		const fed = await import('../platform/federation/home.js');
		const visit = await fed.getVisit(this.env, userId);
		if (!visit) {
			await this.state.storage.delete('fedVisit');
			return;
		}
		if (!fed.linkIsOpen(userId)) await fed.openLinkWith(cloudflareSocket, this.env, visit);
		await this._fedAlarm();
	}

	async alarm() {
		globalThis.env = this.env;
		await this._sweep();
		await this._keepFedLink().catch((e) => console.error('[HUB-FED]', e?.message || e));
	}

	async _sweep() {
		const now = Date.now();
		const live = [];
		for (const ws of this.state.getWebSockets()) {
			if (now - this._lastSeen(ws) > this.staleMs) {
				console.log('[HUB] closing a socket that stopped answering');
				try {
					ws.close(1001, 'heartbeat timeout');
				} catch {}
			} else {
				live.push(ws);
			}
		}

		if (live.length > 0) {
			if (await this.state.storage.get('isBot')) {
				const userId = await this.state.storage.get('userId');
				await (await import('../platform/bots/index.js')).noteBotAlive(this.env, userId, now).catch(() => {});
			}
			await this.state.storage.delete('goneAt');
			await this.state.storage.setAlarm(now + this.sweepMs);
			return;
		}

		const goneAt = await this.state.storage.get('goneAt');
		if (!goneAt) {
			await this.state.storage.put('goneAt', now);
			await this.state.storage.setAlarm(now + DISCONNECT_GRACE_MS);
			return;
		}
		if (now - goneAt < DISCONNECT_GRACE_MS) {
			await this.state.storage.setAlarm(goneAt + DISCONNECT_GRACE_MS);
			return;
		}

		await this.state.storage.delete('goneAt');
		const userId = await this.state.storage.get('userId');
		if (!userId) return;
		console.log(`[HUB] grace period over for ${userId}`);
		const { onWebUserGone } = await import('../platform/web/presence.js');
		await onWebUserGone(this.env, userId).catch((e) => console.error('[HUB-ALARM-FAIL]', e));
	}
}
