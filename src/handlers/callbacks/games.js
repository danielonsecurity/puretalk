// src/handlers/callbacks/games.js

import { handleArcadeCallbacks } from './games/arcade.js';
import { handleBlackjackCallbacks } from './games/blackjack.js';
import { handleSpinCallbacks } from './games/spin_bottle.js';
import { handleWerewolfCallbacks } from './games/werewolf.js';
import { handlePokerCallbacks } from './games/poker.js';
import { handleMasqueradeCallbacks } from './games/masquerade.js';

export async function handleGameCallbacks(context) {
	const { data } = context;

	// 1. Arcade dice throws & multipliers
	if (data.startsWith('throw_dice_') || data.startsWith('arcade_mult_')) {
		return await handleArcadeCallbacks(context);
	}

	// 2. Blackjack hits, stands, and init
	if (data === 'play_blackjack' || data.startsWith('bj_')) {
		return await handleBlackjackCallbacks(context);
	}

	// 3. Spin the bottle wagers and task choices
	if (data === 'game_spin' || data.startsWith('game_choice:')) {
		return await handleSpinCallbacks(context);
	}

	// 4. Werewolf modular callbacks
	const resetBtn = /^game_reset_(werewolf|poker|masquerade)$/.exec(data);
	if (resetBtn) {
		const { answerCallback } = await import('../../lib/telegram.js');
		if (!context.user.groupId) return answerCallback(context.cb.id, context.token, '❌ You are not in a room.', true);
		const { resetRoomGamesFor } = await import('../../games/reset.js');
		const text = await resetRoomGamesFor(context.env, context.user, context.user.groupId, resetBtn[1]);
		return answerCallback(context.cb.id, context.token, text.replace(/<[^>]+>/g, ''), true);
	}

	if (data.startsWith('ww_')) {
		return await handleWerewolfCallbacks(context);
	}

	// 5. Texas Hold'em Poker callbacks
	if (data.startsWith('poker_')) {
		return await handlePokerCallbacks(context);
	}

	// 6. The Masquerade callbacks
	if (data.startsWith('masq_')) {
		return await handleMasqueradeCallbacks(context);
	}
}
