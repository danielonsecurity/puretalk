// src/platform/realtime.js
//
// Pushes events to a web user's open sockets. Exactly one implementation is
// active per runtime:
//   - Cloudflare: one UserHub Durable Object per user holds that user's sockets.
//   - Node/VPS or tests: an in-process hub registered with setRealtimeDriver().
//
// Delivery is best-effort: everything that matters is persisted in
// web_messages first, and clients replay missed messages on reconnect.

let driver = null;

/** @param {(env, userId: string, events: object[]) => Promise<number>} fn */
export function setRealtimeDriver(fn) {
	driver = fn;
}

/** @returns {Promise<number>} number of sockets reached */
export async function deliverToWeb(env, userId, events) {
	const list = Array.isArray(events) ? events : [events];
	if (!userId || list.length === 0) return 0;
	const uid = String(userId);

	// Built-in bots get their events as a function call (no socket).
	try {
		const { deliverToBuiltinBot } = await import('./bots/index.js');
		if (await deliverToBuiltinBot(env, uid, list)) return 1;
	} catch (e) {
		console.error('[BOT-DELIVER-FAIL]', uid, e?.stack || e);
	}

	try {
		if (driver) return await driver(env, uid, list);

		// Always go through the hub's stub, even from inside another hub: a Durable
		// Object's sockets belong to its own request context, so calling another hub
		// object directly (possible when instances share an isolate) would reach the
		// wrong sockets.
		if (!env?.USER_HUB) return 0;
		const stub = env.USER_HUB.get(env.USER_HUB.idFromName(uid));
		const res = await stub.fetch('https://hub/deliver', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ events: list }),
		});
		if (!res.ok) return 0;
		const out = await res.json().catch(() => ({}));
		return out.delivered || 0;
	} catch (e) {
		console.error('[REALTIME-DELIVER-FAIL]', uid, e?.message || e);
		return 0;
	}
}

/**
 * A minimal in-process hub: userId -> Set of socket-like objects with send().
 * Used by the Node server and by tests.
 */
export function createMemoryHub() {
	const sockets = new Map();
	return {
		sockets,
		add(userId, socket) {
			const k = String(userId);
			if (!sockets.has(k)) sockets.set(k, new Set());
			sockets.get(k).add(socket);
		},
		remove(userId, socket) {
			const set = sockets.get(String(userId));
			if (!set) return;
			set.delete(socket);
			if (set.size === 0) sockets.delete(String(userId));
		},
		count(userId) {
			return sockets.get(String(userId))?.size || 0;
		},
		driver: async (_env, userId, events) => {
			const set = sockets.get(String(userId));
			if (!set) return 0;
			let n = 0;
			for (const s of set) {
				try {
					for (const ev of events) s.send(JSON.stringify(ev));
					// Not left to the client: one that ignores it would stay in.
					if (events.some((ev) => ev.type === 'session_terminated')) s.close?.();
					n++;
				} catch {
					set.delete(s);
				}
			}
			return n;
		},
	};
}
