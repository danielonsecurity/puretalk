// src/handlers/callbacks/games/werewolf.js

import { getWwGame, saveWwGame, joinWwLobby, leaveWwLobby, startWwGame, processTimeoutTransition } from '../../../games/werewolf.js';
import { getUser, saveUser, resolveIdentity } from '../../../lib/db.js';
import { sendMessageHTML, tg, answerCallback, sendMenu } from '../../../lib/telegram.js';
import { t } from '../../../config/locales.js';
import { esc } from '../../../lib/utils.js';
import { playerName } from '../../../games/helpers.js';

export async function handleWerewolfCallbacks(context) {
	const { env, user, data, chatId, token, msgId, cb } = context;
	const lang = user.profile.botLang || 'en';

	const userUuid = String(user.id || (await resolveIdentity(env, chatId)) || chatId);

	const isLobbyInit = data.startsWith('ww_init_');
	if (isLobbyInit) {
		const isNsfw = data.startsWith('ww_init_nsfw_');
		const roomId = data.replace(isNsfw ? 'ww_init_nsfw_' : 'ww_init_sfw_', '');
		await answerCallback(cb.id, token);

		const { initWwLobby } = await import('../../../games/werewolf.js');
		await initWwLobby(env, roomId, userUuid, isNsfw ? 'nsfw' : 'sfw');
		return;
	}

	const lobbyPrefix = ['ww_join_', 'ww_leave_', 'ww_start_'].find((p) => data.startsWith(p));
	if (lobbyPrefix) {
		const action = data.split('_')[1];
		const roomId = data.replace(lobbyPrefix, '');
		const name = playerName(user);

		if (action === 'join') {
			const res = await joinWwLobby(env, roomId, userUuid, name, cb.id, token);
			if (res.success) {
				await answerCallback(cb.id, token, res.alreadyIn ? t(lang, 'ww_already_in_lobby') : t(lang, 'ww_joined_lobby'));
			} else {
				await answerCallback(cb.id, token, res.err, true);
			}
			return;
		}

		if (action === 'leave') {
			await leaveWwLobby(env, roomId, userUuid, name, token);
			await answerCallback(cb.id, token, t(lang, 'ww_left_lobby'));
			return;
		}

		if (action === 'start') {
			const game = await getWwGame(env.DB, roomId);
			if (!game) return answerCallback(cb.id, token, t(lang, 'ww_err_no_lobby'), true);
			if (game.hostId !== userUuid) {
				return answerCallback(cb.id, token, t(lang, 'ww_err_host_only'), true);
			}

			await answerCallback(cb.id, token);
			await startWwGame(env, roomId, token);
			return;
		}
	}

	// Jury Voting
	if (data.startsWith('ww_vyes_') || data.startsWith('ww_vno_')) {
		const isYes = data.startsWith('ww_vyes_');
		const prefix = isYes ? 'ww_vyes_' : 'ww_vno_';
		const payload = data.replace(prefix, '');

		const lastUnderscore = payload.lastIndexOf('_');
		const groupId = payload.substring(0, lastUnderscore);
		const targetId = payload.substring(lastUnderscore + 1);

		const game = await getWwGame(env.DB, groupId);
		if (!game || game.status !== 'playing') {
			return answerCallback(cb.id, token, t(lang, 'ww_err_game_over'), true);
		}

		if (userUuid === targetId.toString()) {
			return answerCallback(cb.id, token, '❌ You cannot vote on your own challenge!', true);
		}

		const actionType = isYes ? 'verify_yes' : 'verify_no';

		await env.DB.prepare(
			"DELETE FROM werewolf_actions WHERE group_id = ? AND voter_id = ? AND action_type IN ('verify_yes', 'verify_no') AND target_id = ?",
		)
			.bind(groupId, userUuid, targetId.toString())
			.run();

		await env.DB.prepare(
			`INSERT INTO werewolf_actions (group_id, voter_id, target_id, action_type, created_at)
			 VALUES (?, ?, ?, ?, ?)`,
		)
			.bind(groupId, userUuid, targetId.toString(), actionType, Date.now())
			.run();

		await answerCallback(cb.id, token, '✅ Verification vote registered!');
		await tg('editMessageReplyMarkup', { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } }, token).catch(
			() => {},
		);
		return;
	}

	// Live Actions
	if (
		data.startsWith('ww_kill_') ||
		data.startsWith('ww_inspect_') ||
		data.startsWith('ww_vote_') ||
		data.startsWith('ww_hunter_shoot_') ||
		data.startsWith('ww_complete_')
	) {
		const isHunter = data.startsWith('ww_hunter_shoot_');
		const isChallenge = data.startsWith('ww_complete_');

		const prefix = isHunter ? 'ww_hunter_shoot_' : isChallenge ? 'ww_complete_' : `ww_${data.split('_')[1]}_`;
		const action = isHunter ? 'hunter_shoot' : isChallenge ? 'complete' : data.split('_')[1];

		const payload = data.replace(prefix, '');
		const lastUnderscore = payload.lastIndexOf('_');
		const groupId = payload.substring(0, lastUnderscore);
		const targetId = payload.substring(lastUnderscore + 1);

		const game = await getWwGame(env.DB, groupId);
		if (!game || game.status !== 'playing') {
			return answerCallback(cb.id, token, t(lang, 'ww_err_game_over'), true);
		}

		const me = game.players[userUuid];
		if (!me) return answerCallback(cb.id, token, t(lang, 'ww_err_not_in_game'), true);
		if (!me.alive && !isChallenge) return answerCallback(cb.id, token, t(lang, 'ww_err_dead'), true);

		if (action === 'kill') {
			if (me.role !== 'werewolf') return answerCallback(cb.id, token, t(lang, 'ww_err_not_wolf'), true);

			await env.DB.prepare(
				`INSERT INTO werewolf_actions (group_id, voter_id, target_id, action_type, created_at)
				 VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT(group_id, voter_id, action_type) DO UPDATE SET target_id = excluded.target_id, created_at = excluded.created_at`,
			)
				.bind(groupId, userUuid, targetId.toString(), 'kill', Date.now())
				.run();

			await answerCallback(cb.id, token, t(lang, 'ww_action_registered_toast'));
		} else if (action === 'inspect') {
			if (me.role !== 'detective') return answerCallback(cb.id, token, t(lang, 'ww_err_not_detective'), true);

			const targetPlayer = game.players[targetId];
			if (!targetPlayer) return answerCallback(cb.id, token, t(lang, 'ww_err_player_not_found'), true);

			const isWolf = targetPlayer.role === 'werewolf';
			const roleRevealKey = isWolf ? `ww_reveal_wolf_${game.type}` : `ww_reveal_safe_${game.type}`;

			await answerCallback(cb.id, token);
			await sendMessageHTML(chatId, `🔍 <b>Inspection Result:</b>\n\n${t(lang, roleRevealKey, { name: esc(targetPlayer.name) })}`, token);

			await env.DB.prepare(
				`INSERT INTO werewolf_actions (group_id, voter_id, target_id, action_type, created_at)
				 VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT(group_id, voter_id, action_type) DO UPDATE SET target_id = excluded.target_id, created_at = excluded.created_at`,
			)
				.bind(groupId, userUuid, targetId.toString(), 'inspect', Date.now())
				.run();
		} else if (action === 'vote') {
			await env.DB.prepare(
				`INSERT INTO werewolf_actions (group_id, voter_id, target_id, action_type, created_at)
				 VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT(group_id, voter_id, action_type) DO UPDATE SET target_id = excluded.target_id, created_at = excluded.created_at`,
			)
				.bind(groupId, userUuid, targetId.toString(), 'vote', Date.now())
				.run();

			await answerCallback(cb.id, token, t(lang, 'ww_action_registered_toast'));
		} else if (action === 'complete') {
			const isSubmittedRow = await env.DB.prepare(
				'SELECT pending_challenge_completed FROM werewolf_players WHERE group_id = ? AND user_id = ?',
			)
				.bind(groupId, userUuid)
				.first();

			if (isSubmittedRow && isSubmittedRow.pending_challenge_completed === 2) {
				return answerCallback(cb.id, token, '⏳ Your submission is already under review by the group!', true);
			}

			if (me.pendingChallenge) {
				await env.DB.prepare('UPDATE werewolf_players SET pending_challenge_completed = 2 WHERE group_id = ? AND user_id = ?')
					.bind(groupId, userUuid)
					.run();

				await answerCallback(cb.id, token, '📣 Challenge submitted to the group chat for verification!', true);

				const isNsfw = game.type === 'nsfw';
				const { getTaskByIndex } = await import('../../../games/helpers.js');
				const taskText = getTaskByIndex(me.pendingChallenge.type, me.pendingChallenge.idx, lang, isNsfw);

				const { getRoster } = await import('../../../core/groups.js');
				const roster = await getRoster(env, groupId);
				const challengerName = me.name;

				for (const item of roster) {
					const mId = item.split('|')[0];
					const mData = await getUser(env, mId);
					const mLang = mData?.profile?.botLang || 'en';

					const verifyTitle = t(mLang, 'ww_verify_title', { default: '⚖️ Werewolf Challenge Verification' });
					const verifyPrompt = t(mLang, 'ww_verify_prompt', {
						name: esc(challengerName),
						task: esc(taskText),
						default: `⚖️ <b>Challenge Verification:</b>\n\n<b>${esc(challengerName)}</b> claims they completed their challenge:\n\n<i>"${esc(taskText)}"</i>\n\nDid they actually perform it in chat? Vote below!`,
					});

					const verifyButtons = [
						[
							{ text: t(mLang, 'ww_btn_verify_yes', { default: '✅ Yes, they did!' }), callback_data: `ww_vyes_${groupId}_${userUuid}` },
							{ text: t(mLang, 'ww_btn_verify_no', { default: '❌ No, cheating/skip' }), callback_data: `ww_vno_${groupId}_${userUuid}` },
						],
					];

					await sendMenu(mId, `⚖️ <b>${verifyTitle}</b>\n\n${verifyPrompt}`, verifyButtons, token, 'HTML').catch(() => {});
				}
			}
		} else if (action === 'hunter_shoot') {
			if (me.role !== 'hunter') return answerCallback(cb.id, token, t(lang, 'ww_err_not_hunter'), true);

			const targetPlayer = game.players[targetId];
			if (targetPlayer) {
				targetPlayer.alive = false;
				await answerCallback(cb.id, token, t(lang, 'ww_action_registered_toast'));

				const { getRoster } = await import('../../../core/groups.js');
				const roster = await getRoster(env, groupId);
				for (const item of roster) {
					const mId = item.split('|')[0];
					const mData = await getUser(env, mId);
					const mLang = mData?.profile?.botLang || 'en';

					const shootMsg = t(mLang, `ww_hunter_shot_reveal_${game.type}`, { hunter: esc(me.name), target: esc(targetPlayer.name) });
					await sendMessageHTML(mId, `🎯 ${shootMsg}`, token).catch(() => {});
				}

				await saveWwGame(env.DB, game);
			}
		}

		await tg('editMessageReplyMarkup', { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } }, token).catch(
			() => {},
		);

		if (game.phase === 'night') {
			const aliveWolves = Object.values(game.players).filter((p) => p.alive && p.role === 'werewolf');
			const aliveDetectives = Object.values(game.players).filter((p) => p.alive && p.role === 'detective');

			const killTargetRow = await env.DB.prepare("SELECT 1 FROM werewolf_actions WHERE group_id = ? AND action_type = 'kill'")
				.bind(groupId)
				.first();
			const inspectTargetRow = await env.DB.prepare("SELECT 1 FROM werewolf_actions WHERE group_id = ? AND action_type = 'inspect'")
				.bind(groupId)
				.first();

			const wolfDone = !aliveWolves.length || killTargetRow;
			const detectiveDone = !aliveDetectives.length || inspectTargetRow;

			if (wolfDone && detectiveDone) {
				await processTimeoutTransition(env, game, token);
			}
		}

		if (game.phase === 'day') {
			const alivePlayers = Object.keys(game.players).filter((id) => game.players[id].alive);
			let voteCount = 0;

			for (const pId of alivePlayers) {
				const voteRow = await env.DB.prepare("SELECT 1 FROM werewolf_actions WHERE group_id = ? AND voter_id = ? AND action_type = 'vote'")
					.bind(groupId, pId.toString())
					.first();
				if (voteRow) voteCount++;
			}

			if (voteCount >= alivePlayers.length) {
				await processTimeoutTransition(env, game, token);
			}
		}
	}
}
