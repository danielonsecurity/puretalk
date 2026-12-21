// examples/bots/link.mjs: a bot's connection survives network trouble on its side.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { openLink, STALE_MS, PING_MS, REPLAY_MAX_AGE_MS, OUTBOX_MAX_AGE_MS } from '../examples/bots/link.mjs';

/** A WebSocket we control: sockets[] in creation order; .sent holds parsed frames. */
let sockets;
class FakeWS {
	constructor(url) {
		this.url = url;
		this.readyState = 0;
		this.sent = [];
		this.closed = false;
		sockets.push(this);
	}
	send(s) {
		if (this.readyState !== 1) throw new Error('not open');
		this.sent.push(JSON.parse(s));
	}
	close() {
		this.closed = true;
		this.readyState = 3;
	}
	// test helpers
	up() {
		this.readyState = 1;
		this.onopen?.();
	}
	emit(ev) {
		this.onmessage?.({ data: JSON.stringify(ev) });
	}
	sends() {
		return this.sent.filter((f) => f.type === 'send');
	}
}
const quiet = { log() {}, error() {} };

beforeEach(() => {
	sockets = [];
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-12-19T12:00:00Z'));
});
afterEach(() => vi.useRealTimers());

describe('the bot link', () => {
	it('queues messages while offline and sends them once connected; confirmed ones are not resent', () => {
		const events = [];
		const link = openLink({ url: 'ws://x', WebSocket: FakeWS, log: quiet, onEvent: (e) => events.push(e) });
		link.send({ type: 'send', client_id: 'a', text: 'hi' }); // not connected yet
		expect(link.status().pending).toBe(1);
		sockets[0].up();
		expect(sockets[0].sends().map((f) => f.client_id)).toEqual(['a']);
		sockets[0].emit({ type: 'ack', client_id: 'a' });
		expect(link.status().pending).toBe(0);
		// An echo of our own message confirms it too (older servers send no ack).
		link.send({ type: 'send', client_id: 'b', text: 'yo' });
		sockets[0].emit({ type: 'message', message: { message_id: 9, rev: 3, client_id: 'b', text: 'yo' } });
		expect(link.status()).toMatchObject({ pending: 0, rev: 3 });
		link.stop();
	});

	it('replaces a socket that stopped answering, catches up, and resends what was not confirmed', () => {
		const events = [];
		const opens = [];
		const link = openLink({ url: 'ws://x', WebSocket: FakeWS, log: quiet, onEvent: (e) => events.push(e), onOpen: (again) => opens.push(again) });
		const first = sockets[0];
		first.up();
		first.emit({ type: 'message', message: { message_id: 1, rev: 7, date: Math.floor(Date.now() / 1000), text: 'hello' } });

		// The network drops without closing the socket: our reply goes nowhere, nothing comes back.
		link.send({ type: 'send', client_id: 'r1', text: 'reply' });
		vi.advanceTimersByTime(STALE_MS + PING_MS + 1000); // noticed at a heartbeat, reconnects 1 s later
		expect(first.closed).toBe(true);
		expect(sockets).toHaveLength(2);

		const second = sockets[1];
		second.up();
		expect(opens).toEqual([false, true]);
		expect(second.sent[0]).toEqual({ type: 'sync', after_rev: 7 });
		expect(second.sends().map((f) => f.client_id)).toEqual(['r1']); // same id: the server ignores a repeat

		// What arrived meanwhile is replayed; too-old messages and a full resync are not.
		const now = Math.floor(Date.now() / 1000);
		second.emit({
			type: 'sync',
			rev: 12,
			messages: [
				{ message_id: 2, rev: 10, date: now - 30, text: 'are you there?' },
				{ message_id: 3, rev: 11, date: now - REPLAY_MAX_AGE_MS / 1000 - 60, text: 'ancient' },
				{ message_id: 4, rev: 12, date: now - 5, client_id: 'r1', text: 'reply' },
			],
		});
		const replayed = events.filter((e) => e.replayed).map((e) => e.message.text);
		expect(replayed).toEqual(['are you there?', 'reply']);
		expect(link.status()).toMatchObject({ pending: 0, rev: 12 });
		link.stop();
	});

	it('gives up on a message it could not deliver for minutes, and keeps retrying the connection', () => {
		const link = openLink({ url: 'ws://x', WebSocket: FakeWS, log: quiet });
		link.send({ type: 'send', client_id: 'late', text: 'too late' });
		// Never connects: each attempt times out and another follows, with backoff.
		vi.advanceTimersByTime(OUTBOX_MAX_AGE_MS + 60_000);
		expect(sockets.length).toBeGreaterThan(2);
		sockets.at(-1).up();
		expect(sockets.at(-1).sends()).toEqual([]);
		expect(link.status().pending).toBe(0);
		link.stop();
	});
});
