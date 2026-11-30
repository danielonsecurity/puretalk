// src/handlers/callbacks/shop.js
import { findShopItem, findTitle, findGift } from '../../config/shop.js';
import { spend, migrateUser } from '../../core/user.js';
import { getUser, saveUser, trackEconomy, resolveIdentity } from '../../lib/db.js';
import { sendMessageHTML, answerCallback } from '../../lib/telegram.js';
import {
	sendShopMain,
	sendBoostsMenu,
	sendTitlesShop,
	sendPremiumShop,
	sendCoinsShop,
	sendGiftMenu,
	sendRateMenu,
	notifyPurchase,
} from '../../ui/shop.js';
import { t } from '../../config/locales.js';
import { esc } from '../../lib/utils.js';

export async function handleShopCallbacks({ env, user, data, chatId, token, msgId, cb }) {
	const lang = user.profile.botLang || 'English 🇬🇧';

	if (data === 'view_shop') {
		const { getKV, delKV } = await import('../../lib/db.js');
		const { tg } = await import('../../lib/telegram.js');

		const msg1Id = await getKV(env, `wallet_msg1:${chatId}`, null);
		const msg2Id = await getKV(env, `wallet_msg2:${chatId}`, null);

		if (msg1Id) {
			await tg('deleteMessage', { chat_id: chatId, message_id: Number(msg1Id) }, token).catch(() => {});
			await delKV(env, `wallet_msg1:${chatId}`);
		}
		if (msg2Id) {
			await tg('deleteMessage', { chat_id: chatId, message_id: Number(msg2Id) }, token).catch(() => {});
			await delKV(env, `wallet_msg2:${chatId}`);
		}

		return sendShopMain(chatId, user, token);
	}
	if (data === 'shop_view_wallet') {
		const { sendPersonalStats } = await import('../../ui/stats.js');
		return sendPersonalStats(chatId, user, env, token, msgId, 'lifetime');
	}
	// The shop (core/shop.js). Older buttons still in chats open the matching section.
	const ui = await import('../../ui/shop.js');
	const OLD = { shop_view_boosts: 'noticed', shop_view_titles: 'titles', shop_view_premium: 'premium', shop_view_coins: 'coins' };
	if (OLD[data]) return ui.sendShopSection(chatId, user, token, OLD[data], msgId);
	if (data.startsWith('shopx_sec_')) return ui.sendShopSection(chatId, user, token, data.slice(10), msgId);
	if (data.startsWith('shopx_pick_')) return ui.sendShopOptions(chatId, user, token, data.slice(11), msgId);
	if (data.startsWith('shopx_soon_')) {
		const { premiumCoinsNextAt } = await import('../../core/shop.js');
		const next = await premiumCoinsNextAt(env, user);
		return answerCallback(cb.id, token, t(lang, 'shopx_premium_next', { days: Math.max(1, Math.ceil((next - Date.now()) / 86400000)) }), true);
	}
	if (data.startsWith('shopx_buy_') || data.startsWith('buy_')) {
		// buy_title_<id> and buy_<boost> are the old shop's buttons.
		let [itemId, option] = data.startsWith('shopx_buy_') ? data.slice(10).split(':') : [data.startsWith('buy_title_') ? `title_${data.slice(10)}` : `boost_${data.slice(4)}`];
		const { buy } = await import('../../core/shop.js');
		const r = await buy(env, user, itemId, { option });
		if (!r.ok) return answerCallback(cb.id, token, r.message, true);
		await answerCallback(cb.id, token, r.message, itemId === 'premium_coins');
		const section = itemId === 'premium_coins' ? 'premium' : itemId === 'flair' || itemId === 'entry' ? 'style' : itemId.startsWith('title_') ? 'titles' : 'noticed';
		return ui.sendShopSection(chatId, user, token, section, msgId);
	}

	if (data.startsWith('buy_title_')) {
		await trackEconomy(env, 1, 'econ_spend_title');
		const titleDef = findTitle(data.replace('buy_title_', ''));
		if (!titleDef) return;
		if ((user.titles || []).includes(titleDef.name)) return answerCallback(cb.id, token, t(lang, 'err_already_owned'), true);
		if (!spend(user, titleDef.price)) return answerCallback(cb.id, token, t(lang, 'err_low_coins', { amount: titleDef.price }), true);

		user.titles.push(titleDef.name);
		user.activeTitle = titleDef.name;

		const { logTransaction } = await import('../../lib/db.js');
		await logTransaction(env, user.id, -titleDef.price, `shop_title_${titleDef.id}`);

		await trackEconomy(env, titleDef.price, 'sink');
		await saveUser(env, chatId, user);
		await answerCallback(cb.id, token, t(lang, 'msg_updated'));
		return sendTitlesShop(chatId, user, token, msgId);
	}

	if (data.startsWith('buy_')) {
		await trackEconomy(env, 1, 'econ_spend_boost');
		const item = findShopItem(data.slice(4));
		if (!item) return;
		if (!spend(user, item.price)) return answerCallback(cb.id, token, t(lang, 'err_low_coins', { amount: item.price }), true);

		if (item.id === 'filter_gender') user.wallet.oneShotFilter = true;
		if (item.id === 'priority') user.wallet.oneShotPriority = true;

		if (item.id === 'ghost') {
			const duration = 24 * 60 * 60 * 1000;
			const base = Math.max(Date.now(), user.ghostUntil || 0);
			user.ghostUntil = base + duration;
			user.ghostEnabled = true;
		}

		const { logTransaction } = await import('../../lib/db.js');
		await logTransaction(env, user.id, -item.price, `shop_boost_${item.id}`);

		await trackEconomy(env, item.price, 'sink');
		await saveUser(env, chatId, user);
		return notifyPurchase(chatId, user, item, token);
	}

	if (data.startsWith('rate_')) {
		const [, tid, stars] = data.split('_');
		const starVal = parseInt(stars);

		// 🎯 UNIFIED RESOLUTION: Always find pure System UUIDs first
		const voterUuid = user.id; // Sender's UUID
		const targetUuid = await resolveIdentity(env, tid); // Target's UUID

		if (!targetUuid) {
			return answerCallback(cb.id, token, '❌ Error: Target not found.', true);
		}
		if (voterUuid === targetUuid) {
			return answerCallback(cb.id, token, '❌ You cannot rate yourself!', true);
		}

		// DATABASE CONCURRENCY LOCK: Prevents rapid-click exploits on UUID level
		const lockKey = `rate_lock:${voterUuid}:${targetUuid}`;
		const nowTs = Date.now();

		await env.DB.prepare('DELETE FROM cooldowns WHERE key = ? AND expires_at <= ?').bind(lockKey, nowTs).run();

		try {
			await env.DB.prepare('INSERT INTO cooldowns (key, expires_at) VALUES (?, ?)')
				.bind(lockKey, nowTs + 5000) // 5-second lock
				.run();
		} catch (e) {
			return answerCallback(cb.id, token, '⏳ Processing rating... Please wait.', true);
		}

		// 🎯 FIXED: Query rating cooldown using resolved UUIDs [1]
		const twentyFourHoursAgo = Date.now() - 24 * 60 * 60 * 1000;
		const alreadyRatedRow = await env.DB.prepare(
			'SELECT 1 FROM rating_cooldowns WHERE voter_id = ? AND target_id = ? AND created_at > ? LIMIT 1',
		)
			.bind(voterUuid.toString(), targetUuid.toString(), twentyFourHoursAgo)
			.first();

		const alreadyRated = !!alreadyRatedRow;

		if (alreadyRated) {
			return answerCallback(cb.id, token, '⏳ You already rated this user today. Try again tomorrow!', true);
		}

		let target = await getUser(env, targetUuid);
		if (target) {
			target = migrateUser(target, targetUuid, env.ADMIN_ID.toString());

			const { addWeightedRating } = await import('../../core/user.js');
			await addWeightedRating(env, user, target, targetUuid, starVal);
			// Rated the person who said hi to you as a newcomer: a good rating adds to their karma.
			await (await import('../../core/greeters.js')).greetRated(env, voterUuid, targetUuid, starVal).catch(() => {});

			const { RATING_REWARD } = await import('../../config/constants.js');
			const botVoter = await (await import('../../core/wallet.js')).isBotAccount(env, user.id);
			if (!botVoter) user.wallet.coins = (user.wallet.coins || 0) + RATING_REWARD; // bots get no free coins
			await saveUser(env, chatId, user);

			// RELATING LEDGER: Record reward grant with voter UUID
			const { logTransaction } = await import('../../lib/db.js');
			if (!botVoter) {
				await logTransaction(env, voterUuid, RATING_REWARD, 'rating_reward', targetUuid);
				await trackEconomy(env, RATING_REWARD, 'econ_gen_rating_reward');
				await trackEconomy(env, RATING_REWARD, 'faucet');
			}

			await answerCallback(cb.id, token, `✅ Rated! Earned +${RATING_REWARD} 🪙`, true);

			await sendMessageHTML(
				chatId,
				t(lang, 'msg_rating_reward_granted', { reward: RATING_REWARD, balance: user.wallet.coins }),
				token,
			).catch(() => {});

			return sendRateMenu(chatId, targetUuid, token, user);
		}
	}

	if (data.startsWith('init_gift_')) {
		const targetTID = data.replace('init_gift_', '');
		const targetUuid = await resolveIdentity(env, targetTID);

		if (!targetUuid) {
			return answerCallback(cb.id, token, '❌ Error: Target not found.', true);
		}

		await env.DB.prepare(
			`INSERT INTO pending_gifts (user_id, target_id, created_at)
			 VALUES (?, ?, ?)
			 ON CONFLICT(user_id) DO UPDATE SET target_id = excluded.target_id, created_at = excluded.created_at`,
		)
			.bind(user.id, targetUuid, Date.now())
			.run();

		return sendGiftMenu(chatId, user, token);
	}

	if (data === 'open_gifts') {
		if (user.partnerId) {
			await env.DB.prepare(
				`INSERT INTO pending_gifts (user_id, target_id, created_at)
				 VALUES (?, ?, ?)
				 ON CONFLICT(user_id) DO UPDATE SET target_id = excluded.target_id, created_at = excluded.created_at`,
			)
				.bind(user.id, user.partnerId, Date.now())
				.run();
		}
		return sendGiftMenu(chatId, user, token);
	}

	// Tips (core/wallet.js): from someone's card, or "gift coins" in the gift menu.
	if (data.startsWith('tip_menu_') || data.startsWith('tip_send_')) {
		const wallet = await import('../../core/wallet.js');
		const [ref, amount] = data.startsWith('tip_send_') ? data.slice(9).split(':') : [data.slice(9)];
		const targetId = await resolveIdentity(env, ref);
		const target = targetId ? await getUser(env, targetId) : null;
		if (!target) return answerCallback(cb.id, token, t(lang, 'err_user_not_found'), true);
		if (target.id === user.id) return answerCallback(cb.id, token, t(lang, 'err_gift_self'), true);
		if (!amount) {
			await answerCallback(cb.id, token);
			const { displayName } = await import('../../core/user.js');
			const { sendMenuOrEdit } = await import('../../lib/telegram.js');
			return sendMenuOrEdit(
				chatId,
				t(lang, 'wallet_tip_menu', { name: esc(displayName(target, lang)), coins: user.wallet.coins, burn: Math.round(wallet.TIP_BURN * 100) }),
				[wallet.TIP_AMOUNTS.map((n) => ({ text: `💸 ${n}`, callback_data: `tip_send_${target.botId || target.id}:${n}` })), [{ text: t(lang, 'btn_cancel'), callback_data: 'back_chat' }]],
				token,
				null,
				'HTML',
			);
		}
		const r = await wallet.tip(env, user, target.id, parseInt(amount, 10), token);
		if (!r.ok) return answerCallback(cb.id, token, r.message, true);
		return answerCallback(cb.id, token, t(lang, 'wallet_tip_sent', { amount: r.sent, received: r.received }), true);
	}

	if (data === 'gift_coins_init') {
		const targetRow = await env.DB.prepare('SELECT target_id FROM pending_gifts WHERE user_id = ?').bind(user.id).first();
		const targetTID = targetRow ? targetRow.target_id : null;

		if (!targetTID) {
			return answerCallback(cb.id, token, '❌ Error: Recipient not found. Try again from their profile.', true);
		}
		const tipTarget = await getUser(env, targetTID);
		if (tipTarget) return handleShopCallbacks({ env, user, data: `tip_menu_${tipTarget.botId || tipTarget.id}`, chatId, token, msgId, cb });

		user.awaitingInput = `gift_coins_amount:${targetTID}`;
		user.awaitingInputTs = Date.now();
		await saveUser(env, chatId, user);

		await answerCallback(cb.id, token);

		const targetData = await getUser(env, targetTID);
		const targetName = targetData ? targetData.profile?.nickname || targetData.tempName : 'the user';

		return sendMessageHTML(chatId, `💰 <b>Gift PureCoins</b>\n\nHow many coins do you want to send to <b>${esc(targetName)}</b>?`, token);
	}

	if (data.startsWith('gift_') && data !== 'gift_coins_init') {
		const giftIdx = parseInt(data.split('_')[1], 10);
		const gift = findGift(giftIdx);

		const targetRow = await env.DB.prepare('SELECT target_id FROM pending_gifts WHERE user_id = ?').bind(user.id).first();
		const targetTID = targetRow ? targetRow.target_id : null;

		if (!gift) return answerCallback(cb.id, token, t(lang, 'err_gift_logic'), true);
		if (!targetTID) return answerCallback(cb.id, token, '❌ Error: Target lost.', true);

		const price = user.wallet?.isPremium ? Math.floor(gift.price * 0.8) : gift.price;
		if ((user.wallet.coins || 0) < price) {
			return answerCallback(cb.id, token, t(lang, 'err_low_coins', { amount: price }), true);
		}

		user.wallet.coins -= price;
		user.stats.giftsSent = (user.stats.giftsSent || 0) + 1;

		const { logTransaction } = await import('../../lib/db.js');
		await logTransaction(env, user.id, -price, `buy_gift_${gift.id}`);

		await trackEconomy(env, 1, 'econ_spend_gift');
		await trackEconomy(env, price, 'sink');
		await saveUser(env, chatId, user);

		let pData = await getUser(env, targetTID);
		if (pData) {
			pData = migrateUser(pData, targetTID, env.ADMIN_ID?.toString());

			const points = Math.floor(gift.price / 5);
			pData.stats.repPoints = (pData.stats.repPoints || 0) + points;
			pData.stats.gifts = (pData.stats.gifts || 0) + 1;

			await saveUser(env, targetTID, pData);

			await env.DB.prepare(
				`INSERT INTO user_gifts (user_id, gift_id, count)
					 VALUES (?, ?, 1)
					 ON CONFLICT(user_id, gift_id) DO UPDATE SET count = count + 1`,
			)
				.bind(targetTID.toString(), gift.id)
				.run();

			const pLang = pData.profile?.botLang || 'en';
			const myName = user.profile.nickname !== 'identity_anon' ? user.profile.nickname : user.tempName || t(pLang, 'identity_anon');

			{
				await sendMessageHTML(
					targetTID,
					t(pLang, 'msg_gift_received_notif', { emoji: t(pLang, `icon_gift_${gift.id}`), name: t(pLang, gift.name) }) +
						`\nFrom: <b>${esc(myName)}</b>`,
					token,
				).catch(() => {});
			}
		}

		await answerCallback(cb.id, token, t(lang, 'msg_gift_delivered_toast'));

		const successMsg = t(lang, 'msg_gift_sent_feedback_extended', {
			emoji: t(lang, `icon_gift_${gift.id}`),
			name: t(lang, gift.name),
			price,
		});
		return sendMessageHTML(chatId, successMsg, token);
	}

	if (data.startsWith('stars_request_')) return (await import('../../core/payments.js')).requestPackFromAdmin(chatId, data.slice(14), env);
	if (data.startsWith('stars_')) return (await import('../../core/payments.js')).purchasePack(chatId, data.slice(6), env);
	if (data.startsWith('equip_')) {
		if (data === 'equip_none') {
			user.activeTitle = null;
		} else {
			const index = parseInt(data.replace('equip_title_', ''), 10);
			if (user.titles && user.titles[index]) {
				user.activeTitle = user.titles[index];
			}
		}

		await saveUser(env, chatId, user);
		await answerCallback(cb.id, token, t(lang, 'msg_updated'));

		const { sendTitlesMenu } = await import('../../ui/profile.js');
		return sendTitlesMenu(chatId, user, token, msgId);
	}
}
