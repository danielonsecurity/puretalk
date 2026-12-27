// src/handlers/callbacks/games/arcade.js

import {
	getDailyNetLoss,
	updateDailyNetLoss,
	getDynamicAllowedLoss,
	getUser,
	saveUser,
	trackEconomy,
	logTransaction,
	getRoomRoster,
	resolveIdentity,
} from '../../../lib/db.js';
import { sendMessageHTML, tg, answerCallback } from '../../../lib/telegram.js';
import { t } from '../../../config/locales.js';
import { compactDisplayName } from '../../../core/user.js';
import { pay, credit, sync } from '../../../core/wallet.js';
import { setBalance } from '../../../lib/db.js';

export async function handleArcadeCallbacks(context) {
	const { env, user, data, chatId, token, msgId, cb, ctx } = context;
	const lang = user.profile.botLang || 'en';

	// Resolve target player to secure system UUID up front
	const userUuid = (await resolveIdentity(env, chatId)) || chatId.toString();

	if (data.startsWith('throw_dice_')) {
		const gameId = data.replace('throw_dice_', '');
		const { ARCADE_GAMES } = await import('../../../config/constants.js');
		const game = ARCADE_GAMES[gameId];

		if (!game) return answerCallback(cb.id, token, '❌ Game not found.', true);

		const multiplier = user.arcadeMultiplier || 1;
		const scaledCost = game.cost * multiplier;
		const userCoins = user.wallet.coins || 0;

		if (userCoins < 100 + scaledCost) {
			const errMsg = `❌ You must maintain at least 100 🪙 in your wallet to gamble (Current Balance: ${userCoins} 🪙).`;
			return answerCallback(cb.id, token, errMsg, true);
		}

		const isPremium = user.wallet?.isPremium || false;
		const allowedLossToday = getDynamicAllowedLoss(userCoins, isPremium);
		const netLoss = await getDailyNetLoss(env.DB, userUuid);

		if (netLoss + scaledCost > allowedLossToday) {
			const alertText =
				`❌ Daily Limit Reached!\n\n` +
				`Your allowed loss limit for today is ${allowedLossToday} 🪙.\n` +
				`You have already lost ${netLoss} 🪙 today. Try again tomorrow!`;
			return answerCallback(cb.id, token, alertText, true);
		}

		if (!(await pay(env, user, scaledCost, `arcade_wager_${gameId}`))) return answerCallback(cb.id, token, t(user.profile?.botLang || 'en', 'err_low_coins', { amount: scaledCost }), true);
		await saveUser(env, userUuid, user);
		await trackEconomy(env, scaledCost, 'econ_spend_arcade_total');

		await updateDailyNetLoss(env.DB, userUuid, scaledCost);

		const emojiMap = {
			dice: '🎲',
			darts: '🎯',
			hoops: '🏀',
			goal: '⚽',
			bowling: '🎳',
			slots: '🎰',
		};
		const emoji = emojiMap[gameId] || '🎲';

		await answerCallback(cb.id, token);

		// sendDice works on both platforms (the web transport rolls the value).
		const res = await tg('sendDice', { chat_id: chatId, emoji: emoji }, token);
		const rollVal = res?.result?.dice?.value;
		const originalMsgId = res?.result?.message_id;

		if (!rollVal) {
			await credit(env, userUuid, scaledCost, `arcade_refund_${gameId}`);
			await sync(env, user);
			await updateDailyNetLoss(env.DB, userUuid, -scaledCost);
			return sendMessageHTML(chatId, '❌ Connection issue. Bet refunded.', token);
		}

		let prize = 0;
		if (gameId === 'slots') {
			const val0 = (rollVal - 1) & 3;
			const val1 = ((rollVal - 1) >> 2) & 3;
			const val2 = ((rollVal - 1) >> 4) & 3;

			if (val0 === val1 && val1 === val2) {
				if (val0 === 3) prize = game.payouts.jackpot;
				else prize = game.payouts.threeKind;
			} else if (val0 === val1 || val1 === val2 || val0 === val2) {
				prize = game.payouts.twoKind;
			}
		} else {
			prize = game.payouts[rollVal] || 0;
		}

		let scaledPrize = prize * multiplier;

		if (scaledPrize > 0) {
			const freshUser = await getUser(env, userUuid);
			if (freshUser) {
				setBalance(user, freshUser.wallet.coins);
			}

			user.wallet.coins += scaledPrize;
			await logTransaction(env, userUuid, scaledPrize, `arcade_payout_${gameId}`);
			await saveUser(env, userUuid, user);
			await trackEconomy(env, scaledPrize, 'econ_gen_arcade_win');

			await updateDailyNetLoss(env.DB, userUuid, -scaledPrize);
		}

		const net = scaledPrize - scaledCost;
		const netSign = net >= 0 ? '+' : '';

		const lName = t(lang, game.name);
		const winText = scaledPrize > 0 ? `🎉 <b>Win! +${scaledPrize} 🪙</b>` : `💸 <b>No Win</b>`;

		let rollVisual = emoji;
		if (gameId === 'slots') {
			const val0 = (rollVal - 1) & 3;
			const val1 = ((rollVal - 1) >> 2) & 3;
			const val2 = ((rollVal - 1) >> 4) & 3;
			const slotEmojis = ['🍒', '🍋', '🍊', '🔔'];
			rollVisual = `[ ${slotEmojis[val0]} ${slotEmojis[val1]} ${slotEmojis[val2]} ]`;
		} else if (gameId === 'dice') {
			rollVisual = ['🎲', '⚀', '⚁', '⚂', '⚃', '⚄', '⚅'][rollVal] || '🎲';
		} else {
			rollVisual = `[ ${rollVal} ]`;
		}

		const feedback =
			`🎰 <b>Arcade: ${lName}</b>\n\n` +
			`🎲 Roll: <b>${rollVisual}</b>\n` +
			`💵 Wager: <b>-${scaledCost} 🪙</b>\n` +
			`Result: ${winText}\n` +
			`📈 Net: <b>${netSign}${net} 🪙</b>\n\n` +
			`💰 New Balance: <b>${user.wallet.coins} 🪙</b>`;

		const arcadeActionButtons = [
			[
				{ text: '🔄 Play Again', callback_data: `throw_dice_${gameId}` },
				{ text: '⬅️ Back to Casino', callback_data: 'group_arcade' },
			],
		];

		await sendMessageHTML(chatId, feedback, env.BOT_TOKEN, {
			reply_markup: { inline_keyboard: arcadeActionButtons },
		});

		let targets = [];
		if (user.groupId) {
			const roster = await getRoomRoster(env, user.groupId);
			targets = roster.map((r) => ({ id: r.split('|')[0], lang: r.split('|')[1] || 'en' })).filter((t) => t.id !== userUuid);
		} else if (user.partnerId) {
			const pData = await getUser(env, user.partnerId);
			if (pData) {
				targets.push({ id: user.partnerId, lang: pData.profile?.botLang || 'en' });
			}
		}

		const isGhostActive = user.ghostEnabled && (user.wallet?.isPremium || (user.ghostUntil || 0) > Date.now());

		const broadcastPromises = targets.map(async (tgt) => {
			const tLang = tgt.lang;
			const gameAction = t(tLang, `game_action_${gameId}`) || t(tLang, 'game_action_default');

			let nameLabel = '';
			if (isGhostActive && user.groupId) {
				const { getObserverGhostIndex } = await import('../../../lib/db.js');
				const gIdx = getObserverGhostIndex(user.groupId, userUuid, tgt.id, user.ghostSalt || 0);
				nameLabel = `👻 <b>Ghost_${gIdx}</b>`;
			} else {
				nameLabel = compactDisplayName(user, tLang);
			}

			let outcomeStr = '';
			if (scaledPrize > 0) {
				outcomeStr = t(tLang, 'game_outcome_win', { name: nameLabel, action: gameAction, prize: scaledPrize, roll: rollVal });
			} else {
				outcomeStr = t(tLang, 'game_outcome_loss', { name: nameLabel, action: gameAction, cost: scaledCost, roll: rollVal });
			}

			if (outcomeStr.startsWith('game_outcome_')) {
				outcomeStr =
					scaledPrize > 0
						? `🎰 ${nameLabel} rolled a <b>${rollVal}</b> in ${t(tLang, game.name)} and won <b>${scaledPrize} 🪙</b>!`
						: `🎰 ${nameLabel} rolled a <b>${rollVal}</b> in ${t(tLang, game.name)} (No win).`;
			}

			await sendMessageHTML(tgt.id, outcomeStr, token).catch(() => {});

			if (originalMsgId) {
				await tg(
					'copyMessage',
					{ chat_id: tgt.id, from_chat_id: chatId, message_id: originalMsgId, _dice: { emoji, value: rollVal } },
					token,
				).catch(() => {});
			}
		});

		if (ctx?.waitUntil) ctx.waitUntil(Promise.allSettled(broadcastPromises));
		return;
	}

	if (data.startsWith('arcade_mult_')) {
		const multVal = parseInt(data.replace('arcade_mult_', ''), 10);
		user.arcadeMultiplier = multVal;
		await saveUser(env, userUuid, user);

		await answerCallback(cb.id, token, `⚙️ Multiplier set to ${multVal}x`);

		const { sendArcadeMenu } = await import('../../../ui/chat.js');
		return sendArcadeMenu(chatId, user, token, msgId);
	}
}
