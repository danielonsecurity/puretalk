// src/core/coin-rules.js
//
// What coins are given for and what things cost. An admin changes these in the admin
// panel (Coins); they are kept with the instance's settings. A reward of 0 switches it off.

import { instanceSettings, saveInstanceSettings } from '../config/instance.js';
import { setCoinNumbers } from '../config/locales.js';

export const COIN_RULES = [
	{ key: 'welcome', group: 'rewards', label: 'Finishing sign-up', value: 100, max: 100_000 },
	{ key: 'profile', group: 'rewards', label: 'Filling in the profile', value: 50, max: 100_000 },
	{ key: 'daily', group: 'rewards', label: 'Coming back each day', value: 10, max: 10_000 },
	{ key: 'streak', group: 'rewards', label: 'Extra per day in a row', value: 5, max: 10_000, hint: 'Grows for up to 6 days' },
	{ key: 'referral', group: 'rewards', label: 'Inviting someone', value: 100, max: 100_000 },
	{ key: 'referral_women', group: 'rewards', label: 'A woman inviting a woman', value: 500, max: 100_000 },
	{ key: 'rating', group: 'rewards', label: 'Rating a chat partner', value: 3, max: 1000 },
	{ key: 'match_filter', group: 'prices', label: 'A match by gender and age', value: 100, max: 100_000, hint: 'Half for Premium' },
	{ key: 'club', group: 'prices', label: 'Opening a club', value: 200, max: 1_000_000 },
	{ key: 'feature_event', group: 'prices', label: 'Featuring an event', value: 300, max: 1_000_000 },
	{ key: 'flair', group: 'prices', label: 'Flair next to the name', value: 300, max: 1_000_000 },
	{ key: 'entry', group: 'prices', label: 'Room entrance style', value: 400, max: 1_000_000 },
	{ key: 'premium', group: 'prices', label: 'A week of Premium', value: 5000, max: 10_000_000 },
	{ key: 'tip_fee', group: 'prices', label: 'Taken from each tip, in %', value: 10, max: 100 },
];
const BY_KEY = new Map(COIN_RULES.map((r) => [r.key, r]));

export function coinRule(key) {
	const v = instanceSettings().coins?.[key];
	return Number.isInteger(v) ? v : BY_KEY.get(key).value;
}

setCoinNumbers((key) => (BY_KEY.has(key) ? coinRule(key) : null));

/** Saves changed rules. @returns the changes as { key: [before, after] }, or null if something isn't valid. */
export async function saveCoinRules(env, values) {
	const next = { ...(instanceSettings().coins || {}) };
	const changes = {};
	for (const [key, v] of Object.entries(values || {})) {
		const rule = BY_KEY.get(key);
		if (!rule || !Number.isInteger(v) || v < 0 || v > rule.max) return null;
		if (v === coinRule(key)) continue;
		changes[key] = [coinRule(key), v];
		if (v === rule.value) delete next[key];
		else next[key] = v;
	}
	if (Object.keys(changes).length) await saveInstanceSettings(env, { coins: next });
	return changes;
}

// Where coins came from or went, from the kind of movement (user_transactions.type).
const SOURCES = [
	['admin', /^(admin_|airdrop)/],
	['daily', /streak/],
	['bonus', /^(welcome|profile)_bonus/],
	['invites', /^referral/],
	['ratings', /^rating/],
	['achievements', /^achievement/],
	['bought', /^stars_/],
	['games', /blackjack|arcade|spin|poker|bet_|werewolf|masq|ww_|game/],
	['tips', /^(tip|gift_coins)/],
	['bots', /^bot_/],
	['clubs', /club|salary/],
	['events', /event|prize/],
	['shoutouts', /shout|bounty/],
	['shop', /^(shop|buy|targeted|secretdm|boost|title)/],
];

export async function coinStats(env, days = 30, now = Date.now()) {
	const { results } = await env.DB.prepare('SELECT type, SUM(amount) net FROM user_transactions WHERE created_at > ? GROUP BY type').bind(now - days * 24 * 3600 * 1000).all();
	const net = {};
	for (const r of results || []) {
		const source = SOURCES.find(([, re]) => re.test(r.type))?.[0] || 'other';
		net[source] = (net[source] || 0) + r.net;
	}
	const total = await env.DB.prepare('SELECT COALESCE(SUM(coins), 0) n, SUM(coins > 0) holders FROM users').first();
	const clubs = await env.DB.prepare('SELECT COALESCE(SUM(balance), 0) n FROM clubs').first().catch(() => null);
	return {
		days,
		circulation: total.n,
		holders: total.holders || 0,
		clubs: clubs?.n || 0,
		sources: Object.entries(net)
			.map(([source, n]) => ({ source, net: n }))
			.filter((s) => s.net)
			.sort((a, b) => b.net - a.net),
	};
}
