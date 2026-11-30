// src/games/werewolf.js

import { trackEconomy, logTransaction, getUser, saveUser } from '../lib/db.js';
import { sendMessageHTML, sendMenu, tg } from '../lib/telegram.js';
import { t } from '../config/locales.js';
import { esc } from '../lib/utils.js';
import { getTaskByIndex, playerName } from './helpers.js';
import { TRUTH_COUNT_SFW, DARE_COUNT_SFW, TRUTH_COUNT_NSFW, DARE_COUNT_NSFW } from '../config/constants.js';
import { getRoster } from '../core/groups.js';
import { registerGame, getSystemUuid } from './manager.js';

export const ENTRY_COST = 20;

const ROLES = {
	werewolf: 'werewolf',
	detective: 'detective',
	hunter: 'hunter',
	villager: 'villager',
};

function getWwString(lang, key, type, vars = {}) {
	return t(lang, `ww_${key}_${type}`, vars);
}

export async function getWwGame(db, groupId) {
	const gameRow = await db.prepare('SELECT * FROM werewolf_games WHERE group_id = ?').bind(groupId).first();
	if (!gameRow) return null;

	const playersRows = await db.prepare('SELECT * FROM werewolf_players WHERE group_id = ?').bind(groupId).all();
	const players = {};
	const lobbyPlayers = [];

	for (const r of playersRows.results || []) {
		players[r.user_id] = {
			name: r.name,
			role: r.role,
			alive: !!r.is_alive,
			pendingChallenge: r.pending_challenge_type
				? {
						type: r.pending_challenge_type,
						idx: r.pending_challenge_idx,
						completed: !!r.pending_challenge_completed,
					}
				: null,
			missedVotes: r.missed_votes,
		};
		lobbyPlayers.push(r.user_id);
	}

	return {
		groupId: gameRow.group_id,
		hostId: gameRow.host_id,
		type: gameRow.type,
		status: gameRow.status,
		phase: gameRow.phase,
		phaseEndTs: gameRow.phase_end_ts || 0,
		players,
		lobbyPlayers,
		lobbyMessageIds: gameRow.lobby_message_ids ? JSON.parse(gameRow.lobby_message_ids) : {},
		pot: gameRow.pot,
		lastActionTs: gameRow.last_action_ts,
		warningSent: !!gameRow.warning_sent,
		nightActions: { killTarget: null, inspectTarget: null },
		votes: {},
	};
}

export async function saveWwGame(db, game) {
	await db
		.prepare(
			// Upsert, not INSERT OR REPLACE: REPLACE deletes the row first, and the
			// ON DELETE CASCADE would wipe this game's players and votes on every save.
			`INSERT INTO werewolf_games (group_id, host_id, type, status, phase, phase_end_ts, pot, last_action_ts, warning_sent, lobby_message_ids)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(group_id) DO UPDATE SET
				host_id = excluded.host_id, type = excluded.type, status = excluded.status, phase = excluded.phase,
				phase_end_ts = excluded.phase_end_ts, pot = excluded.pot, last_action_ts = excluded.last_action_ts,
				warning_sent = excluded.warning_sent, lobby_message_ids = excluded.lobby_message_ids`,
		)
		.bind(
			game.groupId,
			game.hostId,
			game.type,
			game.status,
			game.phase,
			game.phaseEndTs || 0,
			game.pot || 0,
			Date.now(), // any save is activity (stale-game sweep)
			game.warningSent ? 1 : 0,
			JSON.stringify(game.lobbyMessageIds || {}),
		)
		.run();

	const activePlayerIds = game.status === 'lobby' ? game.lobbyPlayers : Object.keys(game.players);

	if (activePlayerIds.length > 0) {
		const placeholders = activePlayerIds.map(() => '?').join(', ');
		await db
			.prepare(`DELETE FROM werewolf_players WHERE group_id = ? AND user_id NOT IN (${placeholders})`)
			.bind(game.groupId, ...activePlayerIds)
			.run();

		for (const uid of activePlayerIds) {
			const p = game.players[uid] || { name: 'Player', role: 'villager', alive: true, pendingChallenge: null, missedVotes: 0 };
			const lMsgId = game.lobbyMessageIds?.[uid] || null;
			await db
				.prepare(
					`INSERT INTO werewolf_players (
						group_id, user_id, name, role, is_alive,
						pending_challenge_type, pending_challenge_idx, pending_challenge_completed,
						missed_votes, lobby_message_id
					 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT(group_id, user_id) DO UPDATE SET
						name = excluded.name, role = excluded.role, is_alive = excluded.is_alive,
						pending_challenge_type = excluded.pending_challenge_type,
						pending_challenge_idx = excluded.pending_challenge_idx,
						pending_challenge_completed = excluded.pending_challenge_completed,
						missed_votes = excluded.missed_votes, lobby_message_id = excluded.lobby_message_id`,
				)
				.bind(
					game.groupId,
					uid,
					p.name,
					p.role,
					p.alive ? 1 : 0,
					p.pendingChallenge?.type || null,
					p.pendingChallenge?.idx !== undefined ? p.pendingChallenge.idx : null,
					p.pendingChallenge?.completed ? 1 : 0,
					p.missedVotes || 0,
					lMsgId,
				)
				.run();
		}
	} else {
		await db.prepare('DELETE FROM werewolf_players WHERE group_id = ?').bind(game.groupId).run();
	}
}

function buildRosterDisplay(game, mLang) {
	let lines = [];
	for (const [id, p] of Object.entries(game.players)) {
		if (p.alive) {
			lines.push(`🟢 <b>${esc(p.name)}</b>`);
		} else {
			const roleName = t(mLang, `ww_role_${game.type}_${p.role}`);
			lines.push(`💀 <s>${esc(p.name)}</s> <i>(${roleName})</i>`);
		}
	}
	return lines.join('\n');
}

export async function initWwLobby(env, groupId, hostId, type = 'sfw') {
	hostId = String(hostId);
	const existingGame = await getWwGame(env.DB, groupId);
	if (existingGame && existingGame.status !== 'ended') {
		// Show what is there (join it, or reset it if allowed) instead of a dead end.
		const { explainActiveGame } = await import('./reset.js');
		const uData = await getUser(env, hostId);
		if (uData) await explainActiveGame(env, { ...uData, id: hostId }, groupId, 'werewolf');
		return;
	}

	await env.DB.prepare('DELETE FROM werewolf_actions WHERE group_id = ?').bind(groupId).run();

	const game = {
		groupId,
		hostId,
		type,
		status: 'lobby',
		phase: 'night',
		phaseEndTs: 0,
		players: {},
		lobbyPlayers: [hostId],
		lobbyMessageIds: {},
		pot: ENTRY_COST,
		lastActionTs: Date.now(),
	};

	const uData = await getUser(env, hostId);
	const hostName = playerName(uData, 'Host');

	if (uData) {
		uData.wallet.coins = Math.max(0, (uData.wallet.coins || 0) - ENTRY_COST);
		await logTransaction(env, hostId, -ENTRY_COST, `werewolf_entry`, groupId);
		await saveUser(env, hostId, uData);
		await trackEconomy(env, ENTRY_COST, 'sink');
	}

	const roster = await getRoster(env, groupId);
	const hostLang = uData?.profile?.botLang || 'en';

	const title = getWwString(hostLang, 'lobby_created', type, { host: esc(hostName) });
	const listHeader = getWwString(hostLang, 'lobby_players_header', type, { count: 1 });

	for (const item of roster) {
		const mId = item.split('|')[0];
		const mData = await getUser(env, mId);
		const mLang = mData?.profile?.botLang || 'en';

		const bonusLabel = t(mLang, 'ww_lobby_bonus_label', { default: ' (+40 🪙 House Bonus!)' });

		const text =
			`${title}\n\n` +
			`📋 <b>${listHeader}</b>\n` +
			`• <b>${esc(hostName)}</b>\n\n` +
			`💰 Entry Fee: <b>${ENTRY_COST} 🪙</b> | Total Pot: <b>${ENTRY_COST} 🪙</b>${bonusLabel}`;

		const buttons = [
			[{ text: t(mLang, 'ww_btn_join'), callback_data: `ww_join_${groupId}` }],
			[{ text: t(mLang, 'ww_btn_leave'), callback_data: `ww_leave_${groupId}` }],
			[{ text: t(mLang, 'ww_btn_start'), callback_data: `ww_start_${groupId}` }],
		];

		const res = await sendMenu(mId, text, buttons, env.BOT_TOKEN, 'HTML').catch(() => {});
		if (res?.ok && res.result?.message_id) {
			game.lobbyMessageIds[mId] = res.result.message_id.toString();
		}
	}

	await saveWwGame(env.DB, game);
}

export async function updateLobbyCards(env, game, token) {
	const roster = await getRoster(env, game.groupId);
	const lobbyMsgIds = game.lobbyMessageIds || {};

	let lobbyNames = [];
	for (const uid of game.lobbyPlayers) {
		const u = await getUser(env, uid);
		const pName = playerName(u);
		lobbyNames.push(`• <b>${esc(pName)}</b>`);
	}

	for (const item of roster) {
		const mId = item.split('|')[0];
		const msgId = lobbyMsgIds[mId];
		if (!msgId) continue;

		const mData = await getUser(env, mId);
		const mLang = mData?.profile?.botLang || 'en';

		const uDataHost = await getUser(env, game.hostId);
		const hostName = playerName(uDataHost, 'Host');

		const title = getWwString(mLang, 'lobby_created', game.type, { host: esc(hostName) });
		const listHeader = getWwString(mLang, 'lobby_players_header', game.type, { count: game.lobbyPlayers.length });
		const bonusLabel = t(mLang, 'ww_lobby_bonus_label', { default: ' (+40 🪙 House Bonus!)' });

		const text =
			`${title}\n\n` +
			`📋 <b>${listHeader}</b>\n` +
			`${lobbyNames.join('\n')}\n\n` +
			`💰 Entry Fee: <b>${ENTRY_COST} 🪙</b> | Total Pot: <b>${game.pot || 0} 🪙</b>${bonusLabel}`;

		const buttons = [
			[{ text: t(mLang, 'ww_btn_join'), callback_data: `ww_join_${game.groupId}` }],
			[{ text: t(mLang, 'ww_btn_leave'), callback_data: `ww_leave_${game.groupId}` }],
			[{ text: t(mLang, 'ww_btn_start'), callback_data: `ww_start_${game.groupId}` }],
		];

		await tg(
			'editMessageText',
			{
				chat_id: mId,
				message_id: msgId,
				text,
				parse_mode: 'HTML',
				reply_markup: { inline_keyboard: buttons },
			},
			token,
		).catch(() => {});
	}
}

export async function joinWwLobby(env, groupId, userId, userName, cbId, token) {
	userId = String(userId);
	const game = await getWwGame(env.DB, groupId);
	const lang = env.LANG_DEFAULT || 'en';

	if (!game || game.status !== 'lobby') {
		return {
			success: false,
			err: t(lang, 'ww_err_game_started', { default: '❌ The game has already started. You cannot join mid-game.' }),
		};
	}

	if (game.lobbyPlayers.includes(userId)) {
		return { success: true, alreadyIn: true };
	}

	const uData = await getUser(env, userId);
	if (!uData || (uData.wallet?.coins || 0) < ENTRY_COST) {
		return { success: false, err: t(uData?.profile?.botLang || 'en', 'err_low_coins', { amount: ENTRY_COST }) };
	}

	uData.wallet.coins -= ENTRY_COST;
	await logTransaction(env, userId, -ENTRY_COST, `werewolf_entry`, groupId);
	await saveUser(env, userId, uData);
	await trackEconomy(env, ENTRY_COST, 'sink');

	game.lobbyPlayers.push(userId);
	game.pot = (game.pot || 0) + ENTRY_COST;
	await saveWwGame(env.DB, game);

	await updateLobbyCards(env, game, token);
	return { success: true };
}

export async function leaveWwLobby(env, groupId, userId, userName, token) {
	userId = String(userId);
	const game = await getWwGame(env.DB, groupId);
	if (!game || game.status !== 'lobby') return;

	if (!game.lobbyPlayers.includes(userId)) return;

	game.lobbyPlayers = game.lobbyPlayers.filter((id) => id !== userId);
	game.pot = Math.max(0, (game.pot || 0) - ENTRY_COST);
	await saveWwGame(env.DB, game);

	const uData = await getUser(env, userId);
	if (uData) {
		uData.wallet.coins = (uData.wallet.coins || 0) + ENTRY_COST;
		await saveUser(env, userId, uData);
		await trackEconomy(env, ENTRY_COST, 'faucet');
	}

	await updateLobbyCards(env, game, token);
}

export async function startWwGame(env, groupId, token) {
	const game = await getWwGame(env.DB, groupId);
	const lang = env.LANG_DEFAULT || 'en';

	if (!game || game.status !== 'lobby') return;

	if (game.lobbyPlayers.length < 4) {
		await sendMessageHTML(game.hostId, t(lang, 'ww_err_min_players', { min: 4 }), token);
		return;
	}

	await env.DB.prepare('DELETE FROM werewolf_actions WHERE group_id = ?').bind(groupId).run();

	const lobbyMsgIds = game.lobbyMessageIds || {};
	for (const [mId, msgId] of Object.entries(lobbyMsgIds)) {
		await tg('editMessageReplyMarkup', { chat_id: mId, message_id: msgId, reply_markup: { inline_keyboard: [] } }, token).catch(() => {});
	}

	game.status = 'playing';
	game.phase = 'night';
	game.phaseEndTs = Date.now() + 90 * 1000;

	const playerIds = [...game.lobbyPlayers].sort(() => Math.random() - 0.5);
	const count = playerIds.length;

	let numWolves = count >= 7 ? 2 : 1;
	let hasDetective = true;
	let hasHunter = count >= 5;

	for (let i = 0; i < count; i++) {
		const uId = playerIds[i];
		const uData = await getUser(env, uId);
		const pName = playerName(uData, `Player ${uId}`);

		let role = ROLES.villager;
		if (numWolves > 0) {
			role = ROLES.werewolf;
			numWolves--;
		} else if (hasDetective) {
			role = ROLES.detective;
			hasDetective = false;
		} else if (hasHunter) {
			role = ROLES.hunter;
			hasHunter = false;
		}

		game.players[uId] = {
			name: pName,
			role,
			alive: true,
			lastActionTs: Date.now(),
			pendingChallenge: null,
			missedVotes: 0,
		};

		const pLang = uData?.profile?.botLang || 'en';
		const roleName = t(pLang, `ww_role_${game.type}_${role}`);
		const roleDesc = t(pLang, `ww_role_${game.type}_${role}_desc`);

		const pMsg = `🃏 <b>${t(pLang, 'ww_role_assigned_title')}</b>\n\nRole: <b>${roleName}</b>\nObjective: <i>${roleDesc}</i>`;
		await sendMessageHTML(uId, pMsg, token).catch(() => {});
	}

	await saveWwGame(env.DB, game);
	await broadcastPhaseAnnouncement(env, game, token);
}

async function broadcastPhaseAnnouncement(env, game, token) {
	const wolvesCount = Object.values(game.players).filter((p) => p.alive && p.role === ROLES.werewolf).length;
	const roster = await getRoster(env, game.groupId);

	for (const item of roster) {
		const mId = item.split('|')[0];
		const mData = await getUser(env, mId);
		const mLang = mData?.profile?.botLang || 'en';

		let title = '';
		let instruction = '';

		if (game.phase === 'night') {
			title = getWwString(mLang, 'night_start', game.type);
			instruction = getWwString(mLang, 'night_start_desc', game.type);
		} else {
			title = getWwString(mLang, 'day_start', game.type);
			instruction = getWwString(mLang, 'day_start_desc', game.type);
		}

		const timeLabel = game.phase === 'night' ? '90 seconds' : '3 minutes';
		const wolvesLabel = getWwString(mLang, 'wolves_remaining', game.type, { count: wolvesCount });

		const rosterSection = buildRosterDisplay(game, mLang);
		const bonusLabel = t(mLang, 'ww_lobby_bonus_label', { default: ' (+40 🪙 House Bonus!)' });

		const text =
			`🌆 <b>${title}</b>\n\n${instruction}\n\n` +
			`🎭 <b>Game Roster:</b>\n` +
			`${rosterSection}\n\n` +
			`😈 ${wolvesLabel}\n` +
			`💰 Total Pot: <b>${game.pot || 0} 🪙</b>${bonusLabel}\n` +
			`⏳ Deadline: <b>in ${timeLabel}</b> (Ends automatically)`;

		await sendMessageHTML(mId, text, token).catch(() => {});
	}

	if (game.phase === 'night') {
		await triggerNightActionMenus(env, game, token);
	} else {
		await triggerDayVotingMenus(env, game, token);
	}
}

async function triggerNightActionMenus(env, game, token) {
	for (const [pId, p] of Object.entries(game.players)) {
		if (!p.alive) continue;

		const uData = await getUser(env, pId);
		const pLang = uData?.profile?.botLang || 'en';

		if (p.role === ROLES.werewolf) {
			const buttons = buildAliveTargetButtons(game, 'ww_kill', pId);
			const title = getWwString(pLang, 'action_werewolf_seduce', game.type);
			await sendMenu(pId, `😈 ${title}`, buttons, token, 'HTML').catch(() => {});
		} else if (p.role === ROLES.detective) {
			const buttons = buildAliveTargetButtons(game, 'ww_inspect', pId);
			const title = getWwString(pLang, 'action_detective_inspect', game.type);
			await sendMenu(pId, `🔍 ${title}`, buttons, token, 'HTML').catch(() => {});
		}
	}
}

async function triggerDayVotingMenus(env, game, token) {
	for (const [pId, p] of Object.entries(game.players)) {
		if (!p.alive) continue;

		const uData = await getUser(env, pId);
		const pLang = uData?.profile?.botLang || 'en';

		const buttons = buildAliveTargetButtons(game, 'ww_vote', pId);
		const title = getWwString(pLang, 'action_vote_lynch', game.type);
		await sendMenu(pId, `⚖️ ${title}`, buttons, token, 'HTML').catch(() => {});
	}
}

function buildAliveTargetButtons(game, prefix, voterId) {
	const buttons = [];
	let row = [];

	for (const [id, p] of Object.entries(game.players)) {
		if (!p.alive) continue;
		if (id.toString() === voterId.toString()) continue;
		if (prefix === 'ww_kill' && p.role === ROLES.werewolf) continue;

		row.push({ text: p.name, callback_data: `${prefix}_${game.groupId}_${id}` });
		if (row.length === 2) {
			buttons.push(row);
			row = [];
		}
	}
	if (row.length > 0) buttons.push(row);
	return buttons;
}

export async function tickWerewolfGames(env, token) {
	const activeGamesRows = await env.DB.prepare("SELECT group_id FROM werewolf_games WHERE status = 'playing'").all();
	const activeGroupIds = (activeGamesRows.results || []).map((r) => r.group_id);
	const now = Date.now();

	for (const gId of activeGroupIds) {
		const game = await getWwGame(env.DB, gId);
		if (!game) continue;

		const timeLeft = game.phaseEndTs - now;

		if (timeLeft > 0 && timeLeft <= 60000 && !game.warningSent) {
			game.warningSent = true;
			await saveWwGame(env.DB, game);

			const roster = await getRoster(env, game.groupId);
			let missingVotersList = [];

			if (game.phase === 'day') {
				const alivePlayers = Object.entries(game.players).filter(([id, p]) => p.alive);
				for (const [pId, p] of alivePlayers) {
					const voteRow = await env.DB.prepare(
						"SELECT 1 FROM werewolf_actions WHERE group_id = ? AND voter_id = ? AND action_type = 'vote'",
					)
						.bind(gId, pId.toString())
						.first();
					if (!voteRow) {
						missingVotersList.push(p.name);
					}
				}
			}

			for (const item of roster) {
				const mId = item.split('|')[0];
				const mData = await getUser(env, mId);
				const mLang = mData?.profile?.botLang || 'en';

				let warnText = getWwString(mLang, 'phase_warning', game.type);

				if (game.phase === 'day' && missingVotersList.length > 0) {
					const namesStr = missingVotersList.map((n) => esc(n)).join(', ');
					warnText = getWwString(mLang, 'vote_warning', game.type, { names: namesStr });
				}

				await sendMessageHTML(mId, `⏳ <b>${warnText}</b>`, token).catch(() => {});
			}
		}

		if (now >= game.phaseEndTs) {
			await processTimeoutTransition(env, game, token);
		}
	}
}

export async function processTimeoutTransition(env, game, token) {
	const isNsfw = game.type === 'nsfw';
	const aliveCount = Object.values(game.players).filter((p) => p.alive).length;

	const lockKey = `ww_lock:${game.groupId}:${game.phase}:${aliveCount}`;
	const now = Date.now();

	const alreadyLockedRow = await env.DB.prepare('SELECT 1 FROM cooldowns WHERE key = ? AND expires_at > ?').bind(lockKey, now).first();

	if (alreadyLockedRow) {
		console.log(`[LOCK] Transition already in progress for ${game.groupId}. Aborting duplicate thread.`);
		return;
	}

	await env.DB.prepare('INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES (?, ?)')
		.bind(lockKey, now + 15000)
		.run();

	if (game.phase === 'night') {
		// --- NIGHT -> DAY ---

		const killTargetRow = await env.DB.prepare("SELECT target_id FROM werewolf_actions WHERE group_id = ? AND action_type = 'kill'")
			.bind(game.groupId)
			.first();

		const killId = killTargetRow ? killTargetRow.target_id : null;
		game.nightActions.killTarget = killId;

		await env.DB.prepare('DELETE FROM werewolf_actions WHERE group_id = ?').bind(game.groupId).run();

		if (!game.nightActions.killTarget) {
			const targets = Object.entries(game.players)
				.filter(([id, p]) => p.alive && p.role !== ROLES.werewolf)
				.map(([id]) => id);
			if (targets.length > 0) {
				game.nightActions.killTarget = targets[Math.floor(Math.random() * targets.length)];
			}
		}

		const actualKillId = game.nightActions.killTarget;
		let killedName = '';

		if (actualKillId && game.players[actualKillId]) {
			const taskType = Math.random() > 0.5 ? 'truth' : 'dare';
			const limit = taskType === 'truth' ? (isNsfw ? TRUTH_COUNT_NSFW : TRUTH_COUNT_SFW) : isNsfw ? DARE_COUNT_NSFW : DARE_COUNT_SFW;
			const taskIdx = Math.floor(Math.random() * limit);

			game.players[actualKillId].pendingChallenge = {
				type: taskType,
				idx: taskIdx,
				completed: false,
			};

			killedName = game.players[actualKillId].name;
		}

		game.nightActions = { killTarget: null, inspectTarget: null };
		game.votes = {};
		game.phase = 'day';
		game.warningSent = false;
		game.phaseEndTs = Date.now() + 180 * 1000;

		await saveWwGame(env.DB, game);

		const roster = await getRoster(env, game.groupId);
		for (const item of roster) {
			const mId = item.split('|')[0];
			const mData = await getUser(env, mId);
			const mLang = mData?.profile?.botLang || 'en';

			let text = '';
			if (killedName) {
				text = getWwString(mLang, 'day_reveal_death', game.type, { name: esc(killedName) });
			} else {
				text = getWwString(mLang, 'day_reveal_none', game.type);
			}

			await sendMessageHTML(mId, text, token).catch(() => {});
		}

		if (actualKillId && game.players[actualKillId]?.pendingChallenge) {
			const challenge = game.players[actualKillId].pendingChallenge;
			const pLang = (await getUser(env, actualKillId))?.profile?.botLang || 'en';
			const taskText = getTaskByIndex(challenge.type, challenge.idx, pLang, isNsfw);

			const chTitle = getWwString(pLang, 'challenge_title', game.type);
			const chPrompt = getWwString(pLang, 'challenge_prompt', game.type, { task: taskText });

			const buttons = [[{ text: t(pLang, 'ww_btn_completed_dare'), callback_data: `ww_complete_${game.groupId}_${actualKillId}` }]];
			await sendMenu(actualKillId, `😈 <b>${chTitle}</b>\n\n${chPrompt}`, buttons, token, 'HTML').catch(() => {});
		}

		if (await checkWinConditions(env, game, token)) return;
		await broadcastPhaseAnnouncement(env, game, token);
	} else {
		// --- DAY -> NIGHT ---
		let failedChallengeName = '';
		let failedChallengeId = null;

		for (const [pId, p] of Object.entries(game.players)) {
			if (p.alive && p.pendingChallenge) {
				// 🎯 JURY EVALUATION: Check total yes vs no votes cast for this specific inmate's challenge
				const yesRows = await env.DB.prepare(
					"SELECT COUNT(*) as count FROM werewolf_actions WHERE group_id = ? AND target_id = ? AND action_type = 'verify_yes'",
				)
					.bind(game.groupId, pId.toString())
					.first();

				const noRows = await env.DB.prepare(
					"SELECT COUNT(*) as count FROM werewolf_actions WHERE group_id = ? AND target_id = ? AND action_type = 'verify_no'",
				)
					.bind(game.groupId, pId.toString())
					.first();

				const yesCount = yesRows ? yesRows.count : 0;
				const noCount = noRows ? noRows.count : 0;

				// Survival threshold: Must have more YES than NO votes, and at least 2 players must confirm
				const survived = yesCount > noCount && yesCount >= 2;

				if (survived) {
					p.pendingChallenge.completed = true;
				}

				if (!p.pendingChallenge.completed) {
					p.alive = false;
					failedChallengeName = p.name;
					failedChallengeId = pId;

					if (p.role === ROLES.hunter) {
						await triggerHunterRetaliation(env, game, pId, token);
					}
				}
				p.pendingChallenge = null;
			}
		}

		// Load all cast lynch votes and check for voter inactivity [2]
		const alivePlayerIds = Object.keys(game.players).filter((id) => game.players[id].alive);
		let inactiveDeaths = [];

		for (const pId of alivePlayerIds) {
			const voteRow = await env.DB.prepare(
				"SELECT target_id FROM werewolf_actions WHERE group_id = ? AND voter_id = ? AND action_type = 'vote'",
			)
				.bind(game.groupId, pId.toString())
				.first();

			const p = game.players[pId];

			if (voteRow) {
				game.votes[pId] = voteRow.target_id;
				p.missedVotes = 0;
			} else {
				p.missedVotes = (p.missedVotes || 0) + 1;

				if (p.missedVotes >= 2) {
					p.alive = false; // mod-kill
					inactiveDeaths.push(p.name);
				}
			}
		}

		// Relational Fix: Clean up lynch votes and challenge completions for this phase cleanly AFTER checking them [2]
		await env.DB.prepare('DELETE FROM werewolf_actions WHERE group_id = ?').bind(game.groupId).run();

		const tallies = {};
		for (const targetId of Object.values(game.votes)) {
			tallies[targetId] = (tallies[targetId] || 0) + 1;
		}

		let maxVotes = 0;
		let lynchId = null;
		let tie = false;

		for (const [id, count] of Object.entries(tallies)) {
			if (count > maxVotes) {
				maxVotes = count;
				lynchId = id;
				tie = false;
			} else if (count === maxVotes) {
				tie = true;
			}
		}

		let lynchedName = '';
		if (lynchId && !tie) {
			game.players[lynchId].alive = false;
			lynchedName = game.players[lynchId].name;

			if (game.players[lynchId].role === ROLES.hunter) {
				await triggerHunterRetaliation(env, game, lynchId, token);
			}
		}

		game.nightActions = { killTarget: null, inspectTarget: null };
		game.votes = {};
		game.phase = 'night';
		game.warningSent = false;
		game.phaseEndTs = Date.now() + 90 * 1000;

		await saveWwGame(env.DB, game);

		const roster = await getRoster(env, game.groupId);
		for (const item of roster) {
			const mId = item.split('|')[0];
			const mData = await getUser(env, mId);
			const mLang = mData?.profile?.botLang || 'en';

			let text = '';
			if (lynchedName) {
				text = getWwString(mLang, 'day_reveal_lynch', game.type, {
					name: esc(lynchedName),
					role: t(mLang, `ww_role_${game.type}_${game.players[lynchId].role}`),
				});
			} else {
				text = getWwString(mLang, 'day_reveal_no_lynch', game.type);
			}

			if (failedChallengeName) {
				const failText = getWwString(mLang, 'challenge_failed_reveal', game.type, { name: esc(failedChallengeName) });
				text += `\n\n💀 ${failText}`;
			}

			if (inactiveDeaths.length > 0) {
				for (const deadName of inactiveDeaths) {
					const inactiveText = getWwString(mLang, 'inactive_death_reveal', game.type, { name: esc(deadName) });
					text += `\n\n💀 ${inactiveText}`;
				}
			}

			await sendMessageHTML(mId, text, token).catch(() => {});
		}

		if (await checkWinConditions(env, game, token)) return;
		await broadcastPhaseAnnouncement(env, game, token);
	}
}

async function triggerHunterRetaliation(env, game, hunterId, token) {
	const uData = await getUser(env, hunterId);
	const pLang = uData?.profile?.botLang || 'en';

	const buttons = buildAliveTargetButtons(game, 'ww_hunter_shoot', hunterId);
	const text = getWwString(pLang, 'hunter_retaliate_prompt', game.type);

	await sendMenu(hunterId, `🎯 ${text}`, buttons, token, 'HTML').catch(() => {});
}

async function checkWinConditions(env, game, token) {
	const alive = Object.values(game.players).filter((p) => p.alive);
	const wolves = alive.filter((p) => p.role === ROLES.werewolf).length;
	const town = alive.length - wolves;

	let ended = false;
	let winnerType = '';

	if (wolves === 0) {
		ended = true;
		winnerType = 'town';
	} else if (wolves >= town) {
		ended = true;
		winnerType = 'werewolf';
	}

	if (ended) {
		game.status = 'ended';

		// Dynamic payout selection based on whether playing survivors or full team win [2]
		const winners = Object.entries(game.players).filter(([id, p]) => {
			const factionMatch = winnerType === 'town' ? p.role !== ROLES.werewolf : p.role === ROLES.werewolf;
			return factionMatch && p.alive; // Only survivors get coins [2]
		});

		const totalPot = (game.pot || 0) + 40;
		const share = winners.length > 0 ? Math.floor(totalPot / winners.length) : 0;

		for (const [wId, p] of winners) {
			let wUser = await getUser(env, wId);
			if (wUser) {
				wUser.wallet.coins = (wUser.wallet.coins || 0) + share;
				await logTransaction(env, wId, share, `werewolf_win_payout`, game.groupId);
				await saveUser(env, wId, wUser);
				await trackEconomy(env, share, 'faucet');
			}
		}

		await env.DB.batch([
			env.DB.prepare('DELETE FROM werewolf_games WHERE group_id = ?').bind(game.groupId),
			env.DB.prepare('DELETE FROM werewolf_players WHERE group_id = ?').bind(game.groupId),
			env.DB.prepare('DELETE FROM werewolf_actions WHERE group_id = ?').bind(game.groupId),
		]);

		// Compile list of original players for end game summary display
		const gamePlayerIds = Object.keys(game.players);

		const roster = await getRoster(env, game.groupId);
		for (const item of roster) {
			const mId = item.split('|')[0];
			const mData = await getUser(env, mId);
			const mLang = mData?.profile?.botLang || 'en';

			const winTitle = getWwString(mLang, `win_${winnerType}_title`, game.type);

			// Dynamically customize description to only show payout text to actual winners [2]
			let winDesc = '';
			const isWinner = winners.some(([wid]) => wid === mId);

			if (isWinner) {
				winDesc = getWwString(mLang, `win_${winnerType}_desc`, game.type, { pot: totalPot, share: share });
			} else {
				const baseDescKey = `win_${winnerType}_desc_spectator`;
				const hasSpectatorString = t(mLang, `ww_${baseDescKey}_${game.type}`) !== `ww_${baseDescKey}_${game.type}`;

				if (hasSpectatorString) {
					winDesc = getWwString(mLang, baseDescKey, game.type, { pot: totalPot });
				} else {
					// Fallback dynamic payout cleaner to omit "Your share" text for spectators/losers [2]
					const fullDesc = getWwString(mLang, `win_${winnerType}_desc`, game.type, { pot: totalPot, share: 0 });
					winDesc = fullDesc
						.split('\n')
						.filter((line) => !line.includes('share') && !line.includes('+0') && !line.includes('payout'))
						.join('\n');
				}
			}

			const finalRoster = buildVictoryRoster(game, winnerType, share, mLang);

			const text = `🏆 <b>${winTitle}</b>\n\n` + `${winDesc}\n\n` + `📊 <b>Final Player Outcomes:</b>\n` + `${finalRoster}`;

			await sendMessageHTML(mId, text, token).catch(() => {});
		}
		return true;
	}
	return false;
}

function buildVictoryRoster(game, winnerType, share, mLang) {
	let lines = [];
	for (const [id, p] of Object.entries(game.players)) {
		const isWinner = winnerType === 'town' ? p.role !== ROLES.werewolf : p.role === ROLES.werewolf;
		const roleName = t(mLang, `ww_role_${game.type}_${p.role}`);
		const statusStr = p.alive ? t(mLang, 'ww_status_alive', { default: 'Alive 🟢' }) : t(mLang, 'ww_status_dead', { default: 'Dead 💀' });

		if (isWinner) {
			lines.push(
				`🏆 <b>${esc(p.name)}</b> <i>(${roleName})</i>\n   └ Outcome: <b>${t(mLang, 'ww_outcome_won', { default: 'Won' })} (+${share} 🪙)</b> [${statusStr}]`,
			);
		} else {
			lines.push(
				`❌ <b>${esc(p.name)}</b> <i>(${roleName})</i>\n   └ Outcome: <b>${t(mLang, 'ww_outcome_lost', { default: 'Lost' })}</b> [${statusStr}]`,
			);
		}
	}
	return lines.join('\n\n');
}

export async function handlePlayerWwExit(env, groupId, userId, token) {
	userId = String(userId);
	const game = await getWwGame(env.DB, groupId);
	if (!game || game.status !== 'playing') return;

	const pIdStr = userId.toString();
	const p = game.players[pIdStr];
	if (p && p.alive) {
		p.alive = false; // Execute clean mod-kill
		await saveWwGame(env.DB, game);

		// Inform the remaining players in the room
		const roster = await getRoster(env, groupId);
		for (const item of roster) {
			const mId = item.split('|')[0];
			const mData = await getUser(env, mId);
			const mLang = mData?.profile?.botLang || 'en';

			const modKillMsg = t(mLang, 'ww_msg_player_modkilled', {
				name: esc(p.name),
				default: `⚠️ <b>Game Notice:</b> <b>${esc(p.name)}</b> has left the room/disconnected and has been mod-killed.`,
			});
			await sendMessageHTML(mId, modKillMsg, token).catch(() => {});
		}

		// 🎯 INSTANT WIN-CONDITION CHECK: Instantly terminates game if the last Wolf left
		const ended = await checkWinConditions(env, game, token);
		if (ended) return;

		// If night phase is waiting on their action, check if we can transition immediately
		if (game.phase === 'night') {
			const aliveWolves = Object.values(game.players).filter((p) => p.alive && p.role === ROLES.werewolf);
			const aliveDetectives = Object.values(game.players).filter((p) => p.alive && p.role === ROLES.detective);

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

		// If day phase is waiting on their lynch vote, check if we can transition immediately
		if (game.phase === 'day') {
			const alivePlayers = Object.keys(game.players).filter((id) => game.players[id].alive);
			let voteCount = 0;

			for (const pId of alivePlayers) {
				const voteRow = await env.DB.prepare("SELECT 1 FROM werewolf_actions WHERE group_id = ? AND voter_id = ? AND action_type = 'vote'")
					.bind(groupId, pId.toString())
					.run();
				if (voteRow) voteCount++;
			}

			if (voteCount >= alivePlayers.length) {
				await processTimeoutTransition(env, game, token);
			}
		}
	}
}

// Register Werewolf to the central stateful registry
registerGame('werewolf', {
	async handleAction(env, roomId, userId, action, data, token) {
		if (action === 'init_lobby') {
			return await initWwLobby(env, roomId, userId, data.type);
		}
		if (action === 'join') {
			return await joinWwLobby(env, roomId, userId, data.name, data.cbId, token);
		}
		if (action === 'leave') {
			return await leaveWwLobby(env, roomId, userId, data.name, token);
		}
		if (action === 'start') {
			return await startWwGame(env, roomId, token);
		}
	},
});
