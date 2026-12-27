// src/platform/federation/outbox.js
//
// Gets a 1-on-1's messages to the other server, in order. A message it doesn't take
// (no answer, overloaded) waits in fed_outbox and is tried again after 2, 5 and 15
// seconds, then every minute from the cron, for 10 minutes. The receiver shows a
// message once however often it arrives (capability 'dedupe'); to servers without
// that, each message is tried once, as before.

import { signedPost } from './client.js';
import { handOver, peerLink } from './media.js';
import { supports } from './protocol.js';

const MAX_AGE_MS = 10 * 60 * 1000;
const RETRY_S = [2, 5, 15];
const LEASE_MS = 60 * 1000; // longer than one attempt, file included
const TIMEOUT_MS = 6000;
const RETRYABLE = new Set([0, 408, 425, 429, 500, 502, 503, 504]);
const SEND = '/api/federation/v1/chat/send';

const inBackground = (p) => {
	globalThis.ctx?.waitUntil?.(p);
	return p;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One thing at a time per chat, so messages keep their order. */
const lines = new Map();
function inLine(standIn, fn) {
	const p = (lines.get(standIn) || Promise.resolve()).then(fn);
	const quiet = p.catch(() => {});
	lines.set(standIn, quiet);
	quiet.then(() => lines.get(standIn) === quiet && lines.delete(standIn));
	return p;
}

async function peerUrl(env, name) {
	const row = await env.DB.prepare("SELECT url FROM fed_peers WHERE name = ? AND status = 'approved'").bind(name).first();
	return row?.url || null;
}

async function tell(env, item, key, params = {}) {
	if (item.path !== SEND) return;
	const { getUser } = await import('../../lib/db.js');
	const { sendMessageHTML } = await import('../../lib/telegram.js');
	const { t } = await import('../../config/locales.js');
	const { esc } = await import('../../lib/utils.js');
	const userId = item.payload.from;
	const lang = (await getUser(env, userId))?.profile?.botLang || 'en';
	await sendMessageHTML(userId, t(lang, key, { server: esc(item.peer), ...params }), env.BOT_TOKEN).catch(() => {});
}

/** @returns {'sent' | 'gone' | 'retry' | 'failed'} gone: the other side no longer has this chat */
async function attempt(env, item) {
	const url = await peerUrl(env, item.peer);
	if (!url) return 'gone';
	const canRetry = await supports(env, url, 'dedupe');

	// A file is handed over first (media.js); `file` is our reference to it until then.
	const { file, ...payload } = item.payload;
	if (file) {
		const given = await handOver(env, url, file);
		if (given.error === 'failed' && canRetry) return 'retry';
		if (given.error === 'too_big' || given.error === 'gone') {
			await tell(env, item, given.error === 'too_big' ? 'fed_media_too_big' : 'fed_media_failed');
			if (!payload.text) return 'sent';
		} else {
			const link = given.url || (await peerLink(env, file.ref));
			payload.media = { kind: file.kind, url: link, emoji: file.emoji, name: file.name };
		}
		item.payload = payload; // not handed over again on the next try
	}

	const { status } = await signedPost(env, `${url}${item.path}`, payload, { timeout: TIMEOUT_MS });
	if (status === 200) return 'sent';
	if (status === 409 || status === 404) return 'gone';
	return canRetry && RETRYABLE.has(status) ? 'retry' : 'failed';
}

async function chatIsGone(env, item) {
	await env.DB.prepare('DELETE FROM fed_outbox WHERE stand_in = ? AND chat IS ?').bind(item.stand_in, item.chat).run();
	if (item.path !== SEND) return;
	const { endedByRemote } = await import('./match.js');
	await endedByRemote(env, item.stand_in, item.chat);
}

/**
 * Sends `payload` to `path` on the stand-in's server, now or as soon as it answers.
 * @param {{peer: string, stand_in: string, chat: string|null, path: string, payload: object}} item
 */
export function deliver(env, item) {
	item.chat ||= null;
	return inLine(item.stand_in, async () => {
		const behind = await env.DB.prepare('SELECT 1 FROM fed_outbox WHERE stand_in = ? LIMIT 1').bind(item.stand_in).first();
		const result = behind ? 'retry' : await attempt(env, item);
		if (result === 'gone') await chatIsGone(env, item);
		if (result === 'failed') await tell(env, item, 'fed_delivery_failed');
		if (result !== 'retry') return result;
		const now = Date.now();
		await env.DB.prepare('INSERT INTO fed_outbox (peer, stand_in, chat, path, payload, created_at, next_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
			.bind(item.peer, item.stand_in, item.chat, item.path, JSON.stringify(item.payload), now, now + RETRY_S[0] * 1000)
			.run();
		inBackground(retrySoon(env, item));
		return 'queued';
	});
}

/** Sends what's waiting for one stand-in, oldest first. Returns what's left: 'empty' or 'waiting'. */
function drain(env, standIn) {
	return inLine(standIn, async () => {
		let expired = null;
		try {
			for (;;) {
				const row = await env.DB.prepare('SELECT * FROM fed_outbox WHERE stand_in = ? ORDER BY id LIMIT 1').bind(standIn).first();
				if (!row) return 'empty';
				const now = Date.now();
				const item = { ...row, payload: JSON.parse(row.payload) };
				const done = () => env.DB.prepare('DELETE FROM fed_outbox WHERE id = ?').bind(row.id).run();
				if (now - row.created_at > MAX_AGE_MS) {
					await done();
					if (item.path === SEND) expired = item;
					continue;
				}
				if (row.next_at > now) return 'waiting';
				const lease = await env.DB.prepare('UPDATE fed_outbox SET lease_until = ? WHERE id = ? AND lease_until < ?').bind(now + LEASE_MS, row.id, now).run();
				if (!lease?.meta?.changes) return 'waiting'; // another process is on it
				const result = await attempt(env, item);
				if (result === 'retry') {
					const wait = RETRY_S[row.attempts + 1] ?? 30;
					await env.DB.prepare('UPDATE fed_outbox SET attempts = attempts + 1, next_at = ?, lease_until = 0, payload = ? WHERE id = ?')
						.bind(Date.now() + wait * 1000, JSON.stringify(item.payload), row.id)
						.run();
					return 'waiting';
				}
				await done();
				if (result === 'gone') await chatIsGone(env, item);
				if (result === 'failed') await tell(env, item, 'fed_delivery_failed');
			}
		} finally {
			if (expired) await tell(env, expired, 'fed_delivery_failed');
		}
	});
}

const retrying = new Set();
/** The first retries, without waiting for the cron. */
async function retrySoon(env, item) {
	if (retrying.has(item.stand_in)) return;
	retrying.add(item.stand_in);
	try {
		for (const s of RETRY_S) {
			await sleep(s * 1000 + 50);
			if ((await drain(env, item.stand_in)) === 'empty') return;
		}
		await tell(env, item, 'fed_delivery_waiting');
	} catch (e) {
		console.error('[FED-OUTBOX]', e?.message || e);
	} finally {
		retrying.delete(item.stand_in);
	}
}

/** Cron. */
export async function outboxTick(env) {
	const { results } = await env.DB.prepare('SELECT DISTINCT stand_in FROM fed_outbox WHERE next_at <= ? LIMIT 20').bind(Date.now()).all();
	await Promise.all((results || []).map((r) => drain(env, r.stand_in).catch((e) => console.error('[FED-OUTBOX]', e?.message || e))));
}
