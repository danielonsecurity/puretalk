// src/config/shop.js

export const SHOP_CATEGORIES = {
	BOOSTS: [
		// For 30 minutes, people looking for a 1-on-1 meet you first (core/matching.js).
		{
			id: 'priority',
			name: 'shop_boost_match_name',
			price: 40,
			desc: 'shop_boost_match_desc',
		},
		{
			id: 'ghost',
			name: 'shop_boost_ghost_name',
			price: 500,
			desc: 'shop_boost_ghost_desc',
		},
	],
	TITLES: [
		{ id: 't_hot', name: 'title_hot', price: 200 },
		{ id: 't_slay', name: 'title_slay', price: 250 },
		{ id: 't_vip', name: 'title_vip', price: 500 },
		{ id: 't_joker', name: 'title_joker', price: 750 },
		{ id: 't_batman', name: 'title_batman', price: 1000 },
		{ id: 't_angel', name: 'title_angel', price: 1200 },
		{ id: 't_demon', name: 'title_demon', price: 1200 },
		{ id: 't_detective', name: 'title_detective', price: 1500 },
		{ id: 't_king', name: 'title_king', price: 2000 },
		{ id: 't_queen', name: 'title_queen', price: 2000 },
		{ id: 't_rich', name: 'title_rich', price: 2500 },
		{ id: 't_whale', name: 'title_whale', price: 3000 },
		{ id: 't_mafia', name: 'title_mafia', price: 4000 },
		{ id: 't_god', name: 'title_god', price: 5000 },
	],
	COIN_PACKS: [
		{ id: 'coins_100', label: 'shop_pack_coins_100', stars: 40, coins: 100 },
		{ id: 'coins_500', label: 'shop_pack_coins_500', stars: 150, coins: 500 },
		{ id: 'coins_1000', label: 'shop_pack_coins_1000', stars: 250, coins: 1000 },
		{ id: 'coins_5000', label: 'shop_pack_coins_5000', stars: 500, coins: 5000 },
		{ id: 'coins_10000', label: 'shop_pack_coins_10000', stars: 800, coins: 10000 },
	],
	PREMIUM_PACKS: [
		{ id: 'premium_7', label: 'shop_pack_premium_7', stars: 100, premiumDays: 7 },
		{ id: 'premium_30', label: 'shop_pack_premium_30', stars: 300, premiumDays: 30 },
		{ id: 'premium_365', label: 'shop_pack_premium_365', stars: 1500, premiumDays: 365 },
		{ id: 'premium_lifetime', label: 'shop_pack_premium_lifetime', stars: 3000, premiumDays: 99999 },
	],
};

export const GIFTS = [
	{ id: 'rose', name: 'gift_rose_name', price: 5 },
	{ id: 'chocolate', name: 'gift_choco_name', price: 10 },
	{ id: 'cookie', name: 'gift_cookie_name', price: 15 },
	{ id: 'coffee', name: 'gift_coffee_name', price: 20 },
	{ id: 'bear', name: 'gift_bear_name', price: 25 },
	{ id: 'pizza', name: 'gift_pizza_name', price: 40 },
	{ id: 'champagne', name: 'gift_champ_name', price: 50 },
	{ id: 'cake', name: 'gift_cake_name', price: 75 },
	{ id: 'diamond', name: 'gift_diamond_name', price: 100 },
	{ id: 'rocket', name: 'gift_rocket_name', price: 250 },
	{ id: 'castle', name: 'gift_castle_name', price: 500 },
	{ id: 'island', name: 'gift_island_name', price: 1000 },
	{ id: 'crown', name: 'gift_crown_name', price: 2500 },
	{ id: 'star', name: 'gift_star_name', price: 5000 },
];

export const ACHIEVEMENTS = {
	first_match: { name: 'ach_first_match_name', desc: 'ach_first_match_desc', reward: 25 },
	social_5: { name: 'ach_social_5_name', desc: 'ach_social_5_desc', reward: 50 },
	social_25: { name: 'ach_social_25_name', desc: 'ach_social_25_desc', reward: 250, unlocksTitle: 'title_socialite' },
	streak_3: { name: 'ach_streak_3_name', desc: 'ach_streak_3_desc', reward: 30 },
	streak_7: { name: 'ach_streak_7_name', desc: 'ach_streak_7_desc', reward: 100, unlocksTitle: 'title_immortal' },
	generous: { name: 'ach_generous_name', desc: 'ach_generous_desc', reward: 150, unlocksTitle: 'title_philanthropist' },
	liked: { name: 'ach_liked_name', desc: 'ach_liked_desc', reward: 200, unlocksTitle: 'title_superstar' },
	referrer: { name: 'ach_referrer_name', desc: 'ach_referrer_desc', reward: 150, unlocksTitle: 'title_influencer' },
};

export function findShopItem(id) {
	return SHOP_CATEGORIES.BOOSTS.find((i) => i.id === id);
}
export function findTitle(id) {
	return SHOP_CATEGORIES.TITLES.find((i) => i.id === id);
}
export function findStarPack(id) {
	return SHOP_CATEGORIES.COIN_PACKS.find((p) => p.id === id) || SHOP_CATEGORIES.PREMIUM_PACKS.find((p) => p.id === id);
}
export function findGift(idx) {
	return GIFTS[idx];
}
