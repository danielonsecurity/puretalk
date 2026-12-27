// src/core/shop.js
//
// The shop for Telegram (handlers/callbacks/shop.js, ui/shop.js) and the web
// (handlers/api/shop_handlers.js): one catalog and one way to buy with coins.
//
// Sections: Premium (7 days for coins, once a month; Stars packs on Telegram),
// Style (30 days: a flair before your name, a line when you join a room),
// Get noticed (priority match, visibility, ghost mode; featuring an event),
// Titles (yours for good), and what's done from someone's card or an event
// (tips, gifts, event prizes). Coins move through core/wallet.js.

import { t } from '../config/locales.js';
import { SHOP_CATEGORIES } from '../config/shop.js';
import { debit } from './wallet.js';
import { trackEconomy } from '../lib/db.js';
import { coinRule } from './coin-rules.js';

export const PREMIUM_COINS = { get price() { return coinRule('premium'); }, days: 7, everyMs: 30 * 24 * 3600 * 1000 };
export const STYLE_DAYS = 30;
export const MATCH_BOOST_MS = 30 * 60 * 1000;
export const FLAIRS = ['🔥', '✨', '🌙', '🌸', '⚡', '🦋', '🍀', '🎧', '🐺', '🦊', '👾', '🌈', '🍒', '🎲', '🕶️', '💫'];
export const ENTRY_STYLES = ['entry_arrived', 'entry_spotlight', 'entry_party', 'entry_sneaks', 'entry_royal', 'entry_storm'];
const DAY = 24 * 3600 * 1000;

const langOf = (u) => u?.profile?.botLang || 'en';
const fail = (error, message) => ({ ok: false, error, message });
export const flairActive = (u, now = Date.now()) => (u?.flair && (u.flairUntil || 0) > now ? u.flair : null);
export const entryActive = (u, now = Date.now()) => (u?.entryStyle && (u.entryUntil || 0) > now ? u.entryStyle : null);

/** When this person can next buy Premium with coins (0 = now). */
export async function premiumCoinsNextAt(env, user, now = Date.now()) {
	const row = await env.DB.prepare("SELECT MAX(created_at) at FROM user_transactions WHERE user_id = ? AND type = 'shop_premium_coins'").bind(user.id).first();
	const next = (row?.at || 0) + PREMIUM_COINS.everyMs;
	return next > now ? next : 0;
}

const daysLeft = (until, now = Date.now()) => Math.max(1, Math.ceil((until - now) / DAY));

/**
 * The shop as both apps show it.
 * Item: { id, title, desc, price, currency: 'coins'|'stars', state: 'buy'|'owned'|'active'|'soon'|'info', note, options, action }
 */
export async function catalog(env, user, lang = langOf(user), now = Date.now()) {
	const coins = user.wallet?.coins || 0;
	const premiumNext = await premiumCoinsNextAt(env, user, now);
	const premiumLeft = user.wallet?.isPremium && (user.wallet.premiumUntil || 0) > now ? daysLeft(user.wallet.premiumUntil, now) : 0;

	const premium = {
		id: 'premium',
		title: t(lang, 'shopx_sec_premium'),
		blurb: premiumLeft ? t(lang, 'shopx_premium_active', { days: premiumLeft }) : t(lang, 'shopx_premium_blurb'),
		items: [
			{
				id: 'premium_coins',
				title: t(lang, 'shopx_premium_coins', { days: PREMIUM_COINS.days }),
				desc: t(lang, 'shopx_premium_coins_desc'),
				price: PREMIUM_COINS.price,
				currency: 'coins',
				state: premiumNext ? 'soon' : 'buy',
				note: premiumNext ? t(lang, 'shopx_premium_next', { days: daysLeft(premiumNext, now) }) : t(lang, 'shopx_limited'),
			},
			...SHOP_CATEGORIES.PREMIUM_PACKS.map((p) => ({
				id: `stars_${p.id}`,
				title: p.premiumDays >= 99999 ? t(lang, 'shopx_premium_life') : t(lang, 'shopx_premium_days', { days: p.premiumDays }),
				price: p.stars,
				currency: 'stars',
				state: 'buy',
			})),
		],
	};

	const flair = flairActive(user, now);
	const entry = entryActive(user, now);
	const style = {
		id: 'style',
		title: t(lang, 'shopx_sec_style'),
		blurb: t(lang, 'shopx_style_blurb', { days: STYLE_DAYS }),
		items: [
			{
				id: 'flair',
				title: t(lang, 'shopx_flair'),
				desc: t(lang, 'shopx_flair_desc'),
				price: coinRule('flair'),
				currency: 'coins',
				state: flair ? 'active' : 'buy',
				note: flair ? t(lang, 'shopx_active_for', { what: flair, days: daysLeft(user.flairUntil, now) }) : null,
				options: FLAIRS.map((f) => ({ id: f, label: f })),
			},
			{
				id: 'entry',
				title: t(lang, 'shopx_entry'),
				desc: t(lang, 'shopx_entry_desc'),
				price: coinRule('entry'),
				currency: 'coins',
				state: entry ? 'active' : 'buy',
				note: entry ? t(lang, 'shopx_active_for', { what: t(lang, `${entry}_short`), days: daysLeft(user.entryUntil, now) }) : null,
				options: ENTRY_STYLES.map((e) => ({ id: e, label: t(lang, `${e}_short`), preview: t(lang, e, { name: 'Alex' }) })),
			},
		],
	};

	const noticed = {
		id: 'noticed',
		title: t(lang, 'shopx_sec_noticed'),
		items: [
			...SHOP_CATEGORIES.BOOSTS.map((b) => {
				const until = b.id === 'priority' ? user.wallet?.boostUntil || 0 : b.id === 'ghost' ? user.ghostUntil || 0 : 0;
				const mins = Math.ceil((until - now) / 60000);
				return { id: `boost_${b.id}`, title: t(lang, b.name), desc: t(lang, b.desc), price: b.price, currency: 'coins', state: mins > 0 ? 'active' : 'buy', note: mins > 0 ? t(lang, 'shopx_active_mins', { n: mins > 120 ? `${Math.ceil(mins / 60)} h` : `${mins} min` }) : null };
			}),
			{ id: 'feature_event', title: t(lang, 'shopx_feature'), desc: t(lang, 'shopx_feature_desc'), price: coinRule('feature_event'), currency: 'coins', state: 'info', action: 'ev_list' },
			{ id: 'shoutout', title: t(lang, 'shopx_shoutout'), desc: t(lang, 'shopx_shoutout_desc'), price: null, currency: 'coins', state: 'info', action: 'post_shoutout' },
		],
	};

	const owned = new Set(user.titles || []);
	const titles = {
		id: 'titles',
		title: t(lang, 'shopx_sec_titles'),
		blurb: t(lang, 'shopx_titles_blurb'),
		items: SHOP_CATEGORIES.TITLES.map((x) => ({
			id: `title_${x.id}`,
			title: t(lang, x.name),
			price: x.price,
			currency: 'coins',
			state: owned.has(x.name) ? 'owned' : 'buy',
			note: user.activeTitle === x.name ? t(lang, 'shopx_wearing') : null,
		})),
	};

	const generous = {
		id: 'generous',
		title: t(lang, 'shopx_sec_generous'),
		items: [
			{ id: 'tips', title: t(lang, 'shopx_tips'), desc: t(lang, 'shopx_tips_desc'), price: null, currency: 'coins', state: 'info' },
			{ id: 'gifts', title: t(lang, 'shopx_gifts'), desc: t(lang, 'shopx_gifts_desc'), price: null, currency: 'coins', state: 'info' },
			{ id: 'prizes', title: t(lang, 'shopx_prizes'), desc: t(lang, 'shopx_prizes_desc'), price: null, currency: 'coins', state: 'info', action: 'ev_list' },
			{ id: 'clubs', title: t(lang, 'shopx_clubs'), desc: t(lang, 'shopx_clubs_desc'), price: null, currency: 'coins', state: 'info', action: 'view_clubs_board' },
		],
	};

	const coinPacks = {
		id: 'coins',
		title: t(lang, 'shopx_sec_coins'),
		items: SHOP_CATEGORIES.COIN_PACKS.map((p) => ({ id: `stars_${p.id}`, title: `🪙 ${p.coins.toLocaleString('en')}`, price: p.stars, currency: 'stars', state: 'buy' })),
	};

	return { coins, isPremium: !!premiumLeft, sections: [premium, style, noticed, titles, generous, coinPacks] };
}

/**
 * Buys a coin item. option: the flair emoji / entry style.
 * @returns {{ok: true, message, coins} | {ok: false, error, message}}
 */
export async function buy(env, user, itemId, { option } = {}, now = Date.now()) {
	const lang = langOf(user);
	const { saveUser, getUser } = await import('../lib/db.js');
	const pay = async (price, type) => {
		const left = await debit(env, user.id, price, type);
		if (left === null) return false;
		await trackEconomy(env, price, 'sink').catch(() => {});
		// The rest of this purchase is saved on a fresh copy, with the coins already taken.
		const fresh = await getUser(env, user.id);
		Object.assign(user, { ...fresh, awaitingInput: user.awaitingInput });
		return true;
	};
	const low = (price) => fail('coins', t(lang, 'err_low_coins', { amount: price }));

	if (itemId === 'premium_coins') {
		if (await premiumCoinsNextAt(env, user, now)) return fail('limit', t(lang, 'shopx_premium_next', { days: daysLeft(await premiumCoinsNextAt(env, user, now), now) }));
		if (!(await pay(PREMIUM_COINS.price, 'shop_premium_coins'))) return low(PREMIUM_COINS.price);
		const { grantPremium } = await import('./user.js');
		grantPremium(user, PREMIUM_COINS.days);
		await saveUser(env, user.id, user);
		return { ok: true, message: t(lang, 'shopx_premium_bought', { days: PREMIUM_COINS.days }), coins: user.wallet.coins };
	}

	if (itemId === 'flair' || itemId === 'entry') {
		const list = itemId === 'flair' ? FLAIRS : ENTRY_STYLES;
		if (!list.includes(option)) return fail('option', t(lang, 'shopx_pick_one'));
		const price = itemId === 'flair' ? coinRule('flair') : coinRule('entry');
		if (!(await pay(price, `shop_${itemId}`))) return low(price);
		const key = itemId === 'flair' ? 'flairUntil' : 'entryUntil';
		// Same choice: 30 more days; a new one starts its own 30 days.
		const same = (itemId === 'flair' ? user.flair : user.entryStyle) === option;
		user[key] = (same ? Math.max(now, user[key] || 0) : now) + STYLE_DAYS * DAY;
		if (itemId === 'flair') user.flair = option;
		else user.entryStyle = option;
		await saveUser(env, user.id, user);
		return { ok: true, message: t(lang, 'shopx_style_bought', { days: STYLE_DAYS }), coins: user.wallet.coins };
	}

	if (itemId.startsWith('boost_')) {
		const item = SHOP_CATEGORIES.BOOSTS.find((b) => b.id === itemId.slice(6));
		if (!item) return fail('item', '❌');
		if (!(await pay(item.price, `shop_boost_${item.id}`))) return low(item.price);
		if (item.id === 'priority') user.wallet.boostUntil = Math.max(now, user.wallet.boostUntil || 0) + MATCH_BOOST_MS;
		if (item.id === 'ghost') {
			user.ghostUntil = Math.max(now, user.ghostUntil || 0) + DAY;
			user.ghostEnabled = true;
		}
		await saveUser(env, user.id, user);
		return { ok: true, message: t(lang, 'shopx_bought', { name: t(lang, item.name) }), coins: user.wallet.coins };
	}

	if (itemId.startsWith('title_')) {
		const x = SHOP_CATEGORIES.TITLES.find((y) => y.id === itemId.slice(6));
		if (!x) return fail('item', '❌');
		if ((user.titles || []).includes(x.name)) {
			user.activeTitle = x.name; // already yours: wear it
			await saveUser(env, user.id, user);
			return { ok: true, message: t(lang, 'shopx_wearing'), coins: user.wallet.coins };
		}
		if (!(await pay(x.price, `shop_title_${x.id}`))) return low(x.price);
		user.titles = [...(user.titles || []), x.name];
		user.activeTitle = x.name;
		await saveUser(env, user.id, user);
		return { ok: true, message: t(lang, 'shopx_bought', { name: t(lang, x.name) }), coins: user.wallet.coins };
	}

	return fail('item', t(lang, 'shopx_not_for_coins'));
}
