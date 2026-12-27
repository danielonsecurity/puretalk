// src/lib/limits.js
//
// Counting things that may only happen so often (mails, wrong passwords), in the
// `rate_counts` table. Keys are hashes: no addresses are kept, and old counts go away.

import { hashCode } from '../config/signups.js';

/** Counts one more; false if that is too many. Counted before the work, so many at once don't slip through. */
export async function countUp(env, key, max, ms) {
	const now = Date.now();
	await env.DB.prepare('DELETE FROM rate_counts WHERE expires_at <= ?').bind(now).run();
	const row = await env.DB.prepare('INSERT INTO rate_counts (key, n, expires_at) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET n = n + 1 RETURNING n')
		.bind(key, now + ms)
		.first();
	return row.n <= max;
}

/** Takes one back. */
export const countDown = (env, key) => env.DB.prepare('UPDATE rate_counts SET n = n - 1 WHERE key = ? AND n > 0').bind(key).run();
export const forgetCount = (env, key) => env.DB.prepare('DELETE FROM rate_counts WHERE key = ?').bind(key).run();

/** Who a request comes from: the IP, or an IPv6 home's whole /64 (one person has all of it). Null if unknown. */
export function sender(ip) {
	if (!ip || ip === '127.0.0.1' || ip === '::1') return null;
	const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
	if (v4 || !ip.includes(':')) return v4 || ip;
	const [head, tail] = ip.toLowerCase().split('::');
	const a = head ? head.split(':') : [];
	const b = tail ? tail.split(':') : [];
	const all = tail === undefined ? a : [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b];
	return `${all.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

const LOGIN_MS = 15 * 60_000;
const LOGIN_TRIES = 10; // per address and sender
const LOGIN_TRIES_SENDER = 50; // one sender, any address
const LOGIN_TRIES_ACCOUNT = 100; // one address, any sender (an hour)

/** Before checking a password. @returns {Promise<{ ok: boolean, worked: () => Promise<void> }>} call worked() if it was right. */
export async function loginAttempt(env, email, ip) {
	const who = sender(ip);
	const pair = `login:${await hashCode(`${email}|${who}`)}`;
	const account = `login-to:${await hashCode(email)}`;
	const from = who && `login-ip:${await hashCode(who)}`;
	const ok =
		(await countUp(env, pair, LOGIN_TRIES, LOGIN_MS)) &&
		(!from || (await countUp(env, from, LOGIN_TRIES_SENDER, LOGIN_MS))) &&
		(await countUp(env, account, LOGIN_TRIES_ACCOUNT, 4 * LOGIN_MS));
	return {
		ok,
		worked: async () => {
			await forgetCount(env, pair);
			await countDown(env, account);
			if (from) await countDown(env, from);
		},
	};
}
