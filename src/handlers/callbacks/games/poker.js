// src/handlers/callbacks/games/poker.js

import {
	getPokerTable,
	initPokerLobby,
	joinPokerTable,
	leavePokerTable,
	startPokerHand,
	handlePokerAction,
	broadcastTableUpdate,
	turnPrompt,
	raiseMenu,
	POKER_BUY_IN,
} from '../../../games/poker.js';
import { resolveIdentity } from '../../../lib/db.js';
import { answerCallback, sendMenuOrEdit } from '../../../lib/telegram.js';
import { playerName } from '../../../games/helpers.js';

const ERRORS = {
	poker_err_insufficient_coins: `❌ You need ${POKER_BUY_IN} 🪙 to buy in.`,
	poker_err_table_full: '❌ The table is full (6 seats).',
	poker_err_hand_running: '⏳ A hand is in progress. Join when it ends.',
	poker_err_no_lobby: '❌ There is no table here.',
	not_your_turn: '⏳ It is not your turn.',
	cannot_check: '❌ You cannot check: there is a bet to call.',
	raise_too_small: '❌ That raise is below the minimum.',
	not_in_hand: '❌ You are not in this hand.',
	no_hand: '❌ No hand is running.',
	not_enough_players: '❌ At least 2 players with chips are needed.',
};

const after = (data, prefix) => data.slice(prefix.length);

export async function handlePokerCallbacks(context) {
	const { env, user, data, chatId, token, msgId, cb } = context;
	const userUuid = String(user.id || (await resolveIdentity(env, chatId)) || chatId);
	const answer = (text, alert = false) => answerCallback(cb.id, token, text, alert);
	const removeButtons = () => sendMenuOrEdit(chatId, '✔️', [], token, msgId, 'HTML').catch(() => {});

	if (data.startsWith('poker_init_')) {
		const roomId = after(data, 'poker_init_');
		const init = await initPokerLobby(env, roomId, userUuid);
		const res = await joinPokerTable(env, roomId, userUuid, playerName(user));
		await answer(res.success ? (init.success ? '🎰 Table opened!' : '🤝 Joined the table') : ERRORS[res.err] || '❌', !res.success);
		const table = await getPokerTable(env.DB, roomId);
		if (table) await broadcastTableUpdate(env, table, token);
		return;
	}

	if (data.startsWith('poker_join_')) {
		const roomId = after(data, 'poker_join_');
		const res = await joinPokerTable(env, roomId, userUuid, playerName(user));
		if (!res.success) return answer(ERRORS[res.err] || '❌', true);
		await answer(res.alreadyIn ? '✅ You are already seated.' : `🤝 Bought in for ${POKER_BUY_IN} 🪙`);
		if (!res.alreadyIn) await broadcastTableUpdate(env, res.table, token);
		return;
	}

	if (data.startsWith('poker_leave_')) {
		const roomId = after(data, 'poker_leave_');
		const res = await leavePokerTable(env, roomId, userUuid, token);
		return answer(res.success ? '🚶 You left the table. Your chips are back in your wallet.' : '❌ You are not seated.', true);
	}

	if (data.startsWith('poker_start_')) {
		const roomId = after(data, 'poker_start_');
		const table = await getPokerTable(env.DB, roomId);
		if (!table) return answer(ERRORS.poker_err_no_lobby, true);
		if (table.hostId !== userUuid) return answer('❌ Only the host 👑 can deal.', true);
		const r = await startPokerHand(env, roomId, token);
		return answer(r.ok ? '🃏 Dealing…' : ERRORS[r.error] || '❌', !r.ok);
	}

	const play = data.match(/^poker_play_(check|call|fold)_(.+)$/);
	if (play) {
		const r = await handlePokerAction(env, play[2], userUuid, play[1], 0, token);
		if (!r.ok) return answer(ERRORS[r.error] || '❌', true);
		await answer();
		return removeButtons();
	}

	if (data.startsWith('poker_play_raisemenu_') || data.startsWith('poker_play_back_')) {
		const isRaise = data.startsWith('poker_play_raisemenu_');
		const roomId = after(data, isRaise ? 'poker_play_raisemenu_' : 'poker_play_back_');
		const table = await getPokerTable(env.DB, roomId);
		const view = table && (isRaise ? raiseMenu(table, userUuid) : turnPrompt(table, userUuid));
		if (!view) return answer(ERRORS.not_your_turn, true);
		await answer();
		return sendMenuOrEdit(chatId, view.text, view.buttons, token, msgId, 'HTML');
	}

	if (data.startsWith('poker_raiseval_')) {
		const payload = after(data, 'poker_raiseval_');
		const cut = payload.lastIndexOf('_');
		const r = await handlePokerAction(env, payload.slice(0, cut), userUuid, 'raise', parseInt(payload.slice(cut + 1), 10), token);
		if (!r.ok) return answer(ERRORS[r.error] || '❌', true);
		await answer();
		return removeButtons();
	}
}
