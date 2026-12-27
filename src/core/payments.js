// src/core/payments.js
import { findStarPack } from '../config/shop.js';
import { getUser, trackEconomy, saveUser, logTransaction } from '../lib/db.js'; // Relational imports
import { answerPreCheckout, sendStarsInvoice, sendMessage, sendMessageHTML, sendMenu } from '../lib/telegram.js';
import { esc } from '../lib/utils.js';
import { freshUser, migrateUser, earn, grantPremium, checkAchievements } from './user.js';
import { t } from '../config/locales.js';

export async function purchasePack(chatId, packId, env) {
	const token = env.BOT_TOKEN;
	const pack = findStarPack(packId);

	let user = await getUser(env, chatId); // Relational profile lookup
	const lang = user?.profile?.botLang || 'en';

	if (!pack) {
		await sendMessage(chatId, t(lang, 'err_unknown_pack'), token);
		return;
	}

	// Telegram Stars only exist inside Telegram. Until web payments exist, web
	// users can ask the admin to grant the pack by hand.
	const { resolveRecipient } = await import('../platform/recipients.js');
	if ((await resolveRecipient(env, chatId)).kind === 'web') {
		return sendMenu(
			chatId,
			`💳 <b>${esc(t(lang, pack.label))}</b>\n\nPayments on the web aren't available yet. Send the admin a request and they'll activate it for you.`,
			[[{ text: '✉️ Request from admin', callback_data: `stars_request_${pack.id}` }], [{ text: '💬 Message the admin', callback_data: 'contact_admin' }]],
			token,
			'HTML',
		);
	}

	await sendStarsInvoice(
		chatId,
		{
			title: t(lang, pack.label),
			description: t(lang, pack.label),
			payload: pack.id,
			stars: pack.stars,
		},
		token,
	);
}

/** A web user asks the admin to grant a pack by hand (no web payments yet). */
export async function requestPackFromAdmin(chatId, packId, env) {
	const token = env.BOT_TOKEN;
	const pack = findStarPack(packId);
	const user = await getUser(env, chatId);
	const lang = user?.profile?.botLang || 'en';
	if (!pack || !user) return sendMessage(chatId, t(lang, 'err_unknown_pack'), token);
	if (!env.ADMIN_ID) return sendMessageHTML(chatId, t(lang, 'err_admin_system_offline'), token);

	const name = user.profile?.nickname && user.profile.nickname !== 'identity_anon' ? user.profile.nickname : user.tempName || 'Anon';
	await sendMessageHTML(
		env.ADMIN_ID.toString(),
		`💳 <b>Pack request (web)</b>\n\n👤 ${esc(name)} · ID <code>${esc(user.botId || user.id)}</code>\n📦 ${esc(t('en', pack.label))} (${pack.stars} ⭐)`,
		token,
	).catch((e) => console.error('[PACK-REQUEST-FAIL]', e));
	return sendMessageHTML(chatId, '✅ Request sent. The admin will get back to you.', token);
}

export async function handlePreCheckout(query, env) {
	const token = env.BOT_TOKEN;
	const payload = query.invoice_payload;
	const pack = findStarPack(payload);

	const userId = query.from?.id?.toString();
	let user = userId ? await getUser(env, userId) : null; // Relational profile lookup
	const lang = user?.profile?.botLang || 'en';

	if (!pack) {
		await answerPreCheckout(query.id, token, false, t(lang, 'err_item_unavailable'));
		return;
	}

	if (userId) {
		const { isUserBanned } = await import('../lib/db.js');
		if (await isUserBanned(env, userId)) {
			await answerPreCheckout(query.id, token, false, t(lang, 'err_account_restricted'));
			return;
		}
	}

	await answerPreCheckout(query.id, token, true);
}

export async function handleSuccessfulPayment(msg, env) {
	const token = env.BOT_TOKEN;
	const adminId = env.ADMIN_ID ? env.ADMIN_ID.toString() : null;

	const chatId = msg.chat.id.toString();
	const sp = msg.successful_payment;
	if (!sp) return;

	const payload = sp.invoice_payload;
	const pack = findStarPack(payload);

	// Relational profile lookup or fallback to freshUser
	let user = (await getUser(env, chatId)) || freshUser();
	user = migrateUser(user);
	const lang = user.profile?.botLang || 'en';

	if (!pack) {
		console.error('[PAYMENT] unknown payload');
		user.starsPurchases.push({
			payload,
			stars: sp.total_amount,
			charge_id: sp.telegram_payment_charge_id,
			provider_charge_id: sp.provider_payment_charge_id,
			ts: Date.now(),
			status: 'unknown_payload',
		});
		await saveUser(env, chatId, user);

		await sendMessage(chatId, t(lang, 'msg_payment_unknown_payload'), token);

		if (adminId) {
			await sendMessage(
				adminId,
				t('en', 'admin_alert_unknown_payload', {
					chatId,
					payload,
					amount: sp.total_amount,
					chargeId: sp.telegram_payment_charge_id,
				}),
				token,
			);
		}
		return;
	}

	if (pack.coins) {
		earn(user, pack.coins);
		await logTransaction(env, user.id || chatId, pack.coins, 'stars_coins');
	}
	if (pack.premiumDays) grantPremium(user, pack.premiumDays);

	user.starsPurchases.push({
		payload: pack.id,
		stars: sp.total_amount,
		charge_id: sp.telegram_payment_charge_id,
		provider_charge_id: sp.provider_payment_charge_id,
		ts: Date.now(),
		status: 'ok',
	});

	await trackEconomy(env, sp.total_amount, 'stats_stars_total');
	await trackEconomy(env, 1, 'stats_purchases_total');

	await saveUser(env, chatId, user);
	await checkAchievements(env, chatId, user, token);

	let confirmation = t(lang, 'msg_payment_received', { amount: sp.total_amount });
	if (pack.coins) confirmation += t(lang, 'msg_payment_coins', { coins: pack.coins });
	if (pack.premiumDays) confirmation += t(lang, 'msg_payment_premium', { days: pack.premiumDays });

	confirmation += t(lang, 'msg_payment_balance', { balance: user.wallet.coins });

	if (user.wallet.isPremium) {
		const daysLeft = Math.ceil((user.wallet.premiumUntil - Date.now()) / 86400000);
		confirmation += t(lang, 'msg_payment_premium_expires', { days: daysLeft });
	}

	await sendMessage(chatId, confirmation, token);

	if (adminId) {
		await sendMessage(
			adminId,
			t('en', 'admin_alert_new_sale', {
				chatId,
				label: t('en', pack.label),
				amount: sp.total_amount,
				chargeId: sp.telegram_payment_charge_id,
			}),
			token,
		);
	}
}

export async function refundUserPurchase(chatId, chargeId, env) {
	const token = env.BOT_TOKEN;
	const { refundStarPayment } = await import('../lib/telegram.js');

	const result = await refundStarPayment(chatId, chargeId, token);
	if (result?.ok) {
		let user = await getUser(env, chatId); // Relational profile lookup
		let lang = 'en';
		if (user) {
			user = migrateUser(user, chatId, env.ADMIN_ID?.toString());
			lang = user.profile?.botLang || 'en';
			const purchase = user.starsPurchases.find((p) => p.charge_id === chargeId);
			if (purchase) purchase.status = 'refunded';
			await saveUser(env, chatId, user);
		}
		await sendMessage(chatId, t(lang, 'msg_payment_refunded'), token);
		return true;
	}
	return false;
}
