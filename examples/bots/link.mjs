// examples/bots/link.mjs
//
// A bot's connection to PureTalk that survives network trouble on the bot's side:
//
//   - a watchdog: the server answers every ping, so a socket that hears nothing for
//     STALE_MS is dead (a network drop often never closes it): it is dropped and
//     reconnected, with backoff;
//   - an outbox: messages (send frames) wait while the bot is offline and are resent
//     after a reconnect until the server confirms them (ack, or the echo of the message);
//     the server ignores a resend it already handled (same client_id). One that can't be
//     delivered within OUTBOX_MAX_AGE_MS is dropped (a late answer would make no sense);
//   - catching up: after a reconnect, the messages that arrived meanwhile are replayed
//     (sync), so they still get an answer. Ones older than REPLAY_MAX_AGE_MS are skipped.
//
// openLink({ url, WebSocket, log, onOpen, onEvent }) -> { send, stop, status }
//   onOpen(isReconnect)   after each connect (ask for state, join rooms, ...)
//   onEvent(ev)           every event; replayed messages come as { type: 'message', message, replayed: true }

export const PING_MS = 25_000;
export const STALE_MS = 70_000;
export const OUTBOX_MAX_AGE_MS = 5 * 60_000;
export const REPLAY_MAX_AGE_MS = 10 * 60_000;

export function openLink({ url, token, WebSocket: WS = globalThis.WebSocket, log = console, onOpen = () => {}, onEvent = () => {}, now = () => Date.now() }) {
	let ws = null;
	let open = false;
	let stopped = false;
	let connectedOnce = false;
	let retry = 0;
	let lastRx = 0;
	let rev = 0;
	let reconnectTimer = null;
	const outbox = new Map(); // client_id -> { frame, at }

	const raw = (frame) => {
		if (!open) return false;
		try {
			ws.send(JSON.stringify(frame));
			return true;
		} catch {
			return false;
		}
	};

	function flushOutbox(minAge = 0) {
		const t = now();
		for (const [id, item] of outbox) {
			if (t - item.at < minAge) continue; // just sent: its ack is probably on the way
			if (t - item.at > OUTBOX_MAX_AGE_MS) {
				outbox.delete(id);
				log.error?.('dropped a message that could not be delivered for', Math.round((t - item.at) / 1000), 's');
				continue;
			}
			if (!raw(item.frame)) return; // offline again: the rest wait too
		}
	}

	/** Sends a frame. Messages (type 'send' with a client_id) are kept until confirmed. */
	function send(frame) {
		if (frame?.type === 'send' && frame.client_id) {
			outbox.set(frame.client_id, { frame, at: now() });
			raw(frame);
			return true;
		}
		return raw(frame);
	}

	function confirmed(clientId) {
		if (clientId) outbox.delete(clientId);
	}

	function handle(ev) {
		if (ev.type === 'ack') return confirmed(ev.client_id);
		if (ev.type === 'message' && ev.message) {
			rev = Math.max(rev, ev.message.rev || 0);
			confirmed(ev.message.client_id); // the echo of our own message
		} else if (ev.type === 'delete') rev = Math.max(rev, ev.rev || 0);
		if (ev.type === 'sync') {
			rev = Math.max(rev, ev.rev || 0);
			const oldest = now() - REPLAY_MAX_AGE_MS;
			for (const m of ev.messages || []) {
				rev = Math.max(rev, m.rev || 0);
				confirmed(m.client_id);
				if (ev.full || m.deleted || (m.date || 0) * 1000 < oldest) continue;
				onEvent({ type: 'message', message: m, replayed: true });
			}
			return;
		}
		onEvent(ev);
	}

	function drop(reason) {
		if (!ws) return;
		const dead = ws;
		ws = null;
		open = false;
		dead.onopen = dead.onmessage = dead.onclose = dead.onerror = null;
		try {
			dead.close(4000, reason);
		} catch {}
		if (stopped) return;
		const wait = Math.min(30_000, 1000 * 2 ** retry++);
		log.log?.(`disconnected (${reason}); reconnecting in ${wait / 1000}s`);
		reconnectTimer = setTimeout(connect, wait);
	}

	function connect() {
		if (stopped) return;
		let sock;
		try {
			sock = token ? new WS(url, ['puretalk', `token.${token}`]) : new WS(url);
		} catch (e) {
			ws = { close() {} };
			return drop(`connect failed: ${e?.message || e}`);
		}
		ws = sock;
		lastRx = now();
		sock.onopen = () => {
			if (ws !== sock) return;
			open = true;
			retry = 0;
			lastRx = now();
			const again = connectedOnce;
			connectedOnce = true;
			log.log?.(again ? 'reconnected' : 'connected');
			// Catch up on what arrived meanwhile (rev 0: nothing seen yet, only the latest state).
			if (again && rev) raw({ type: 'sync', after_rev: rev });
			try {
				onOpen(again);
			} catch (e) {
				log.error?.('onOpen failed', e?.message || e);
			}
			flushOutbox();
		};
		sock.onmessage = (e) => {
			if (ws !== sock) return;
			lastRx = now();
			let ev;
			try {
				ev = JSON.parse(e.data);
			} catch {
				return;
			}
			try {
				handle(ev);
			} catch (err) {
				log.error?.('event handler failed', err?.message || err);
			}
		};
		sock.onclose = (e) => {
			if (ws === sock) drop(`closed ${e?.code ?? ''}`.trim());
		};
		sock.onerror = () => {};
	}

	const timer = setInterval(() => {
		if (!ws) return;
		if (now() - lastRx > STALE_MS) return drop(open ? 'no answer from the server' : 'connect timed out');
		if (open) {
			raw({ type: 'ping' });
			flushOutbox(10_000); // unconfirmed for a while: the socket may have died before the server read it
		}
	}, PING_MS);

	connect();

	return {
		send,
		get open() {
			return open;
		},
		status: () => ({ open, pending: outbox.size, rev }),
		stop() {
			stopped = true;
			clearInterval(timer);
			clearTimeout(reconnectTimer);
			try {
				ws?.close(1000, 'stopping');
			} catch {}
			ws = null;
			open = false;
		},
	};
}
