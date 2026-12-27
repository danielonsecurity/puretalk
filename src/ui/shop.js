// src/ui/shop.js
import { SHOP_CATEGORIES, GIFTS } from '../config/shop.js';
import { REPORT_REASONS } from '../config/constants.js';
import { sendMenuOrEdit, sendMenu, sendMessage } from '../lib/telegram.js';
import { getUser, resolveIdentity } from '../lib/db.js';
import { t } from '../config/locales.js';
import { esc } from '../lib/utils.js';
import { coinRule } from '../core/coin-rules.js';

// ============================================================
// 🎯 AGNOSTIC DATA MODELS
// ============================================================

export function getShopMainData(user) {
	return { coins: user.wallet?.coins || 0 };
}

export function getPremiumShopData(lang) {
	const iconStar = t(lang, 'icon_star');
	const packs = SHOP_CATEGORIES.PREMIUM_PACKS.map((pack) => {
		let label = '';
		if (pack.premiumDays === 7) label = `7 Days (100 ${iconStar})`;
		else if (pack.premiumDays === 30) label = `30 Days (300 ${iconStar})`;
		else if (pack.premiumDays === 365) label = `1 Year (1,500 ${iconStar})`;
		else label = `Lifetime (3,000 ${iconStar})`;

		return { id: pack.id, label };
	});

	return { packs };
}

export function getCoinsShopData(lang) {
	const iconStar = t(lang, 'icon_star');
	const packs = SHOP_CATEGORIES.COIN_PACKS.map((pack) => {
		return {
			id: pack.id,
			label: `🪙 ${pack.coins} Coins (${pack.stars} ${iconStar})`,
		};
	});
	return { packs };
}

export function getBoostsMenuData(lang) {
	const iconCoin = t(lang, 'icon_coin');
	const items = SHOP_CATEGORIES.BOOSTS.map((item) => {
		return {
			id: item.id,
			name: t(lang, item.name),
			desc: t(lang, item.desc),
			price: item.price,
			iconCoin,
		};
	});
	return { items };
}

export function getTitlesShopData(user, lang) {
	const owned = user.titles || [];
	const iconCheck = t(lang, 'icon_check') + ' ';
	const iconCoin = t(lang, 'icon_coin');

	const titlesList = SHOP_CATEGORIES.TITLES.map((tObj) => {
		const isOwned = owned.includes(tObj.name);
		const locName = t(lang, tObj.name);
		return {
			id: tObj.id,
			name: locName,
			price: tObj.price,
			isOwned,
			btnText: isOwned
				? t(lang, 'shop_title_owned', { icon_check: iconCheck, icon: '', name: locName }).trim()
				: t(lang, 'shop_title_buy', { icon: '', name: locName, price: tObj.price, icon_coin: iconCoin }).trim(),
		};
	});

	return { titles: titlesList };
}

export function getGiftMenuData(lang) {
	const iconCoin = t(lang, 'icon_coin');
	const items = GIFTS.map((g, index) => {
		const emoji = t(lang, `icon_gift_${g.id}`) || '🎁';
		const name = t(lang, g.name);
		return {
			index,
			id: g.id,
			price: g.price,
			text: t(lang, 'shop_gift_btn', { emoji, name, price: g.price, icon_coin: iconCoin }),
		};
	});
	return { items };
}

export async function getRateMenuData(env, viewer, partnerId, lang) {
	const voterUuid = viewer.id; // System UUID of voter
	const partnerUuid = await resolveIdentity(env, partnerId); // System UUID of target

	if (!partnerUuid) return null;

	const twentyFourHoursAgo = Date.now() - 24 * 60 * 60 * 1000;
	// 🎯 FIXED: Correctly queries using clean System UUIDs [1]
	const alreadyRatedRow = await env.DB.prepare(
		'SELECT 1 FROM rating_cooldowns WHERE voter_id = ? AND target_id = ? AND created_at > ? LIMIT 1',
	)
		.bind(voterUuid.toString(), partnerUuid.toString(), twentyFourHoursAgo)
		.first();

	const alreadyRatedToday = !!alreadyRatedRow;

	const partnerData = await getUser(env, partnerUuid);
	const isFriend = (viewer.friends || []).includes(partnerUuid);

	return {
		partnerUuid,
		partnerBotId: partnerData?.botId || partnerUuid,
		alreadyRatedToday,
		isFriend,
	};
}

export async function getReportMenuData(env, targetId, lang) {
	const targetUuid = await resolveIdentity(env, targetId);
	if (!targetUuid) return null;

	const target = await getUser(env, targetUuid);
	const targetPublicId = target?.botId || targetUuid;

	const reasons = REPORT_REASONS.map((id, index) => {
		return {
			index,
			id,
			text: t(lang, 'btn_report_reason', { reason: t(lang, `report_reason_${id}`) }),
		};
	});

	return {
		targetPublicId,
		reasons,
	};
}

// ============================================================
// 📢 TELEGRAM ADAPTER RENDERERS
// ============================================================

export async function renderShopMainForTelegram(chatId, token, shopData, lang, msgId = null) {
	const txt = t(lang, 'shop_main_text', { coins: shopData.coins });

	const buttons = [
		[{ text: '💰 My Wallet & Ledger', callback_data: 'shop_view_wallet' }],
		[{ text: '💎 Premium Membership', callback_data: 'shop_view_premium' }],
		[{ text: '🪙 Buy PureCoins', callback_data: 'shop_view_coins' }],
		[{ text: t(lang, 'btn_shop_boosts'), callback_data: 'shop_view_boosts' }],
		[{ text: t(lang, 'btn_shop_titles'), callback_data: 'shop_view_titles' }],
		[{ text: t(lang, 'btn_back_main'), callback_data: 'back_main' }],
	];

	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export async function renderPremiumShopForTelegram(chatId, token, premiumData, lang, msgId = null) {
	let txt =
		`💎 <b>PURETALK PREMIUM MEMBERSHIP</b>\n` +
		`──────────────────────\n\n` +
		`Unlock ultimate privileges and play without limits inside our anonymous community!\n\n` +
		`🌟 <b>Active Advantages:</b>\n` +
		`• 🚀 <b>Queue Priority:</b> Skip the matchmaking line and find partners instantly!\n` +
		`• 👻 <b>Unlimited Ghost Mode:</b> Lurk in lobbies and chat anonymously in group rooms completely free of charge, with no expiration limits!\n` +
		`• 💎 <b>Unlimited Safety Net:</b> Automatically refilled with 100 🪙 whenever you fall under 100!\n` +
		`• ♾️ <b>Unlimited Arcade:</b> Daily gambling loss limits completely lifted!\n` +
		`• ⏳ <b>Double Streaks:</b> Earn double baseline coins on daily claims!\n` +
		`• 🔎 <b>50% Match Discount:</b> Filtered searches cost only ${Math.floor(coinRule('match_filter') / 2)} 🪙!\n` +
		`• 🎁 <b>20% Gift Discount:</b> Send items to friends at 20% off!\n` +
		`• ✨ <b>Aesthetic Prestige:</b> Your messages render in bold-underline italics!\n\n` +
		`<i>Select your subscription tier:</i>`;

	const buttons = premiumData.packs.map((p) => [{ text: p.label, callback_data: `stars_${p.id}` }]);
	buttons.push([{ text: t(lang, 'btn_back_shop'), callback_data: 'view_shop' }]);

	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export async function renderCoinsShopForTelegram(chatId, token, coinsData, lang, msgId = null) {
	let txt = `🪙 <b>BUY PURECOINS</b>\n──────────────────────\n\n`;
	txt += `Get high-yield coin packages to purchase custom titles, post billboard advertisements, or gamble in the arcade!\n\n`;

	const buttons = coinsData.packs.map((p) => [{ text: p.label, callback_data: `stars_${p.id}` }]);
	buttons.push([{ text: t(lang, 'btn_back_shop'), callback_data: 'view_shop' }]);

	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export async function renderBoostsMenuForTelegram(chatId, token, boostsData, lang, msgId = null) {
	let txt = t(lang, 'shop_boosts_text');
	const buttons = boostsData.items.map((item) => {
		txt += t(lang, 'shop_item_format', { name: item.name, price: item.price, desc: item.desc, icon_coin: item.iconCoin });
		return [{ text: t(lang, 'btn_buy', { name: item.name }), callback_data: `buy_${item.id}` }];
	});

	buttons.push([{ text: t(lang, 'btn_back_shop'), callback_data: 'view_shop' }]);
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export async function renderTitlesShopForTelegram(chatId, token, titlesData, lang, msgId = null) {
	let txt = t(lang, 'shop_titles_text');
	const buttons = [];

	const list = titlesData.titles;
	for (let i = 0; i < list.length; i += 2) {
		const row = [];
		row.push({
			text: list[i].btnText,
			callback_data: list[i].isOwned ? 'view_titles' : `buy_title_${list[i].id}`,
		});
		if (list[i + 1]) {
			row.push({
				text: list[i + 1].btnText,
				callback_data: list[i + 1].isOwned ? 'view_titles' : `buy_title_${list[i + 1].id}`,
			});
		}
		buttons.push(row);
	}

	buttons.push([{ text: t(lang, 'btn_back_shop'), callback_data: 'view_shop' }]);
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export async function renderGiftMenuForTelegram(chatId, token, giftData, lang, msgId = null) {
	const txt = t(lang, 'shop_gifts_text_extended');
	const buttons = [[{ text: t(lang, 'btn_gift_coins'), callback_data: 'gift_coins_init' }]];

	const list = giftData.items;
	for (let i = 0; i < list.length; i += 2) {
		const row = [];
		row.push({ text: list[i].text, callback_data: `gift_${list[i].index}` });
		if (list[i + 1]) {
			row.push({ text: list[i + 1].text, callback_data: `gift_${list[i + 1].index}` });
		}
		buttons.push(row);
	}

	buttons.push([{ text: t(lang, 'btn_cancel'), callback_data: 'back_chat' }]);
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export async function renderRateMenuForTelegram(chatId, token, rateData, lang) {
	const iconStar = t(lang, 'icon_star');
	const buttons = [];

	if (!rateData.alreadyRatedToday) {
		buttons.push([
			{ text: t(lang, 'btn_rate_star', { n: 1, icon_star: iconStar }), callback_data: `rate_${rateData.partnerBotId}_1` },
			{ text: t(lang, 'btn_rate_star', { n: 2, icon_star: iconStar }), callback_data: `rate_${rateData.partnerBotId}_2` },
			{ text: t(lang, 'btn_rate_star', { n: 3, icon_star: iconStar }), callback_data: `rate_${rateData.partnerBotId}_3` },
			{ text: t(lang, 'btn_rate_star', { n: 4, icon_star: iconStar }), callback_data: `rate_${rateData.partnerBotId}_4` },
			{ text: t(lang, 'btn_rate_star', { n: 5, icon_star: iconStar }), callback_data: `rate_${rateData.partnerBotId}_5` },
		]);
	}

	const actionRow = [];
	if (!rateData.isFriend) {
		actionRow.push({ text: t(lang, 'btn_add_friend'), callback_data: `friend_add_${rateData.partnerBotId}` });
	} else {
		actionRow.push({ text: t(lang, 'btn_view_friend'), callback_data: `social_manage_friend_${rateData.partnerBotId}` });
	}

	actionRow.push({ text: t(lang, 'btn_block'), callback_data: `block_${rateData.partnerBotId}` });
	buttons.push(actionRow);
	buttons.push([{ text: t(lang, 'btn_main_menu'), callback_data: 'back_main' }]);

	const txt = rateData.alreadyRatedToday ? t(lang, 'rate_already_done_ext') : t(lang, 'rate_text_ext');
	return sendMenu(chatId, txt, buttons, token, 'HTML');
}

export async function renderReportMenuForTelegram(chatId, token, reportData, lang) {
	const buttons = reportData.reasons.map((r) => [
		{
			text: r.text,
			callback_data: `report_reason_${reportData.targetPublicId}_${r.index}`,
		},
	]);

	buttons.push([{ text: t(lang, 'btn_cancel'), callback_data: 'back_chat' }]);
	const txt = t(lang, 'report_menu_title');
	return sendMenuOrEdit(chatId, txt, buttons, token, null, 'HTML');
}

// ============================================================
// 📢 PRESERVED ENTRY-APIS (TELEGRAM EXPORTS)
// ============================================================

// ============================================================
// 🛒 THE SHOP (core/shop.js): one catalog for Telegram and the web
// ============================================================

const SECTION_ICON = { premium: '👑', style: '✨', noticed: '🚀', titles: '🏷️', generous: '🎁', coins: '🪙' };

export async function sendShopMain(chatId, user, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const env = globalThis.env;
	const { catalog } = await import('../core/shop.js');
	const shop = await catalog(env, user, lang);
	const txt = t(lang, 'shopx_main', { coins: shop.coins.toLocaleString('en') }) + (shop.isPremium ? `\n${shop.sections[0].blurb}` : '');
	const buttons = [];
	const secs = shop.sections;
	for (let i = 0; i < secs.length; i += 2) buttons.push(secs.slice(i, i + 2).map((s) => ({ text: s.title, callback_data: `shopx_sec_${s.id}` })));
	buttons.push([{ text: '💰 My Wallet & Ledger', callback_data: 'shop_view_wallet' }]);
	buttons.push([{ text: t(lang, 'btn_back_main'), callback_data: 'back_main' }]);
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

/** One section: what each thing does, its price, and a button to buy it. */
export async function sendShopSection(chatId, user, token, sectionId, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const env = globalThis.env;
	const { catalog } = await import('../core/shop.js');
	const shop = await catalog(env, user, lang);
	const sec = shop.sections.find((s) => s.id === sectionId);
	if (!sec) return sendShopMain(chatId, user, token, msgId);
	const price = (it) => (it.price === null || it.price === undefined ? '' : it.currency === 'stars' ? ` · ${it.price} ⭐` : ` · ${it.price.toLocaleString('en')} 🪙`);
	let txt = `${sec.title}\n<i>${t(lang, 'shopx_balance', { coins: shop.coins.toLocaleString('en') })}</i>`;
	if (sec.blurb) txt += `\n\n${sec.blurb}`;
	const buttons = [];
	const compact = sec.id === 'titles' || sec.id === 'coins';
	const row = [];
	for (const it of sec.items) {
		if (!compact) txt += `\n\n<b>${esc(it.title)}</b>${price(it)}${it.desc ? `\n${it.desc}` : ''}${it.note ? `\n<i>${it.note}</i>` : ''}`;
		let btn;
		if (it.state === 'info') btn = it.action ? { text: `${it.title} →`, callback_data: it.action } : null;
		else if (it.state === 'soon') btn = { text: `⏳ ${it.title}`, callback_data: `shopx_soon_${it.id}` };
		else if (it.currency === 'stars') btn = { text: `${it.title} · ${it.price} ⭐`, callback_data: it.id };
		else if (it.state === 'owned') btn = { text: `✅ ${it.title}${it.note ? ' (on)' : ''}`, callback_data: `shopx_buy_${it.id}` };
		else if (it.options) btn = { text: `${it.state === 'active' ? '🔄' : '🛒'} ${it.title}${price(it)}`, callback_data: `shopx_pick_${it.id}` };
		else btn = { text: `${it.state === 'active' ? '🔄' : '🛒'} ${it.title}${price(it)}`, callback_data: `shopx_buy_${it.id}` };
		if (!btn) continue;
		if (compact) {
			row.push(btn);
			if (row.length === 2) buttons.push(row.splice(0));
		} else buttons.push([btn]);
	}
	if (row.length) buttons.push(row.splice(0));
	if (sec.id === 'premium') txt += `\n\n${t(lang, 'shopx_premium_perks')}`;
	buttons.push([{ text: t(lang, 'btn_back_shop'), callback_data: 'view_shop' }]);
	return sendMenuOrEdit(chatId, txt.slice(0, 4000), buttons, token, msgId, 'HTML');
}

/** Picking a flair or a room-entry line. */
export async function sendShopOptions(chatId, user, token, itemId, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const env = globalThis.env;
	const { catalog } = await import('../core/shop.js');
	const shop = await catalog(env, user, lang);
	const it = shop.sections.flatMap((s) => s.items).find((x) => x.id === itemId);
	if (!it?.options) return sendShopMain(chatId, user, token, msgId);
	let txt = `<b>${esc(it.title)}</b> · ${it.price} 🪙 / 30 days\n${it.desc}`;
	if (it.options[0]?.preview) txt += `\n\n${it.options.map((o) => `• ${esc(o.preview)}`).join('\n')}`;
	const per = it.options[0]?.preview ? 2 : 4;
	const buttons = [];
	for (let i = 0; i < it.options.length; i += per) buttons.push(it.options.slice(i, i + per).map((o) => ({ text: o.label, callback_data: `shopx_buy_${it.id}:${o.id}` })));
	buttons.push([{ text: t(lang, 'btn_back_shop'), callback_data: 'shopx_sec_style' }]);
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export async function sendPremiumShop(chatId, user, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const data = getPremiumShopData(lang);
	return await renderPremiumShopForTelegram(chatId, token, data, lang, msgId);
}

export async function sendCoinsShop(chatId, user, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const data = getCoinsShopData(lang);
	return await renderCoinsShopForTelegram(chatId, token, data, lang, msgId);
}

export async function sendBoostsMenu(chatId, user, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const data = getBoostsMenuData(lang);
	return await renderBoostsMenuForTelegram(chatId, token, data, lang, msgId);
}

export async function sendTitlesShop(chatId, user, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const data = getTitlesShopData(user, lang);
	return await renderTitlesShopForTelegram(chatId, token, data, lang, msgId);
}

export async function sendGiftMenu(chatId, user, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const data = getGiftMenuData(lang);
	return await renderGiftMenuForTelegram(chatId, token, data, lang, msgId);
}

export async function sendRateMenu(chatId, partnerId, token, user) {
	const lang = user.profile.botLang || 'en';
	const env = globalThis.env;

	const data = await getRateMenuData(env, user, partnerId, lang);
	if (!data) return;

	return await renderRateMenuForTelegram(chatId, token, data, lang);
}

export async function sendReportMenu(chatId, user, targetId, token) {
	const lang = user.profile.botLang || 'en';
	const env = globalThis.env;

	const data = await getReportMenuData(env, targetId, lang);
	if (!data) return;

	return await renderReportMenuForTelegram(chatId, token, data, lang);
}

export async function notifyPurchase(chatId, user, item, token) {
	const lang = user.profile.botLang || 'en';
	const locName = t(lang, item.name);
	const locDesc = t(lang, item.desc);

	const txt = t(lang, 'notif_purchase', { name: locName, desc: locDesc, coins: user.wallet.coins });
	await sendMessage(chatId, txt, token);
}
