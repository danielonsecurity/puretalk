// src/handlers/callbacks/games/masquerade.js

import { getMasqGame, saveMasqGame, recordMasqVote, getMasqVotes, getUser, saveUser, getRoomRoster } from '../../../lib/db.js';
import { sendMessageHTML, sendMenu, tg, answerCallback } from '../../../lib/telegram.js';
import { t } from '../../../config/locales.js';
import { esc } from '../../../lib/utils.js';
import { playerName } from '../../../games/helpers.js';
import { resolveIdentity } from '../../../lib/db.js';

const MASQ_LOBBY_MIN_PLAYERS = 4;

export async function handleMasqueradeCallbacks(context) {
	const { env, user, data, chatId, token, msgId, cb } = context;
	const lang = user.profile.botLang || 'en';

	const userUuid = String(user.id || (await resolveIdentity(env, chatId)) || chatId);

	if (data.startsWith('masq_init_')) {
		const roomId = data.replace('masq_init_', '');
		await answerCallback(cb.id, token);

		const { initMasqLobby, joinMasqTable, broadcastMasqLobbyUpdate } = await import('../../../games/masquerade.js');
		const initRes = await initMasqLobby(env, roomId, userUuid);

		if (initRes.success || initRes.err === 'masq_err_active') {
			const pName = playerName(user);
			await joinMasqTable(env, roomId, userUuid, pName);

			const game = await getMasqGame(env.DB, roomId);
			if (game) {
				await tg('deleteMessage', { chat_id: chatId, message_id: msgId }, token).catch(() => {});
				await broadcastMasqLobbyUpdate(env, game, token);
			}
		}
		return;
	}

	if (data.startsWith('masq_join_')) {
		const roomId = data.replace('masq_join_', '');
		const pName = playerName(user);

		const { joinMasqTable, broadcastMasqLobbyUpdate } = await import('../../../games/masquerade.js');
		const res = await joinMasqTable(env, roomId, userUuid, pName);

		if (res.success) {
			await answerCallback(cb.id, token, res.alreadyIn ? '✅ You are already seated!' : '🎭 You joined the Masquerade!');

			const game = await getMasqGame(env.DB, roomId);
			if (game) {
				await broadcastMasqLobbyUpdate(env, game, token);
			}
		} else {
			const errMsg = res.err === 'poker_err_insufficient_coins' ? '❌ Need 15 🪙 to buy in!' : '❌ Error joining game.';
			return answerCallback(cb.id, token, errMsg, true);
		}
		return;
	}

	if (data.startsWith('masq_leave_')) {
		const roomId = data.replace('masq_leave_', '');
		const { leaveMasqTable, broadcastMasqLobbyUpdate } = await import('../../../games/masquerade.js');
		await leaveMasqTable(env, roomId, userUuid);

		await answerCallback(cb.id, token, '🚶 You left the game lobby.');

		const game = await getMasqGame(env.DB, roomId);
		if (game) {
			await broadcastMasqLobbyUpdate(env, game, token);
		}
		return;
	}

	if (data.startsWith('masq_start_')) {
		const roomId = data.replace('masq_start_', '');
		const { startMasqGame } = await import('../../../games/masquerade.js');
		const game = await getMasqGame(env.DB, roomId);

		if (!game) return answerCallback(cb.id, token, '❌ Game not found.', true);
		if (game.hostId !== userUuid) {
			return answerCallback(cb.id, token, '❌ Only the game host can start.', true);
		}

		const activeCount = Object.keys(game.players).length;
		if (activeCount < MASQ_LOBBY_MIN_PLAYERS) {
			return answerCallback(cb.id, token, `❌ Need at least ${MASQ_LOBBY_MIN_PLAYERS} players to start.`, true);
		}

		await answerCallback(cb.id, token, '🎭 Shuffling identities...');
		await tg('deleteMessage', { chat_id: chatId, message_id: msgId }, token).catch(() => {});

		await startMasqGame(env, roomId, token);
		return;
	}

	if (data.startsWith('masq_vote_mask_')) {
		const payload = data.replace('masq_vote_mask_', '');
		const lastUnderscore = payload.lastIndexOf('_');
		const roomId = payload.substring(0, lastUnderscore);
		const targetPlayerId = payload.substring(lastUnderscore + 1);

		const table = await getMasqGame(env.DB, roomId);

		if (!table || table.status !== 'voting') {
			return answerCallback(cb.id, token, '❌ Guessing phase not active.', true);
		}

		const maskOwner = table.players[targetPlayerId];
		const realOwnerId = maskOwner.mockUserId;
		const realOwner = table.players[realOwnerId];
		const maskNickname =
			realOwner?.realProfile?.nickname && realOwner.realProfile.nickname !== 'identity_anon' && realOwner.realProfile.nickname !== 'Anon'
				? realOwner.realProfile.nickname
				: realOwner?.name || 'Anon';

		const buttons = [];
		let row = [];

		for (const [uid, player] of Object.entries(table.players)) {
			if (player.eliminated) continue;
			if (uid === userUuid) continue;

			row.push({
				text: player.name,
				callback_data: `masq_cast_${roomId}_${targetPlayerId}_${uid}`,
			});
			if (row.length === 2) {
				buttons.push(row);
				row = [];
			}
		}
		if (row.length > 0) buttons.push(row);
		buttons.push([{ text: '⬅️ Back to Ballots', callback_data: `masq_back_ballots_${roomId}` }]);

		const txt = `🎭 <b>Who is wearing the mask of @${esc(maskNickname)}?</b>\n\nSelect the actual player you believe is behind this identity:`;
		await answerCallback(cb.id, token);
		await sendMenu(chatId, txt, buttons, token, 'HTML');
		return;
	}

	if (data.startsWith('masq_back_ballots_')) {
		const roomId = data.replace('masq_back_ballots_', '');
		await answerCallback(cb.id, token);
		await tg('deleteMessage', { chat_id: chatId, message_id: msgId }, token).catch(() => {});

		const { triggerPrivateVotingBallots } = await import('../../../games/masquerade.js');
		await triggerPrivateVotingBallots(env, roomId, userUuid, token);
		return;
	}

	if (data.startsWith('masq_cast_')) {
		const payload = data.replace('masq_cast_', '');

		const lastUnderscore = payload.lastIndexOf('_');
		const guessedUserId = payload.substring(lastUnderscore + 1);

		const remaining = payload.substring(0, lastUnderscore);
		const secondToLastUnderscore = remaining.lastIndexOf('_');

		const roomId = remaining.substring(0, secondToLastUnderscore);
		const targetPlayerId = remaining.substring(secondToLastUnderscore + 1);

		await recordMasqVote(env.DB, roomId, userUuid, targetPlayerId, guessedUserId);

		await answerCallback(cb.id, token, '✅ Guess registered!');
		await tg('deleteMessage', { chat_id: chatId, message_id: msgId }, token).catch(() => {});

		const game = await getMasqGame(env.DB, roomId);
		const guessedName = game?.players[guessedUserId]?.name || 'Anon';
		await sendMessageHTML(chatId, `🗳️ <b>Vote Registered:</b> You guessed <b>${esc(guessedName)}</b>.`, token);
		return;
	}
}
