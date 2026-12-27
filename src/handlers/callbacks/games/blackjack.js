// src/handlers/callbacks/games/blackjack.js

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
import { sendMessageHTML, tg, answerCallback, sendMenuOrEdit } from '../../../lib/telegram.js';
import { t } from '../../../config/locales.js';
import { compactDisplayName } from '../../../core/user.js';
import { createDeck } from '../../../games/helpers.js';
import { pay } from '../../../core/wallet.js';
import { setBalance } from '../../../lib/db.js';

export async function handleBlackjackCallbacks(context) {
	const { env, user, data, chatId, token, msgId, cb } = context;
	const lang = user.profile.botLang || 'en';

	const userUuid = (await resolveIdentity(env, chatId)) || chatId.toString();

	if (data === 'play_blackjack') {
		await answerCallback(cb.id, token);
		return playBlackjackInit(env, userUuid, user, token, msgId);
	}

	if (data === 'bj_hit' || data === 'bj_stand') {
		await answerCallback(cb.id, token);
		return playBlackjackTurn(env, userUuid, user, token, msgId, data === 'bj_hit');
	}
}

function calculateHand(hand) {
	let value = 0;
	let aces = 0;
	for (const card of hand) {
		if (card.value === 'A') {
			aces++;
			value += 11;
		} else if (['K', 'Q', 'J'].includes(card.value)) {
			value += 10;
		} else {
			value += parseInt(card.value, 10);
		}
	}
	while (value > 21 && aces > 0) {
		value -= 10;
		aces--;
	}
	return value;
}

function renderHand(hand, hideFirst = false) {
	if (hideFirst) {
		return `🎴 [?]  ${hand[1].value}${hand[1].suit}`;
	}
	return hand.map((c) => `<code>${c.value}${c.suit}</code>`).join('  ');
}

async function playBlackjackInit(env, userUuid, user, token, msgId) {
	const { ARCADE_GAMES } = await import('../../../config/constants.js');
	const cost = ARCADE_GAMES.blackjack.cost;
	const lang = user.profile.botLang || 'en';

	const multiplier = user.arcadeMultiplier || 1;
	const scaledCost = cost * multiplier;
	const userCoins = user.wallet.coins || 0;

	if (userCoins < 100 + scaledCost) {
		const errMsg = `❌ You must maintain at least 100 🪙 in your wallet to gamble (Current Balance: ${userCoins} 🪙).`;
		return sendMessageHTML(userUuid, `❌ <b>Insufficient Coins:</b>\n\n${errMsg}`, token);
	}

	const isPremium = user.wallet?.isPremium || false;
	const allowedLossToday = getDynamicAllowedLoss(userCoins, isPremium);
	const netLoss = await getDailyNetLoss(env.DB, userUuid);

	if (netLoss + scaledCost > allowedLossToday) {
		const alertText =
			`❌ <b>Daily Limit Reached!</b>\n\n` +
			`Your allowed loss limit for today is <b>${allowedLossToday} 🪙</b>.\n` +
			`You have already lost <b>${netLoss} 🪙</b> today. Try again tomorrow!`;
		return sendMessageHTML(userUuid, alertText, token);
	}

	if (!(await pay(env, user, scaledCost, 'blackjack_wager'))) return sendMessageHTML(userUuid, t(user.profile?.botLang || 'en', 'err_low_coins', { amount: scaledCost }), token);
	await saveUser(env, userUuid, user);
	await trackEconomy(env, scaledCost, 'econ_spend_arcade_total');

	await updateDailyNetLoss(env.DB, userUuid, scaledCost);

	const deck = createDeck();
	const playerHand = [deck.pop(), deck.pop()];
	const dealerHand = [deck.pop(), deck.pop()];

	const playerVal = calculateHand(playerHand);
	const state = { deck, playerHand, dealerHand, cost: scaledCost };

	if (playerVal === 21) {
		return resolveBlackjack(env, userUuid, user, state, token, msgId, true);
	}

	await env.DB.prepare(
		`INSERT OR REPLACE INTO blackjack_games (user_id, deck, player_hand, dealer_hand, cost, created_at)
		 VALUES (?, ?, ?, ?, ?, ?)`,
	)
		.bind(userUuid, JSON.stringify(state.deck), JSON.stringify(state.playerHand), JSON.stringify(state.dealerHand), state.cost, Date.now())
		.run();

	const msgTxt =
		t(lang, 'bj_title_interactive') +
		'\n\n' +
		t(lang, 'bj_your_hand', { cards: renderHand(playerHand), val: playerVal }) +
		'\n' +
		t(lang, 'bj_dealer_hand', { cards: renderHand(dealerHand, true) }) +
		'\n\n' +
		t(lang, 'bj_interactive_instruction');

	const buttons = [
		[
			{ text: t(lang, 'btn_hit'), callback_data: 'bj_hit' },
			{ text: t(lang, 'btn_stand'), callback_data: 'bj_stand' },
		],
		[{ text: t(lang, 'btn_back_chat'), callback_data: 'back_chat' }],
	];

	await sendMenuOrEdit(userUuid, msgTxt, buttons, token, msgId, 'HTML');
}

async function playBlackjackTurn(env, userUuid, user, token, msgId, isHit) {
	const lang = user.profile.botLang || 'en';

	const stateRow = await env.DB.prepare('SELECT * FROM blackjack_games WHERE user_id = ?').bind(userUuid).first();
	const state = stateRow
		? {
				deck: JSON.parse(stateRow.deck),
				playerHand: JSON.parse(stateRow.player_hand),
				dealerHand: JSON.parse(stateRow.dealer_hand),
				cost: stateRow.cost,
			}
		: null;

	if (!state) {
		return sendMessageHTML(userUuid, t(lang, 'bj_session_expired'), token);
	}

	if (isHit) {
		const card = state.deck.pop();
		state.playerHand.push(card);

		const playerVal = calculateHand(state.playerHand);

		if (playerVal > 21) {
			await env.DB.prepare('DELETE FROM blackjack_games WHERE user_id = ?').bind(userUuid).run();

			const dealerVal = calculateHand(state.dealerHand);

			const msgTxt =
				t(lang, 'bj_title_bust') +
				'\n\n' +
				t(lang, 'bj_your_hand', { cards: renderHand(state.playerHand), val: playerVal }) +
				'\n' +
				t(lang, 'bj_dealer_hand_val', { cards: renderHand(state.dealerHand), val: dealerVal }) +
				'\n\n' +
				t(lang, 'bj_bust_loss', { cost: state.cost }) +
				'\n' +
				t(lang, 'bj_balance_display', { balance: user.wallet.coins });

			const buttons = [
				[{ text: t(lang, 'btn_play_again'), callback_data: 'play_blackjack' }],
				[{ text: t(lang, 'btn_back_chat'), callback_data: 'back_chat' }],
			];

			await sendMenuOrEdit(userUuid, msgTxt, buttons, token, msgId, 'HTML');
			await broadcastBlackjack(env, user, 'loss', state.cost, 0, state.playerHand, state.dealerHand, playerVal, dealerVal, token, userUuid);
		} else if (playerVal === 21) {
			return resolveBlackjack(env, userUuid, user, state, token, msgId, false);
		} else {
			await env.DB.prepare(
				`INSERT INTO blackjack_games (user_id, deck, player_hand, dealer_hand, cost, created_at)
				 VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT(user_id) DO UPDATE SET
					deck = excluded.deck,
					player_hand = excluded.player_hand,
					dealer_hand = excluded.dealer_hand,
					cost = excluded.cost,
					created_at = excluded.created_at`,
			)
				.bind(
					userUuid,
					JSON.stringify(state.deck),
					JSON.stringify(state.playerHand),
					JSON.stringify(state.dealerHand),
					state.cost,
					Date.now(),
				)
				.run();

			const msgTxt =
				t(lang, 'bj_title_interactive') +
				'\n\n' +
				t(lang, 'bj_your_hand', { cards: renderHand(state.playerHand), val: playerVal }) +
				'\n' +
				t(lang, 'bj_dealer_hand', { cards: renderHand(state.dealerHand, true) }) +
				'\n\n' +
				t(lang, 'bj_interactive_instruction');

			const buttons = [
				[
					{ text: t(lang, 'btn_hit'), callback_data: 'bj_hit' },
					{ text: t(lang, 'btn_stand'), callback_data: 'bj_stand' },
				],
				[{ text: t(lang, 'btn_back_chat'), callback_data: 'back_chat' }],
			];

			await sendMenuOrEdit(userUuid, msgTxt, buttons, token, msgId, 'HTML');
		}
	} else {
		return resolveBlackjack(env, userUuid, user, state, token, msgId, false);
	}
}

async function resolveBlackjack(env, userUuid, user, state, token, msgId, naturalBJ = false) {
	const lang = user.profile.botLang || 'en';

	await env.DB.prepare('DELETE FROM blackjack_games WHERE user_id = ?').bind(userUuid).run();

	const playerVal = calculateHand(state.playerHand);
	let dealerVal = calculateHand(state.dealerHand);

	while (dealerVal < 17) {
		const card = state.deck.pop();
		state.dealerHand.push(card);
		dealerVal = calculateHand(state.dealerHand);
	}

	const { ARCADE_GAMES } = await import('../../../config/constants.js');
	const game = ARCADE_GAMES.blackjack;
	const multiplier = user.arcadeMultiplier || 1;

	let result = 'loss';
	let prize = 0;

	if (playerVal <= 21) {
		if (dealerVal > 21) {
			result = naturalBJ ? 'win_bj' : 'win';
		} else if (playerVal > dealerVal) {
			result = naturalBJ ? 'win_bj' : 'win';
		} else if (playerVal === dealerVal) {
			result = 'push';
		}
	}

	if (result === 'win_bj') {
		prize = game.payouts.blackjack * multiplier;
	} else if (result === 'win') {
		prize = game.payouts.win * multiplier;
	} else if (result === 'push') {
		prize = state.cost;
	}

	if (prize > 0) {
		const freshUser = await getUser(env, userUuid);
		if (freshUser) {
			setBalance(user, freshUser.wallet.coins);
		}

		user.wallet.coins += prize;
		const { logTransaction } = await import('../../../lib/db.js');
		await logTransaction(env, userUuid, prize, 'blackjack_payout');
		await saveUser(env, userUuid, user);
		await trackEconomy(env, prize, 'econ_gen_arcade_win');

		await updateDailyNetLoss(env.DB, userUuid, -prize);
	}

	let statusTxt = '';
	if (result === 'win_bj') {
		statusTxt = t(lang, 'bj_win_blackjack', { prize });
	} else if (result === 'win') {
		statusTxt = t(lang, 'bj_win', { prize });
	} else if (result === 'push') {
		statusTxt = t(lang, 'bj_push', { cost: state.cost });
	} else {
		statusTxt = t(lang, 'bj_loss', { cost: state.cost });
	}

	const msgTxt =
		t(lang, 'bj_title_results') +
		'\n\n' +
		t(lang, 'bj_your_hand', { cards: renderHand(state.playerHand), val: playerVal }) +
		'\n' +
		t(lang, 'bj_dealer_hand_val', { cards: renderHand(state.dealerHand), val: dealerVal }) +
		'\n\n' +
		statusTxt +
		'\n' +
		t(lang, 'bj_balance_display', { balance: user.wallet.coins });

	const buttons = [
		[{ text: t(lang, 'btn_play_again'), callback_data: 'play_blackjack' }],
		[{ text: t(lang, 'btn_back_chat'), callback_data: 'back_chat' }],
	];

	await sendMenuOrEdit(userUuid, msgTxt, buttons, token, msgId, 'HTML');
	await broadcastBlackjack(env, user, result, state.cost, prize, state.playerHand, state.dealerHand, playerVal, dealerVal, token, userUuid);
}

async function broadcastBlackjack(env, user, result, cost, prize, playerHand, dealerHand, playerVal, dealerVal, token, userUuid) {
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

	if (targets.length === 0) return;

	const isGhostActive = user.ghostEnabled && (user.wallet?.isPremium || (user.ghostUntil || 0) > Date.now());

	const promises = targets.map(async (tgt) => {
		const tLang = tgt.lang;

		let nameLabel = '';
		if (isGhostActive && user.groupId) {
			const { getObserverGhostIndex } = await import('../../../lib/db.js');
			const gIdx = getObserverGhostIndex(user.groupId, userUuid, tgt.id, user.ghostSalt || 0);
			nameLabel = `👻 <b>Ghost_${gIdx}</b>`;
		} else {
			nameLabel = compactDisplayName(user, tLang);
		}

		let statusTxt = '';
		if (result === 'win_bj') {
			statusTxt = t(tLang, 'bj_win_blackjack', { prize });
		} else if (result === 'win') {
			statusTxt = t(tLang, 'bj_win', { prize });
		} else if (result === 'push') {
			statusTxt = t(tLang, 'bj_push', { cost });
		} else {
			statusTxt = t(tLang, 'bj_loss', { cost });
		}

		if (statusTxt.startsWith('bj_')) {
			if (result === 'win_bj') statusTxt = `won <b>${prize} 🪙</b> with a Natural Blackjack! 🃏`;
			else if (result === 'win') statusTxt = `won <b>${prize} 🪙</b> in Blackjack! 🃏`;
			else if (result === 'push') statusTxt = `pushed (Refunded: <b>${cost} 🪙</b>)`;
			else statusTxt = `lost <b>${cost} 🪙</b> in Blackjack.`;
		} else {
			statusTxt = statusTxt.replace(/Your balance is.*/i, '').trim();
		}

		const msgText =
			`🃏 ${nameLabel} played Blackjack:\n` +
			`├ Player Hand: ${renderHand(playerHand)} (${playerVal})\n` +
			`├ Dealer Hand: ${renderHand(dealerHand)} (${dealerVal})\n` +
			`└ Result: ${statusTxt}`;

		await sendMessageHTML(tgt.id, msgText, token).catch(() => {});
	});

	await Promise.allSettled(promises);
}
