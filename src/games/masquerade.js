// src/games/masquerade.js

import {
	getMasqGame,
	saveMasqGame,
	deleteMasqGame,
	recordMasqVote,
	getMasqVotes,
	getUser,
	saveUser,
	trackEconomy,
	getRoomRoster,
	logTransaction,
} from '../lib/db.js';
import { sendMessageHTML, sendMenu, tg } from '../lib/telegram.js';
import { t } from '../config/locales.js';
import { esc } from '../lib/utils.js';
import { registerGame, getSystemUuid } from './manager.js';

const MASQ_LOBBY_MIN_PLAYERS = 4;
export const ENTRY_COST = 15;

function getDerangement(array) {
	let attempts = 0;
	while (attempts < 100) {
		let shuffled = [...array];

		for (let i = shuffled.length - 1; i > 0; i--) {
			const j = Math.floor(Math.random() * (i + 1));
			[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
		}

		let valid = true;
		for (let i = 0; i < array.length; i++) {
			if (shuffled[i].userId === array[i].userId) {
				valid = false;
				break;
			}
		}

		if (valid) return shuffled;
		attempts++;
	}

	const N = array.length;
	const shift = Math.floor(Math.random() * (N - 1)) + 1;
	return array.map((_, i) => array[(i + shift) % N]);
}

export async function initMasqLobby(env, roomId, hostId) {
	hostId = String(hostId);
	const existing = await getMasqGame(env.DB, roomId);
	if (existing && existing.status !== 'ended') return { success: false, err: 'masq_err_active' };

	const game = {
		roomId,
		hostId,
		status: 'lobby',
		createdAt: Date.now(),
		lastActionTs: Date.now(),
		pot: 0,
		lobbyMessageIds: {},
		players: {},
	};

	await saveMasqGame(env.DB, game);
	return { success: true, game };
}

export async function joinMasqTable(env, roomId, userId, name) {
	userId = String(userId);
	const game = await getMasqGame(env.DB, roomId);
	if (!game || game.status !== 'lobby') return { success: false, err: 'masq_err_no_lobby' };

	if (game.players[userId]) return { success: true, alreadyIn: true };

	const uData = await getUser(env, userId);
	if (!uData) return { success: false, err: 'masq_err_user_not_found' };

	if ((uData.wallet?.coins || 0) < ENTRY_COST) {
		return { success: false, err: 'poker_err_insufficient_coins' };
	}

	uData.wallet.coins -= ENTRY_COST;
	await saveUser(env, userId, uData);
	await logTransaction(env, userId, -ENTRY_COST, `masq_entry_${roomId}`);
	await trackEconomy(env, ENTRY_COST, 'sink');

	game.players[userId] = {
		name,
		mockUserId: null,
		eliminated: false,
		realProfile: {
			nickname: uData.profile.nickname,
			bio: uData.profile.bio,
			country: uData.profile.country,
			mood: uData.profile.mood,
			interests: uData.profile.interests,
			gender: uData.profile.gender,
			age: uData.profile.age,
			eliminated: false,
		},
	};
	game.pot = (game.pot || 0) + ENTRY_COST;

	await saveMasqGame(env.DB, game);
	return { success: true };
}

export async function leaveMasqTable(env, roomId, userId) {
	userId = String(userId);
	const game = await getMasqGame(env.DB, roomId);
	if (!game || game.status !== 'lobby') return;

	const p = game.players[userId];
	if (!p) return;

	const uData = await getUser(env, userId);
	if (uData) {
		uData.wallet.coins = (uData.wallet.coins || 0) + ENTRY_COST;
		await saveUser(env, userId, uData);
		await logTransaction(env, userId, ENTRY_COST, `masq_refund_${roomId}`);
		await trackEconomy(env, ENTRY_COST, 'faucet');
	}

	delete game.players[userId];
	game.pot = Math.max(0, (game.pot || 0) - ENTRY_COST);

	const remaining = Object.keys(game.players).length;
	if (remaining === 0) {
		await deleteMasqGame(env.DB, roomId);
	} else {
		await saveMasqGame(env.DB, game);
	}
}

export async function startMasqGame(env, roomId, token) {
	const game = await getMasqGame(env.DB, roomId);
	if (!game || game.status !== 'lobby') return;

	const playersList = Object.keys(game.players);
	if (playersList.length < MASQ_LOBBY_MIN_PLAYERS) return;

	const lobbyMsgIds = game.lobbyMessageIds || {};
	for (const [mId, msgId] of Object.entries(lobbyMsgIds)) {
		await tg('deleteMessage', { chat_id: mId, message_id: msgId }, token).catch(() => {});
	}
	game.lobbyMessageIds = {};

	const originalPool = playersList.map((id) => ({
		userId: id,
		profile: game.players[id].realProfile,
	}));

	const shuffledPool = getDerangement(originalPool);

	for (let i = 0; i < playersList.length; i++) {
		const uid = playersList[i];
		const p = game.players[uid];
		const assignedMask = shuffledPool[i];

		p.mockUserId = assignedMask.userId;
		p.eliminated = false;
		p.realProfile.eliminated = false;
	}

	game.round = 1;
	const firstTargetId = playersList[Math.floor(Math.random() * playersList.length)];
	game.currentTargetId = firstTargetId;

	game.status = 'playing';
	game.lastActionTs = Date.now();
	await saveMasqGame(env.DB, game);

	for (const uid of playersList) {
		const p = game.players[uid];
		const maskData = game.players[p.mockUserId].realProfile;

		const uData = await getUser(env, uid);
		const lang = uData?.profile?.botLang || 'en';

		const maskNickname = maskData.nickname !== 'identity_anon' && maskData.nickname !== 'Anon' ? maskData.nickname : 'Anon';
		const intsLabel = maskData.interests?.map((i) => t(lang, `int_${i}`)).join(', ') || 'None';

		const privateNotice =
			`🎭 <b>THE MASQUERADE HAS BEGUN!</b>\n\n` +
			`You have been assigned a new identity. Chat in the room and pretend to be this person, or observe other players to guess who they really are!\n\n` +
			`👤 <b>Your Masked Identity:</b>\n` +
			`├ Nick: <b>@${esc(maskNickname)}</b> (${maskData.gender.toUpperCase()}, ${maskData.age})\n` +
			`├ Country: ${maskData.country || 'Not set'}\n` +
			`├ Mood: ${t(lang, `mood_${maskData.mood || 'chill'}`)}\n` +
			`├ Bio: <i>"${esc(maskData.bio || 'None')}"</i>\n` +
			`└ Interests: <i>${esc(intsLabel)}</i>\n\n` +
			`<i>Try to act like them in the group room! Good luck!</i>`;

		await sendMessageHTML(uid, privateNotice, token).catch(() => {});
	}

	const roster = await getRoomRoster(env, roomId);
	const statusDashboardText = buildMasqDashboard(game, 'en');

	for (const item of roster) {
		const mId = item.split('|')[0];
		await sendMessageHTML(mId, statusDashboardText, token).catch(() => {});
	}
}

export async function triggerPrivateVotingBallots(env, roomId, userId, token) {
	userId = String(userId);
	const game = await getMasqGame(env.DB, roomId);
	if (!game || game.status !== 'voting') return;

	const uData = await getUser(env, userId);
	const lang = uData?.profile?.botLang || 'en';

	const p = game.players[userId];
	if (!p || p.eliminated) return;

	const targetId = game.currentTargetId;
	if (!targetId) return;

	if (userId === targetId) {
		await sendMessageHTML(userId, `🤫 <b>You are the target this round!</b> Sit tight and see if the others can unmask you.`, token);
		return;
	}

	const targetPlayer = game.players[targetId];
	const maskOwnerId = targetPlayer.mockUserId;
	const maskOwner = game.players[maskOwnerId];
	const maskNickname =
		maskOwner.realProfile.nickname !== 'identity_anon' && maskOwner.realProfile.nickname !== 'Anon'
			? maskOwner.realProfile.nickname
			: maskOwner.name;

	const buttons = [];
	let row = [];

	for (const [uid, player] of Object.entries(game.players)) {
		if (player.eliminated) continue;
		if (uid === userId) continue;
		if (uid === maskOwnerId) continue;

		row.push({
			text: player.name,
			callback_data: `masq_cast_${roomId}_${targetId}_${uid}`,
		});

		if (row.length === 2) {
			buttons.push(row);
			row = [];
		}
	}
	if (row.length > 0) buttons.push(row);

	const txt = `⚖️ <b>Masquerade Ballot Box:</b>\n\nWho is currently wearing the mask of <b>@${esc(maskNickname)}</b>?`;
	await sendMenu(userId, txt, buttons, token, 'HTML');
}

export async function handlePlayerMasqExit(env, groupId, userId, token) {
	userId = String(userId);
	const game = await getMasqGame(env.DB, groupId);
	if (!game || (game.status !== 'playing' && game.status !== 'voting')) return;

	const p = game.players[userId];
	if (p && !p.eliminated) {
		p.eliminated = true;
		p.realProfile.eliminated = true;
		await saveMasqGame(env.DB, game);

		const roster = await getRoomRoster(env, groupId);
		for (const item of roster) {
			const mId = item.split('|')[0];
			const exitNotice = `⚠️ <b>Game Notice:</b> <b>${esc(p.name)}</b> has left the room and has been unmasked and eliminated!`;
			await sendMessageHTML(mId, exitNotice, token).catch(() => {});
		}

		const activePlayers = Object.entries(game.players).filter(([id, player]) => !player.eliminated);
		if (activePlayers.length <= 3) {
			await resolveMasqRound(env, game, token);
		} else {
			if (game.currentTargetId === userId) {
				await resolveMasqRound(env, game, token);
			}
		}
	}
}

export function getMasqLobbyRenderText(game, lang) {
	const count = Object.keys(game.players).length;
	const totalPot = (game.pot || 0) + 20;

	let txt = `🎭 <b>The Masquerade</b>\n──────────────────────\n`;
	txt += `*Only players who click Join will have their identities shuffled. Other members in the room can watch as spectators and participate in the final guessing.*\n\n`;
	txt += `💰 Entry Fee: <b>15 🪙</b> | Total Pot: <b>${totalPot} 🪙</b> <i>(+20 🪙 House Bonus)</i>\n\n`;
	txt += `👥 <b>Players Joined (${count}/${MASQ_LOBBY_MIN_PLAYERS} min):</b>\n`;

	if (count === 0) {
		txt += `<i>(No players seated yet)</i>\n`;
	} else {
		for (const [id, p] of Object.entries(game.players)) {
			txt += `• <b>${esc(p.name)}</b>\n`;
		}
	}
	return txt;
}

export async function broadcastMasqLobbyUpdate(env, game, token) {
	const text = getMasqLobbyRenderText(game, 'en');
	const roster = await getRoomRoster(env, game.roomId);
	const userIds = roster.map((r) => r.split('|')[0]);

	const buttons = [];
	if (game.status === 'lobby') {
		buttons.push([
			{ text: '🎭 Join Game', callback_data: `masq_join_${game.roomId}` },
			{ text: '🚶 Leave Seat', callback_data: `masq_leave_${game.roomId}` },
		]);
		buttons.push([{ text: '🚀 Start Game', callback_data: `masq_start_${game.roomId}` }]);
	}

	const payload = {
		reply_markup: buttons.length > 0 ? { inline_keyboard: buttons } : undefined,
	};

	const lobbyMsgIds = game.lobbyMessageIds || {};

	for (const uid of userIds) {
		const msgId = lobbyMsgIds[uid];
		if (msgId) {
			await tg(
				'editMessageText',
				{
					chat_id: uid,
					message_id: msgId,
					text,
					parse_mode: 'HTML',
					reply_markup: payload.reply_markup,
				},
				token,
			).catch(() => {});
		} else {
			const res = await tg(
				'sendMessage',
				{
					chat_id: uid,
					text,
					parse_mode: 'HTML',
					reply_markup: payload.reply_markup,
				},
				token,
			).catch(() => {});

			if (res?.ok && res.result?.message_id) {
				lobbyMsgIds[uid] = res.result.message_id.toString();
			}
		}
	}

	game.lobbyMessageIds = lobbyMsgIds;
	await saveMasqGame(env.DB, game);
}

export function buildMasqDashboard(game, mLang) {
	const active = [];
	const eliminated = [];

	for (const [uid, p] of Object.entries(game.players)) {
		const mOwner = game.players[p.mockUserId];
		const mNick =
			mOwner.realProfile.nickname !== 'identity_anon' && mOwner.realProfile.nickname !== 'Anon' ? mOwner.realProfile.nickname : mOwner.name;

		if (p.eliminated) {
			const realNick = p.realProfile.nickname !== 'identity_anon' && p.realProfile.nickname !== 'Anon' ? p.realProfile.nickname : p.name;
			eliminated.push(`💀 <b>${esc(realNick)}</b> <i>(was wearing @${esc(mNick)})</i>`);
		} else {
			active.push(`🎭 <b>@${esc(mNick)}</b>`);
		}
	}

	const targetPlayer = game.players[game.currentTargetId];
	const targetOwner = game.players[targetPlayer.mockUserId];
	const targetMaskNickname =
		targetOwner.realProfile.nickname !== 'identity_anon' && targetOwner.realProfile.nickname !== 'Anon'
			? targetOwner.realProfile.nickname
			: targetOwner.name;

	const PLAY_LIMIT_MS = 90 * 1000;
	const VOTE_LIMIT_MS = 60 * 1000;
	const elapsed = Date.now() - (game.lastActionTs || Date.now());

	let timeRemainingText = '';
	if (game.status === 'playing') {
		const remaining = Math.max(0, Math.ceil((PLAY_LIMIT_MS - elapsed) / 1000));
		timeRemainingText = `💬 <b>Chat Phase:</b> <code>${remaining}s</code> remaining (out of 90s)`;
	} else if (game.status === 'voting') {
		const remaining = Math.max(0, Math.ceil((VOTE_LIMIT_MS - elapsed) / 1000));
		timeRemainingText = `🗳️ <b>Voting Phase:</b> <code>${remaining}s</code> remaining (out of 60s)`;
	}

	let txt = `🎭 <b>MASQUERADE STATUS PANEL (Round ${game.round})</b>\n`;
	txt += `──────────────────────\n`;
	txt += `🎯 <b>Active Target:</b> <b>@${esc(targetMaskNickname)}</b>\n`;
	if (timeRemainingText) {
		txt += `⏳ ${timeRemainingText}\n`;
	}
	txt += `──────────────────────\n\n`;
	txt += `🟢 <b>Survivors (${active.length} remaining):</b>\n${active.join('\n')}\n\n`;

	if (eliminated.length > 0) {
		txt += `❌ <b>Eliminated Players (${eliminated.length}):</b>\n${eliminated.join('\n')}\n\n`;
	} else {
		txt += `❌ <b>Eliminated Players:</b> None yet\n\n`;
	}

	txt += `💰 Total Pot: <b>${(game.pot || 0) + 20} 🪙</b> <i>(+20 🪙 House Bonus)</i>`;
	return txt;
}

export async function tickMasqueradeGames(env, token) {
	const activeGamesRows = await env.DB.prepare("SELECT room_id FROM masquerade_games WHERE status IN ('playing', 'voting')").all();
	const activeRoomIds = (activeGamesRows.results || []).map((r) => r.room_id);
	const now = Date.now();

	const PLAY_LIMIT_MS = 90 * 1000;
	const VOTE_LIMIT_MS = 60 * 1000;

	for (const rId of activeRoomIds) {
		const game = await getMasqGame(env.DB, rId);
		if (!game) continue;

		const elapsed = now - game.lastActionTs;

		if (game.status === 'playing') {
			if (elapsed >= PLAY_LIMIT_MS) {
				game.status = 'voting';
				game.lastActionTs = now;

				await env.DB.prepare('DELETE FROM masquerade_votes WHERE room_id = ?').bind(rId).run();
				await saveMasqGame(env.DB, game);

				const roster = await getRoomRoster(env, rId);
				const targetPlayer = game.players[game.currentTargetId];
				const maskOwner = game.players[targetPlayer.mockUserId];
				const maskNickname =
					maskOwner.realProfile.nickname !== 'identity_anon' && maskOwner.realProfile.nickname !== 'Anon'
						? maskOwner.realProfile.nickname
						: maskOwner.name;

				for (const item of roster) {
					const mId = item.split('|')[0];
					const votingAlert =
						`🗳️ <b>TIME IS UP! The Chat Phase has ended.</b>\n\n` +
						`It is now time to cast your guesses! Who is wearing the mask of <b>@${esc(maskNickname)}</b>? We have sent the ballot directly to your private chat. You have <b>60 seconds</b> to vote!`;
					await sendMessageHTML(mId, votingAlert, token).catch(() => {});
				}

				for (const uid of Object.keys(game.players)) {
					await triggerPrivateVotingBallots(env, rId, uid, token).catch(() => {});
				}
			}
		} else if (game.status === 'voting') {
			const votes = await getMasqVotes(env.DB, rId, game.currentTargetId);
			const activePlayersCount = Object.keys(game.players).filter((id) => !game.players[id].eliminated).length;
			const expectedVotesCount = activePlayersCount - 1;

			const timerExpired = elapsed >= VOTE_LIMIT_MS;
			const everyoneVoted = votes.length >= expectedVotesCount;

			if (timerExpired || everyoneVoted) {
				await resolveMasqRound(env, game, token);
			}
		}
	}
}

export async function resolveMasqRound(env, game, token) {
	const roomId = game.roomId;
	const votes = await getMasqVotes(env.DB, roomId, game.currentTargetId);
	const now = Date.now();

	const voters = new Set(votes.map((v) => v.voter_id.toString()));
	const activePlayersBefore = Object.entries(game.players).filter(([id, p]) => !p.eliminated);

	const expectedVoterIds = activePlayersBefore.map(([id]) => id).filter((id) => id !== game.currentTargetId);

	const inactiveEliminations = [];
	for (const uid of expectedVoterIds) {
		if (!voters.has(uid)) {
			const p = game.players[uid];
			p.eliminated = true;
			p.realProfile.eliminated = true;
			inactiveEliminations.push(p.name);
		}
	}

	const tallies = {};
	for (const v of votes) {
		const guessedId = v.guessed_user_id;
		tallies[guessedId] = (tallies[guessedId] || 0) + 1;
	}

	const correctVotes = tallies[game.currentTargetId] || 0;
	const totalVotesCast = votes.length;

	const targetPlayer = game.players[game.currentTargetId];
	const maskOwner = game.players[targetPlayer.mockUserId];
	const maskNickname =
		maskOwner.realProfile.nickname !== 'identity_anon' && maskOwner.realProfile.nickname !== 'Anon'
			? maskOwner.realProfile.nickname
			: maskOwner.name;

	const realNickname =
		targetPlayer.realProfile.nickname !== 'identity_anon' && targetPlayer.realProfile.nickname !== 'Anon'
			? targetPlayer.realProfile.nickname
			: targetPlayer.name;

	await env.DB.prepare('DELETE FROM masquerade_votes WHERE room_id = ? AND target_mask_id = ?').bind(roomId, game.currentTargetId).run();

	let announcement = '';

	if (totalVotesCast > 0 && correctVotes >= Math.ceil(totalVotesCast / 2)) {
		targetPlayer.realProfile.eliminated = true;
		targetPlayer.eliminated = true;

		announcement =
			`📊 <b>ROUND ${game.round} RESULTS:</b>\n\n` +
			`🔍 <b>Unmasked!</b> The majority correctly guessed that <b>@${esc(maskNickname)}</b> is indeed <b>${esc(realNickname)}</b>! 💀\n\n` +
			`<b>${esc(realNickname)}</b> has been eliminated from the Masquerade!`;
	} else {
		announcement =
			`📊 <b>ROUND ${game.round} RESULTS:</b>\n\n` +
			`🎭 <b>Deception Successful!</b> The group failed to guess who is wearing the mask of <b>@${esc(maskNickname)}</b>!\n\n` +
			`<b>@${esc(maskNickname)}</b> successfully deceives the room and survives! 🎉`;
	}

	if (inactiveEliminations.length > 0) {
		const listStr = inactiveEliminations.map((name) => `• <b>${esc(name)}</b>`).join('\n');
		announcement +=
			`\n\n💤 <b>Inactivity Mod-Kills:</b>\n` +
			`The following players failed to vote in time and have been unmasked and eliminated:\n${listStr}`;
	}

	await saveMasqGame(env.DB, game);

	const groupRoster = await getRoomRoster(env, roomId);
	for (const item of groupRoster) {
		const mId = item.split('|')[0];
		await sendMessageHTML(mId, announcement, token).catch(() => {});
	}

	const activePlayersAfter = Object.entries(game.players).filter(([id, p]) => !p.eliminated);
	if (activePlayersAfter.length <= 3) {
		game.status = 'ended';
		await saveMasqGame(env.DB, game);

		const totalPot = (game.pot || 0) + 20;
		const share = activePlayersAfter.length > 0 ? Math.floor(totalPot / activePlayersAfter.length) : 0;
		const winnersNames = [];

		for (const [wId, p] of activePlayersAfter) {
			let wUser = await getUser(env, wId);
			if (wUser) {
				wUser.wallet.coins = (wUser.wallet.coins || 0) + share;
				await saveUser(env, wId, wUser);
				await logTransaction(env, wId, share, `masq_win_reward_${roomId}`);
				await trackEconomy(env, share, 'faucet');
				winnersNames.push(`<b>${esc(p.name)}</b>`);
			}
		}

		let revealLines = [];
		for (const [uid, p] of Object.entries(game.players)) {
			const mOwner = game.players[p.mockUserId];
			const realNick = p.realProfile.nickname !== 'identity_anon' && p.realProfile.nickname !== 'Anon' ? p.realProfile.nickname : p.name;
			const mNick =
				mOwner.realProfile.nickname !== 'identity_anon' && mOwner.realProfile.nickname !== 'Anon'
					? mOwner.realProfile.nickname
					: mOwner.name;
			const statusStr = p.eliminated ? '❌ Eliminated' : '🏆 Survivor';
			revealLines.push(`• <b>${esc(realNick)}</b> was wearing the mask of <b>@${esc(mNick)}</b> [${statusStr}]`);
		}

		let winHeader = '';
		if (activePlayersAfter.length === 3) {
			winHeader =
				`🏆 <b>THE MASQUERADE HAS CONCLUDED!</b>\n\n` +
				`Only 3 players remain unmasked! The winners of this Masquerade are:\n` +
				`${winnersNames.join(', ')} (+${share} 🪙 each!)\n\n`;
		} else if (activePlayersAfter.length === 2) {
			winHeader =
				`🏆 <b>THE MASQUERADE HAS CONCLUDED!</b>\n\n` +
				`Only 2 players remain unmasked! The winners of this Masquerade are:\n` +
				`${winnersNames.join(' and ')} (+${share} 🪙 each!)\n\n`;
		} else if (activePlayersAfter.length === 1) {
			winHeader =
				`🏆 <b>THE MASQUERADE HAS CONCLUDED!</b>\n\n` +
				`Only 1 player remains unmasked! The sole winner of this Masquerade is:\n` +
				`${winnersNames[0]} (+${share} 🪙!)\n\n`;
		} else {
			winHeader =
				`💀 <b>THE MASQUERADE HAS CONCLUDED!</b>\n\n` + `All active players have been unmasked and eliminated. No winners this round!\n\n`;
		}

		const winText = winHeader + `📊 <b>The True Identities Revealed:</b>\n` + `${revealLines.join('\n')}`;

		for (const item of groupRoster) {
			const mId = item.split('|')[0];
			await sendMessageHTML(mId, winText, token).catch(() => {});
		}

		await deleteMasqGame(env.DB, roomId);
	} else {
		game.round += 1;
		game.status = 'playing';
		game.lastActionTs = Date.now();

		const nextTargetId = activePlayersAfter[Math.floor(Math.random() * activePlayersAfter.length)][0];
		game.currentTargetId = nextTargetId;

		await saveMasqGame(env.DB, game);

		const nextDashboardText = buildMasqDashboard(game, 'en');
		for (const item of groupRoster) {
			const mId = item.split('|')[0];
			await sendMessageHTML(mId, nextDashboardText, token).catch(() => {});
		}
	}
}

registerGame('masquerade', {
	async handleAction(env, roomId, userId, action, data, token) {
		if (action === 'init_lobby') {
			return await initMasqLobby(env, roomId, userId);
		}
		if (action === 'join') {
			return await joinMasqTable(env, roomId, userId, data.name);
		}
		if (action === 'leave') {
			return await leaveMasqTable(env, roomId, userId);
		}
		if (action === 'start') {
			return await startMasqGame(env, roomId, token);
		}
		if (action === 'cast') {
			const payload = data.rawData.replace(`masq_cast_${roomId}_`, '');
			const lastUnderscore = payload.lastIndexOf('_');
			const targetId = payload.substring(0, lastUnderscore);
			const guessedUserId = payload.substring(lastUnderscore + 1);

			await recordMasqVote(env.DB, roomId, userId, targetId, guessedUserId);
			await tg('deleteMessage', { chat_id: userId, message_id: data.msgId }, token).catch(() => {});

			const game = await getMasqGame(env.DB, roomId);
			const guessedName = game?.players[guessedUserId]?.name || 'Anon';
			await sendMessageHTML(userId, `🗳️ <b>Vote Registered:</b> You guessed <b>${esc(guessedName)}</b>.`, token);
		}
	},
});
