// src/handlers/callbacks/chat.js
import { answerCallback, tg, sendMessageHTML, sendMenu, sendMenuOrEdit } from '../../lib/telegram.js';
import { t } from '../../config/locales.js';
import { showMainMenu, sendHubMenu, sendPartyBoard } from '../../ui/chat.js';
import { sendFeedMenu, sendInboxMenu } from '../../ui/feed.js';
import { getRoom, getRoomRoster, getUser, resolveTID, executeJailVote, saveUser, joinRoom } from '../../lib/db.js';
import { esc } from '../../lib/utils.js';
import { isClubOwner } from '../../core/clubs.js';

export async function handleChatCallbacks(context) {
	let { user } = context;
	const { env, data, chatId, token, msgId, cb, ctx } = context;
	const lang = user.profile.botLang || 'en';
	const meta = user.groupId ? await getRoom(env, user.groupId) : null;
	const isHost = meta && meta.hostId === chatId.toString();

	if (data.startsWith('party_join_direct_')) {
		const partyId = data.replace('party_join_direct_', '');
		const { performDirectJoin } = await import('./chat/join.js');
		return performDirectJoin(partyId, context);
	}

	if (data.startsWith('jail_page_')) {
		const page = parseInt(data.split('_')[2]) || 1;
		const { sendGroupJailPicker } = await import('../../ui/chat.js');
		return sendGroupJailPicker(chatId, user, env, token, msgId, page);
	}

	if (data.startsWith('jail_target_')) {
		const targetBotId = data.replace('jail_target_', '');
		const targetId = await resolveTID(env, targetBotId);

		if (!targetId) {
			return answerCallback(cb.id, token, t(lang, 'err_user_not_found'), true);
		}

		const res = await executeJailVote(env, chatId, user, targetId, token, lang);

		if (res && !res.success) {
			return answerCallback(cb.id, token, res.msg, true);
		}

		await answerCallback(cb.id, token);
		await tg('deleteMessage', { chat_id: chatId, message_id: msgId }, token).catch(() => {});

		if (res && res.sentenced) {

			// FAKE JAIL INTERCEPTION
			if (res.isFakeJail) {
				const roomRoster = await getRoomRoster(env, res.oldGroupId);
				for (const item of roomRoster) {
					const mId = item.split('|')[0];
					const { getObserverGhostIndex } = await import('../../lib/db.js');
					const gIdx = getObserverGhostIndex(res.oldGroupId, targetId, mId);

					const groupNotice = `🔒 <b>👻 Ghost_${gIdx}</b> has been sent to the Jail after receiving 3 votes!`;
					await sendMessageHTML(mId, groupNotice, token).catch(() => {});
				}
				return;
			}

			// imprison() already moved and notified the target (src/core/jail.js).
			// Inform original room
			const roomRoster = await getRoomRoster(env, res.oldGroupId);
			for (const item of roomRoster) {
				const mId = item.split('|')[0];
				const mData = await getUser(env, mId);
				const mLang = mData?.profile?.botLang || 'en';
				const jailTitleRoom =
					res.jailId === 'nsfw_jail'
						? t(mLang, 'lobby_name_nsfw_jail') === 'lobby_name_nsfw_jail'
							? 'Horny Jail 🔞'
							: t(mLang, 'lobby_name_nsfw_jail')
						: t(mLang, 'lobby_name_sfw_jail') === 'lobby_name_sfw_jail'
							? 'Jail 🔒'
							: t(mLang, 'lobby_name_sfw_jail');

				const groupNotice =
					t(mLang, 'msg_user_sentenced_group_notice') === 'msg_user_sentenced_group_notice'
						? `🔒 <b>${esc(res.targetName)}</b> has been sent to the ${jailTitleRoom} after receiving 3 votes!`
						: t(mLang, 'msg_user_sentenced_group_notice', { name: esc(res.targetName), jail: jailTitleRoom });
				await sendMessageHTML(mId, groupNotice, token).catch(() => {});
			}

		} else if (res) {
			// Broadcast vote progress to original room
			const roomRoster = await getRoomRoster(env, user.groupId);
			for (const item of roomRoster) {
				const mId = item.split('|')[0];
				const mData = await getUser(env, mId);
				const mLang = mData?.profile?.botLang || 'en';
				const voteNotice =
					t(mLang, 'msg_jail_vote_notice') === 'msg_jail_vote_notice'
						? `⚖️ <b>Jail Vote:</b> <b>${esc(res.voterName)}</b> wants to send <b>${esc(res.targetName)}</b> to jail. (${res.currentVotes}/${res.votesNeeded} votes cast. Use <code>/jail</code> to vote!)`
						: t(mLang, 'msg_jail_vote_notice', {
								voter: esc(res.voterName),
								target: esc(res.targetName),
								current: res.currentVotes,
								needed: res.votesNeeded,
							});
				await sendMessageHTML(mId, voteNotice, token).catch(() => {});
			}
		}
		return;
	}

	// src/handlers/callbacks/chat.js -> inside handleChatCallbacks()

	if (data.startsWith('tag_user_')) {
		const targetBotId = data.replace('tag_user_', '');
		const targetId = await resolveTID(env, targetBotId);

		if (!targetId) {
			return answerCallback(cb.id, token, t(lang, 'err_user_not_found'), true);
		}

		let targetUser = await getUser(env, targetId);
		if (!targetUser || targetUser.groupId !== user.groupId) {
			return answerCallback(cb.id, token, '❌ That user is no longer in this room.', true);
		}

		user.awaitingInput = `tag_message_text:${targetBotId}`;
		user.awaitingInputTs = Date.now();
		await saveUser(env, chatId, user);

		await answerCallback(cb.id, token);
		await tg('deleteMessage', { chat_id: chatId, message_id: msgId }, token).catch(() => {});

		// 🛡️ SECURITY OVERRIDE: Hide real nickname from the tagger's private prompt if target is a ghost
		const isGhost = targetUser.ghostEnabled && (targetUser.ghostUntil || 0) > Date.now();
		let targetName = '';
		if (isGhost) {
			const { getObserverGhostIndex } = await import('../../lib/db.js');
			const gIdx = getObserverGhostIndex(user.groupId, targetId, chatId);
			targetName = `Ghost_${gIdx}`;
		} else {
			targetName =
				targetUser.profile?.nickname !== 'identity_anon' && targetUser.profile?.nickname !== 'Anon'
					? targetUser.profile.nickname
					: targetUser.tempName;
		}

		return sendMessageHTML(
			chatId,
			`🏷️ <b>Mention @${esc(targetName)}:</b>\n\nType your message below. It will be delivered to the group room with a high-priority mention tag pointing directly to them!`,
			token,
		);
	}

	// 1. Point to Games/Arcade Handler immediately if triggered
	if (
		data === 'game_spin' ||
		data === 'play_blackjack' ||
		data.startsWith('bj_') ||
		data.startsWith('throw_dice_') ||
		data.startsWith('arcade_')
	) {
		return (await import('./games.js')).handleGameCallbacks(context);
	}

	if (data === 'group_arcade') {
		const { sendArcadeMenu } = await import('../../ui/chat.js');
		return sendArcadeMenu(chatId, user, token, msgId);
	}

	// --- 🛎️ INMATE "CALL STAFF" EMERGENCY RELAY ---
	// src/handlers/callbacks/chat.js (Inside handleChatCallbacks)

	// --- 🛎️ INMATE "CALL STAFF" EMERGENCY RELAY ---
	if (data.startsWith('jail_ping_mods_')) {
		const jailId = data.replace('jail_ping_mods_', '');

		// 🎯 FIXED: Direct, reference-safe check on user.groupId
		if (user.groupId !== 'sfw_jail' && user.groupId !== 'nsfw_jail') {
			return answerCallback(cb.id, token, '❌ You are not inside a jail room.', true);
		}

		const now = Date.now();
		const cooldownKey = `last_jail_alert_from:${chatId}`;

		// Verify 10-minute rate limit per inmate to prevent button spamming
		const cooldownRow = await env.DB.prepare('SELECT 1 FROM cooldowns WHERE key = ? AND CAST(expires_at AS INTEGER) > CAST(? AS INTEGER)')
			.bind(cooldownKey, now)
			.first();

		if (cooldownRow) {
			return answerCallback(cb.id, token, '⏳ You already called a Moderator recently. Please wait.', true);
		}

		// 🎯 FIXED: Save the cooldown key cleanly
		await env.DB.prepare('INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES (?, ?)')
			.bind(cooldownKey, now + 10 * 60 * 1000)
			.run();

		await answerCallback(cb.id, token, '📣 Help request dispatched to moderators!', true);

		// Query moderators and notify them dynamically
		const { getModUserIds } = await import('../../lib/db.js');
		const mods = await getModUserIds(env);
		const staffToNotify = new Set(mods);
		if (env.ADMIN_ID) staffToNotify.add(env.ADMIN_ID.toString());

		const name = user.profile?.nickname !== 'identity_anon' ? user.profile.nickname : user.tempName;
		const alias = user.botId;
		const jailLabel = jailId === 'nsfw_jail' ? 'Horny Jail 🔞' : 'SFW Jail 🔒'; // 🎯 FIXED: Direct safe label binding

		const alertText =
			`🛎️ <b>Inmate Call Alert!</b>\n` +
			`──────────────────────\n` +
			`An inmate in the <b>${jailLabel}</b> is requesting to talk with staff:\n\n` +
			`• Name: <b>${esc(name)}</b>\n` +
			`• Alias: <code>${alias}</code>\n` +
			`• TG ID: <code>${chatId}</code>\n` +
			`──────────────────────\n` +
			`Use the shortcut below to enter their jail room!`;

		const alertButtons = [[{ text: `🚪 Visit ${jailLabel}`, callback_data: `join_lobby_${user.groupId}` }]];

		const { sendMenu } = await import('../../lib/telegram.js');
		for (const staffId of staffToNotify) {
			await sendMenu(staffId, alertText, alertButtons, token, 'HTML').catch(() => {});
		}
		return;
	}

	// 2. Point to Sub-Modules based on callback prefixes
	if (data.startsWith('confirm_join_room_')) {
		const { performDirectJoin } = await import('./chat/join.js');
		const partyId = data.replace('confirm_join_room_', '');
		return performDirectJoin(partyId, { ...context, isConfirmed: true });
	}

	if (data.startsWith('join_lobby_')) {
		const { handleLobbyCallbacks } = await import('./chat/rooms.js');
		return handleLobbyCallbacks(context);
	}

	if (data === 'start_group') return sendHubMenu(chatId, user, token, msgId);

	if (
		data === 'hub_view_sfw' ||
		data === 'hub_view_communities' ||
		data === 'hub_view_all' ||
		data === 'hub_view_nsfw' ||
		data === 'join_quick_group_sfw' ||
		data === 'join_quick_group_nsfw' ||
		data.startsWith('search_group_') ||
		data === 'group_who' ||
		data.startsWith('group_who_page_') ||
		data.startsWith('group_member_')
	) {
		const { handleRoomCallbacks } = await import('./chat/rooms.js');
		return handleRoomCallbacks(context);
	}

	if (data === 'hub_view_parties' || data === 'view_party_board') {
		return sendPartyBoard(chatId, user, env, token, msgId);
	}

	if (
		data === 'view_my_parties' ||
		data.startsWith('host_') ||
		data.startsWith('party_cancel_') ||
		data.startsWith('party_do_cancel_') ||
		data.startsWith('manage_party_') ||
		data.startsWith('party_pub_') ||
		data.startsWith('party_sil_') ||
		data.startsWith('party_mute_') || // 🎯 ADDED: Sub-routing mute
		data.startsWith('party_unmute_') || // 🎯 ADDED: Sub-routing unmute
		data.startsWith('party_kick_') || // 🎯 ADDED: Sub-routing kick
		data.startsWith('party_ban_') || // 🎯 ADDED: Sub-routing ban
		data.startsWith('party_join_direct_') // 🎯 ADDED: Direct join route
	) {
		const { handlePartyCallbacks } = await import('./chat/parties.js');
		return handlePartyCallbacks(context);
	}

	if (data === 'view_feed') return sendFeedMenu(chatId, env, token, msgId);
	if (data === 'view_inbox') return sendInboxMenu(chatId, user, env, token, msgId);

	if (data.startsWith('accept_inbox_') || data.startsWith('force_accept_inbox_') || data.startsWith('delete_inbox_')) {
		const { handleInboxCallbacks } = await import('./chat/inbox.js');
		return handleInboxCallbacks(context);
	}

	if (
		data === 'start_1v1' ||
		data.startsWith('connect_campaign_') ||
		data === 'search_global' ||
		data === 'search_filtered' ||
		data === 'do_stop' ||
		data === 'force_stop' ||
		data === 'do_next' ||
		data.startsWith('confirm_')
	) {
		const { handleMatchingCallbacks } = await import('./chat/matching.js');
		return handleMatchingCallbacks(context);
	}

	if (data === 'poll_init' || data === 'poll_set_anon' || data === 'poll_set_public' || data.startsWith('poll_vote_')) {
		const { handlePollCallbacks } = await import('./chat/polls.js');
		return handlePollCallbacks(context);
	}

	if (data === 'back_chat') {
		if (user.state === 'in_group' && user.groupId) {
			const roster = await getRoomRoster(env, user.groupId);
			const meta = await getRoom(env, user.groupId);
			const uiChat = await import('../../ui/chat.js');
			return uiChat.announceJoin(chatId, user, roster, meta, token);
		}
		if (user.state === 'in_1v1' && user.partnerId) {
			const { sendMatchedCard } = await import('../../ui/chat.js');
			const partner = await getUser(env, user.partnerId);
			if (partner) return sendMatchedCard(chatId, user, partner, token, 'partner_info_title');
		}
		return showMainMenu(chatId, token, user);
	}

	if (data === 'group_skip') {
		await answerCallback(cb.id, token);
		const { handleCommands } = await import('../commands.js');
		return handleCommands({ chat: { id: chatId }, text: '/next' }, user, env, ctx);
	}

	if (data === 'err_nsfw_gate') {
		return answerCallback(cb.id, token, t(lang, 'err_party_nsfw_gate'), true);
	}

	// ==========================================
	// 3.11. SPORTS VAULT BETTING ROUTING CALLBACKS
	// ==========================================
	// ==========================================
	// 3.11. SPORTS VAULT BETTING ROUTING CALLBACKS
	// ==========================================
	if (data.startsWith('bet_')) {
		if (!user.groupId) {
			return answerCallback(cb.id, token, '❌ You are not inside a group room.', true);
		}

		const { getActiveBetEvent, getSpecificUserBet, updateBetEventStatus, getRoomRoster, getClub } = await import('../../lib/db.js');

		if (data.startsWith('bet_init_')) {
			const event = await getActiveBetEvent(env.DB, user.groupId);
			if (event) {
				const { renderBetPoolDashboard } = await import('../../core/betting.js');
				const { chunkArray } = await import('../../lib/utils.js');

				const dashboard = await renderBetPoolDashboard(env, user.groupId, lang);

				// 🛡️ SECURITY AUDIT: Only the Club Owner can manage pools inside a Club room [3]
				// The host runs the pool: a club's owner, else whoever opened it (or staff).
				const isClub = user.groupId?.startsWith('club_');
				let isHost;
				if (isClub) {
					const club = await getClub(env.DB, user.groupId);
					isHost = !!club && isClubOwner(club, user, chatId);
				} else {
					isHost = [String(chatId), String(user.id)].includes(String(event.creatorId)) || !!user.isAdmin || !!user.isMod;
				}
				const myBet = (await getSpecificUserBet(env.DB, event.id, user.id)) || (await getSpecificUserBet(env.DB, event.id, chatId));

				let userBetStr = '';
				if (myBet) {
					const choiceName = event.options[myBet.option_index] || 'Unknown';
					userBetStr = `\n💰 <b>Your active bet:</b> <code>${myBet.amount} 🪙</code> on <b>${esc(choiceName)}</b>\n`;
				}

				const buttons = [];
				if (event.status === 'open') {
					const optionRows = chunkArray(
						event.options.map((opt, idx) => ({
							text: `Bet on ${opt}`,
							callback_data: `bet_opt_${event.id}_${idx}`,
						})),
						2,
					);
					buttons.push(...optionRows);
				}
				if (isHost) {
					const modRow = [];
					if (event.status === 'open') {
						modRow.push({ text: '🔒 Lock Bets', callback_data: `bet_lock_${event.id}` });
					}
					modRow.push({ text: '🏆 Resolve Winner', callback_data: `bet_resolve_menu_${event.id}` });
					modRow.push({ text: '❌ Cancel Pool', callback_data: `bet_cancel_${event.id}` });
					buttons.push(modRow);
				}
				buttons.push([{ text: t(lang, 'btn_cancel'), callback_data: 'back_chat' }]);

				await answerCallback(cb.id, token);
				const { sendMenuOrEdit } = await import('../../lib/telegram.js');
				return sendMenuOrEdit(chatId, dashboard.text + userBetStr, buttons, token, msgId, 'HTML');
			}

			// 🛡️ SECURITY AUDIT: Restrict pool creation inside Club rooms [3]
			const isClub = user.groupId?.startsWith('club_');
			let canCreate = true;
			if (isClub) {
				const club = await getClub(env.DB, user.groupId);
				canCreate = (club && isClubOwner(club, user, chatId)) || user.isAdmin || user.isMod;
			}

			if (!canCreate) {
				return answerCallback(cb.id, token, '❌ Only the company owner can start a betting pool here!', true);
			}

			user.awaitingInput = 'bet_title';
			user.awaitingInputTs = Date.now();
			await saveUser(env, chatId, user);

			await answerCallback(cb.id, token);
			await tg('deleteMessage', { chat_id: chatId, message_id: msgId }, token).catch(() => {});

			return sendMessageHTML(
				chatId,
				`📊 <b>Step 1/2: Title/Question</b>\n\nEnter the name of the sports event or match (e.g. <code>Real Madrid vs Barcelona</code>):`,
				token,
			);
		}

		if (data.startsWith('bet_opt_')) {
			const payload = data.replace('bet_opt_', '');
			const lastUnderscore = payload.lastIndexOf('_');

			const optionIdx = parseInt(payload.substring(lastUnderscore + 1), 10);
			const eventId = payload.substring(0, lastUnderscore);

			const event = await getActiveBetEvent(env.DB, user.groupId);
			if (!event || event.id !== eventId || event.status !== 'open') {
				return answerCallback(cb.id, token, '❌ Betting window has closed!', true);
			}

			const existingBet = await getSpecificUserBet(env.DB, eventId, chatId);
			if (existingBet && existingBet.option_index !== optionIdx) {
				const existingName = event.options[existingBet.option_index] || 'another option';
				return answerCallback(cb.id, token, `❌ You already bet on ${existingName}. You cannot bet on multiple options!`, true);
			}

			user.awaitingInput = `bet_wager_amount:${eventId}:${optionIdx}`;
			user.awaitingInputTs = Date.now();
			await saveUser(env, chatId, user);

			await answerCallback(cb.id, token);
			await tg('deleteMessage', { chat_id: chatId, message_id: msgId }, token).catch(() => {});

			const optionName = event.options[optionIdx] || 'Option';
			return sendMessageHTML(chatId, `🎰 <b>Place Bet on ${esc(optionName)}</b>\n\nEnter the amount of coins you want to wager:`, token);
		}

		if (data.startsWith('bet_lock_')) {
			const eventId = data.replace('bet_lock_', '');
			const event = await getActiveBetEvent(env.DB, user.groupId);

			if (!event || event.id !== eventId) return answerCallback(cb.id, token, '❌ Event not found.');

			// 🛡️ SECURITY AUDIT: Verify Lock Authorization [3]
			const isClub = user.groupId?.startsWith('club_');
			let isAuthorized = false;
			if (isClub) {
				const club = await getClub(env.DB, user.groupId);
				isAuthorized = club && isClubOwner(club, user, chatId); // Removed staff bypass
			} else {
				isAuthorized = event.creatorId === chatId.toString() || user.isAdmin || user.isMod;
			}

			if (!isAuthorized) return answerCallback(cb.id, token, '❌ Access Denied: Only the host/owner can lock bets.', true);

			await updateBetEventStatus(env.DB, eventId, 'locked');
			await answerCallback(cb.id, token, '🔒 Betting Closed! Vault is locked.');
			await tg('deleteMessage', { chat_id: chatId, message_id: msgId }, token).catch(() => {});

			const roster = await getRoomRoster(env, user.groupId);
			for (const item of roster) {
				const mId = item.split('|')[0];
				await sendMessageHTML(
					mId,
					`🔒 <b>Betting Closed:</b> The vault has been locked by the host! No further wagers can be placed. Enjoy the match!`,
					token,
				).catch(() => {});
			}
			return;
		}

		if (data.startsWith('bet_resolve_menu_')) {
			const eventId = data.replace('bet_resolve_menu_', '');
			const event = await getActiveBetEvent(env.DB, user.groupId);

			if (!event || event.id !== eventId) return answerCallback(cb.id, token, '❌ Event not found.');

			// 🛡️ SECURITY AUDIT: Verify Resolve Menu Authorization [3]
			const isClub = user.groupId?.startsWith('club_');
			let isAuthorized = false;
			if (isClub) {
				const club = await getClub(env.DB, user.groupId);
				isAuthorized = club && isClubOwner(club, user, chatId); // Removed staff bypass
			} else {
				isAuthorized = event.creatorId === chatId.toString() || user.isAdmin || user.isMod;
			}

			if (!isAuthorized) return answerCallback(cb.id, token, '❌ Access Denied: Only the host/owner can resolve bets.', true);

			const buttons = event.options.map((opt, idx) => [
				{
					text: `🏆 Resolve: ${opt}`,
					callback_data: `bet_resolve_win_${eventId}_${idx}`,
				},
			]);

			buttons.push([{ text: '❌ Cancel Pool & Refund', callback_data: `bet_cancel_${eventId}` }]);
			buttons.push([{ text: '⬅️ Back', callback_data: 'back_chat' }]);

			await answerCallback(cb.id, token);
			const { sendMenu } = await import('../../lib/telegram.js');
			return sendMenu(
				chatId,
				`🏆 <b>Resolve Winner</b>\n\nSelect the option that won the match to distribute the vault pool:`,
				buttons,
				token,
				'HTML',
			);
		}

		if (data.startsWith('bet_resolve_win_')) {
			const payload = data.replace('bet_resolve_win_', '');
			const lastUnderscore = payload.lastIndexOf('_');
			const eventId = payload.substring(0, lastUnderscore);
			const winOptionIdx = parseInt(payload.substring(lastUnderscore + 1), 10);

			const event = await getActiveBetEvent(env.DB, user.groupId);

			if (!event || event.id !== eventId) return answerCallback(cb.id, token, '❌ Event not found.');

			// 🛡️ SECURITY AUDIT: Verify Resolution Payout Authorization [3]
			const isClub = user.groupId?.startsWith('club_');
			let isAuthorized = false;
			if (isClub) {
				const club = await getClub(env.DB, user.groupId);
				isAuthorized = club && isClubOwner(club, user, chatId); // Removed staff bypass
			} else {
				isAuthorized = event.creatorId === chatId.toString() || user.isAdmin || user.isMod;
			}

			if (!isAuthorized) return answerCallback(cb.id, token, '❌ Access Denied.', true);

			await answerCallback(cb.id, token, '🏆 Processing payouts...');
			await tg('deleteMessage', { chat_id: chatId, message_id: msgId }, token).catch(() => {});

			const { resolveBettingPool } = await import('../../core/betting.js');
			await resolveBettingPool(env, user.groupId, winOptionIdx, token);
			return;
		}

		if (data.startsWith('bet_cancel_')) {
			const eventId = data.replace('bet_cancel_', '');
			const event = await getActiveBetEvent(env.DB, user.groupId);

			if (!event || event.id !== eventId) return answerCallback(cb.id, token, '❌ Event not found.');

			// 🛡️ SECURITY AUDIT: Verify Cancellation Authorization [3]
			const isClub = user.groupId?.startsWith('club_');
			let isAuthorized = false;
			if (isClub) {
				const club = await getClub(env.DB, user.groupId);
				isAuthorized = club && isClubOwner(club, user, chatId); // Removed staff bypass
			} else {
				isAuthorized = event.creatorId === chatId.toString() || user.isAdmin || user.isMod;
			}
			if (!isAuthorized) return answerCallback(cb.id, token, '❌ Access Denied.', true);

			await answerCallback(cb.id, token, '❌ Refunding wagers...');
			await tg('deleteMessage', { chat_id: chatId, message_id: msgId }, token).catch(() => {});

			const { cancelBettingPool } = await import('../../core/betting.js');
			await cancelBettingPool(env, user.groupId, token);
			return;
		}
	}

	// ==========================================
	// 3.12. CLUBS & CORPORATIONS ROUTING CALLBACKS
	// ==========================================
	// Running a club is for its owner (these buttons used to work for anyone with the id).
	const ownerOnly = /^(manage_club_|club_(employees|pay|set_salary_menu|set_salary_select|hire_init|fire|set_price_menu|prompt_price|edit_name|edit_intro|edit_rules|withdraw|dissolve_confirm|dissolve_do)_)/.exec(data);
	if (ownerOnly) {
		const rest = data.slice(ownerOnly[0].length);
		const clubId = (rest.match(/^club_\d+_[\w]+?(?=_|$)/) || rest.match(/^club_[^_]+_[^_]+/) || [rest])[0];
		const { getClub } = await import('../../lib/db.js');
		const club = await getClub(env.DB, clubId);
		if (!club || !(isClubOwner(club, user, chatId) || user.isAdmin)) return answerCallback(cb.id, token, '❌ Only the club owner can do that.', true);
	}

	if (data.startsWith('club_') || data === 'view_clubs_board' || data.startsWith('manage_club_')) {
		const { getClub, getClubMembership, saveClub, getRoomRoster, getClubEmployees } = await import('../../lib/db.js');
		const clubsCore = await import('../../core/clubs.js');
		const { sendClubsBoard, sendClubManagePanel, sendClubEmployeesPanel } = await import('../../ui/clubs.js');

		if (data === 'view_clubs_board') {
			return sendClubsBoard(chatId, user, env, token, msgId);
		}

		if (data === 'club_create_init') {
			const can = clubsCore.canCreateClub(user);
			if (!can.ok) return answerCallback(cb.id, token, can.message, true);
			user.awaitingInput = 'club_create_title';
			user.awaitingInputTs = Date.now();
			await saveUser(env, chatId, user);

			await answerCallback(cb.id, token);
			await tg('deleteMessage', { chat_id: chatId, message_id: msgId }, token).catch(() => {});
			return sendMessageHTML(
				chatId,
				`🏢 <b>Open your club</b> (${clubsCore.createCost()} 🪙)\n\nA club is your own permanent room. You set ticket prices, 80% of what people pay goes to your club's treasury, you plan events there, and the 5 busiest clubs win up to 1000 🪙 every Monday.\n\nType your club's name:`,
				token,
			);
		}

		if (data.startsWith('club_join_select_')) {
			const clubId = data.replace('club_join_select_', '');
			const club = await getClub(env.DB, clubId);
			if (!club) return answerCallback(cb.id, token, '❌ Club not found.');

			// 👑 Owner Bypass
			const isOwner = isClubOwner(club, user, chatId);

			// 👥 Employee Bypass [3]
			const isEmployee = await clubsCore.isClubEmployee(env, clubId, user.id);

			// Premium, Owner, or Employee Bypass [1, 3]
			if (isOwner || isEmployee || user.wallet?.isPremium) {
				const { performDirectJoin } = await import('./chat/join.js');
				const toastMsg = isOwner
					? '👑 Owner Bypass granted!'
					: isEmployee
						? '👥 Employee Bypass granted!'
						: '🌟 Premium Unlimited Access granted!';
				await answerCallback(cb.id, token, toastMsg);
				return performDirectJoin(clubId, context);
			}

			// Non-premium: check active memberships (a ticket, or the free visit)
			const memberRow = await getClubMembership(env.DB, clubId, user.id);
			if (memberRow && (memberRow.expires_at === 0 || memberRow.expires_at > Date.now())) {
				const { performDirectJoin } = await import('./chat/join.js');
				await answerCallback(cb.id, token);
				return performDirectJoin(clubId, context);
			}

			// Offer the free visit (once) and ticket tiers, with what's coming up there
			const { listEvents, whenLabel, ACTIVITIES } = await import('../../core/events.js');
			const upcoming = (await listEvents(env, user, { roomId: clubId, days: 14 }).catch(() => [])).slice(0, 3);
			const programme = upcoming.length
				? `📅 <b>Coming up here</b>\n${upcoming.map((e) => `${ACTIVITIES[e.activity]?.emoji || '📅'} ${whenLabel(e.startsAt, user)}: ${esc(e.title)}`).join('\n')}\n\n`
				: '';
			const canTrial = !(await clubsCore.trialUsed(env, clubId, user.id));
			const txt =
				`🏢 <b>${esc(club.title)}</b>\n\n${programme}` +
				(canTrial ? `👀 First time? Look around free for 30 minutes.\n\n` : '') +
				`🎟️ <b>Tickets</b>:\n` +
				`• 1 Day (24h): <code>${club.priceDay} 🪙</code>\n` +
				`• 7 Days (Weekly): <code>${club.priceWeek} 🪙</code>\n` +
				`• 30 Days (Monthly): <code>${club.priceMonth} 🪙</code>\n` +
				`• Lifetime VIP: <code>${club.priceLifetime} 🪙</code>`;

			const buttons = [
				[
					{ text: `1 Day (${club.priceDay}🪙)`, callback_data: `club_buy_${clubId}_day` },
					{ text: `7 Days (${club.priceWeek}🪙)`, callback_data: `club_buy_${clubId}_week` },
				],
				[
					{ text: `30 Days (${club.priceMonth}🪙)`, callback_data: `club_buy_${clubId}_month` },
					{ text: `Lifetime (${club.priceLifetime}🪙)`, callback_data: `club_buy_${clubId}_life` },
				],
				[{ text: '⬅️ Back to Directory', callback_data: 'view_clubs_board' }],
			];
			if (canTrial) buttons.unshift([{ text: '👀 Free 30-minute visit', callback_data: `club_trial_${clubId}` }]);

			await answerCallback(cb.id, token);
			const { sendMenuOrEdit } = await import('../../lib/telegram.js');

			return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
		}

		if (data.startsWith('club_trial_')) {
			const club = await getClub(env.DB, data.slice('club_trial_'.length));
			if (!club) return answerCallback(cb.id, token, '❌ Club not found.', true);
			const r = await clubsCore.startTrial(env, club, user);
			if (!r.ok) return answerCallback(cb.id, token, r.message, true);
			await answerCallback(cb.id, token, '👀 Enjoy! Your free visit lasts 30 minutes.');
			const { performDirectJoin } = await import('./chat/join.js');
			return performDirectJoin(club.id, context);
		}

		if (data.startsWith('club_withdraw_')) {
			const clubId = data.slice('club_withdraw_'.length);
			user.awaitingInput = `club_withdraw_amount:${clubId}`;
			user.awaitingInputTs = Date.now();
			await saveUser(env, chatId, user);
			await answerCallback(cb.id, token);
			const club = await getClub(env.DB, clubId);
			return sendMessageHTML(chatId, `💸 <b>Withdraw from the treasury</b>\n\nIt holds <b>${club.balance} 🪙</b>. How many coins do you want in your wallet?`, token);
		}

		if (data.startsWith('club_dissolve_confirm_')) {
			const clubId = data.slice('club_dissolve_confirm_'.length);
			const club = await getClub(env.DB, clubId);
			await answerCallback(cb.id, token);
			return sendMenuOrEdit(
				chatId,
				`❌ <b>Close ${esc(club.title)}?</b>\n\nThe room goes away for everyone and tickets stop working. The treasury (<b>${club.balance} 🪙</b>) goes to your wallet. This can't be undone.`,
				[[{ text: '❌ Yes, close the club', callback_data: `club_dissolve_do_${clubId}` }], [{ text: '⬅️ Keep it', callback_data: `manage_club_${clubId}` }]],
				token,
				msgId,
				'HTML',
			);
		}

		if (data.startsWith('club_dissolve_do_')) {
			const clubId = data.slice('club_dissolve_do_'.length);
			const club = await getClub(env.DB, clubId);
			if (club.balance > 0) await clubsCore.withdraw(env, user, clubId, club.balance, chatId);
			const { leaveGroup } = await import('../../core/groups.js');
			const { results: inside } = await env.DB.prepare('SELECT user_id FROM room_members WHERE room_id = ?').bind(clubId).all();
			for (const m of inside || []) {
				const u = await getUser(env, m.user_id);
				if (u) await leaveGroup(env, m.user_id, u, token).catch(() => {});
				if (m.user_id !== user.id) await sendMessageHTML(m.user_id, `🏢 <b>${esc(club.title)}</b> was closed by its owner.`, token).catch(() => {});
			}
			await env.DB.batch([
				env.DB.prepare('DELETE FROM clubs WHERE id = ?').bind(clubId),
				env.DB.prepare('DELETE FROM rooms WHERE id = ?').bind(clubId),
				env.DB.prepare('DELETE FROM room_members WHERE room_id = ?').bind(clubId),
				env.DB.prepare('DELETE FROM club_memberships WHERE club_id = ?').bind(clubId),
				env.DB.prepare('DELETE FROM club_employees WHERE club_id = ?').bind(clubId),
				env.DB.prepare('DELETE FROM club_messages_count WHERE club_id = ?').bind(clubId),
				env.DB.prepare("UPDATE events SET status = 'cancelled' WHERE room_id = ? AND status IN ('pending', 'scheduled')").bind(clubId),
			]);
			await answerCallback(cb.id, token, '🏢 Club closed.', true);
			return sendClubsBoard(chatId, user, env, token, msgId);
		}

		if (data.startsWith('club_buy_')) {
			const payload = data.replace('club_buy_', '');
			const lastUnderscore = payload.lastIndexOf('_');
			const clubId = payload.substring(0, lastUnderscore);
			const tier = payload.substring(lastUnderscore + 1);

			const club = await getClub(env.DB, clubId);
			if (!club) return answerCallback(cb.id, token, '❌ Club not found.');

			const priceMap = { day: club.priceDay, week: club.priceWeek, month: club.priceMonth, life: club.priceLifetime };
			const price = priceMap[tier] || 500;

			if (user.wallet.coins < price) {
				return answerCallback(cb.id, token, `❌ Need ${price} 🪙 to purchase this ticket!`, true);
			}

			// Deduct from player
			user.wallet.coins -= price;
			await saveUser(env, chatId, user);

			const { logTransaction, trackEconomy } = await import('../../lib/db.js');
			await logTransaction(env, user.id, -price, `club_ticket_${tier}_${clubId}`, user.groupId);
			await trackEconomy(env, price, 'sink');

			// 80% to the club's treasury, 20% leaves the economy (core/clubs.js)
			const share = await clubsCore.clubIncome(env, club, price);
			if (!isClubOwner(club, user, chatId)) {
				await sendMessageHTML(club.ownerId, `🎟️ Someone bought a ${tier === 'life' ? 'lifetime' : tier} ticket to <b>${esc(club.title)}</b>: <b>+${share} 🪙</b> in the treasury.`, token, { disable_notification: true }).catch(() => {});
			}

			// Save membership duration
			const durMap = { day: 24 * 3600 * 1000, week: 7 * 24 * 3600 * 1000, month: 30 * 24 * 3600 * 1000, life: 0 };
			const expiresAt = durMap[tier] === 0 ? 0 : Date.now() + durMap[tier];

			await env.DB.prepare(
				`INSERT INTO club_memberships (club_id, user_id, expires_at)
				 VALUES (?, ?, ?)
				 ON CONFLICT(club_id, user_id) DO UPDATE SET expires_at = excluded.expires_at`,
			)
				.bind(clubId, user.id, expiresAt)
				.run();

			await answerCallback(cb.id, token, '🎟️ Ticket purchased successfully!', true);

			const { performDirectJoin } = await import('./chat/join.js');
			return performDirectJoin(clubId, context);
		}

		if (data.startsWith('club_employees_')) {
			const clubId = data.replace('club_employees_', '');
			await answerCallback(cb.id, token);
			return sendClubEmployeesPanel(chatId, clubId, env, token, msgId);
		}
		if (data.startsWith('club_pay_')) {
			const payload = data.replace('club_pay_', '');

			let clubId, employeeRawId;
			const uIndex = payload.lastIndexOf('_u_');
			if (uIndex !== -1) {
				clubId = payload.substring(0, uIndex);
				employeeRawId = payload.substring(uIndex + 1);
			} else {
				const lastUnderscore = payload.lastIndexOf('_');
				clubId = payload.substring(0, lastUnderscore);
				employeeRawId = payload.substring(lastUnderscore + 1);
			}

			const employeeId = await resolveTID(env, employeeRawId);
			if (!employeeId) return answerCallback(cb.id, token, '❌ Employee not found.', true);

			await answerCallback(cb.id, token);
			const { processClubPayroll } = await import('../../core/clubs.js');
			const res = await processClubPayroll(env, clubId, employeeId, token);

			if (res.success) {
				await sendMessageHTML(chatId, `✅ <b>Salary paid:</b> Disbursed weekly salary of <b>${res.salary} 🪙</b>.`, token);
			} else {
				await sendMessageHTML(chatId, `❌ <b>Payroll Failed:</b> ${res.err}`, token);
			}
			return sendClubEmployeesPanel(chatId, clubId, env, token, msgId);
		}

		if (data.startsWith('club_set_salary_menu_')) {
			const clubId = data.replace('club_set_salary_menu_', '');
			await answerCallback(cb.id, token);

			const employees = await getClubEmployees(env.DB, clubId);
			let txt = `⚙️ <b>Set Employee Salary</b>\n\nSelect an employee to modify their salary rate:`;
			const buttons = [];

			if (employees.length === 0) {
				txt = `⚙️ <b>Set Employee Salary</b>\n\n<i>No employees are currently hired. You can hire members using their group profile cards!</i>`;
			} else {
				for (const r of employees) {
					const uData = await getUser(env, r.user_id);
					const name = uData ? uData.profile?.nickname || uData.tempName : 'Employee';
					buttons.push([
						{
							text: `👤 ${name} (${r.salary} 🪙/wk)`,
							callback_data: `club_set_salary_select_${clubId}_${r.user_id}`,
						},
					]);
				}
			}
			buttons.push([{ text: '⬅️ Back to Payroll', callback_data: `club_employees_${clubId}` }]);
			return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
		}

		if (data.startsWith('club_set_salary_select_')) {
			const payload = data.replace('club_set_salary_select_', '');

			let clubId, employeeRawId;
			const uIndex = payload.lastIndexOf('_u_');
			if (uIndex !== -1) {
				clubId = payload.substring(0, uIndex);
				employeeRawId = payload.substring(uIndex + 1);
			} else {
				const lastUnderscore = payload.lastIndexOf('_');
				clubId = payload.substring(0, lastUnderscore);
				employeeRawId = payload.substring(lastUnderscore + 1);
			}

			const employeeId = await resolveTID(env, employeeRawId);
			if (!employeeId) return answerCallback(cb.id, token, '❌ Employee not found.', true);

			user.awaitingInput = `club_set_salary_val:${clubId}:${employeeId}`;
			user.awaitingInputTs = Date.now();
			await saveUser(env, chatId, user);

			await answerCallback(cb.id, token);
			await tg('deleteMessage', { chat_id: chatId, message_id: msgId }, token).catch(() => {});

			const empUser = await getUser(env, employeeId);
			const empName = empUser ? empUser.profile?.nickname || empUser.tempName : 'Employee';

			return sendMessageHTML(chatId, `💼 <b>Set Salary for ${esc(empName)}</b>\n\nEnter the new weekly salary rate (coins):`, token);
		}

		if (data.startsWith('manage_club_')) {
			const clubId = data.replace('manage_club_', '');
			await answerCallback(cb.id, token);
			return sendClubManagePanel(chatId, clubId, env, token, msgId);
		}

		if (data.startsWith('club_hire_init_')) {
			const payload = data.replace('club_hire_init_', '');

			let clubId, employeeBotId;
			const uIndex = payload.lastIndexOf('_u_');
			if (uIndex !== -1) {
				clubId = payload.substring(0, uIndex);
				employeeBotId = payload.substring(uIndex + 1);
			} else {
				const lastUnderscore = payload.lastIndexOf('_');
				clubId = payload.substring(0, lastUnderscore);
				employeeBotId = payload.substring(lastUnderscore + 1);
			}

			user.awaitingInput = `club_hire_salary:${clubId}:${employeeBotId}`;
			user.awaitingInputTs = Date.now();
			await saveUser(env, chatId, user);

			await answerCallback(cb.id, token);
			await tg('deleteMessage', { chat_id: chatId, message_id: msgId }, token).catch(() => {});

			return sendMessageHTML(
				chatId,
				`💼 <b>Hire Employee</b>\n\nEnter the weekly salary rate (coins) you want to offer this employee:`,
				token,
			);
		}

		if (data.startsWith('club_fire_')) {
			const payload = data.replace('club_fire_', '');

			let clubId, employeeRawId;
			const uIndex = payload.lastIndexOf('_u_');
			if (uIndex !== -1) {
				clubId = payload.substring(0, uIndex);
				employeeRawId = payload.substring(uIndex + 1);
			} else {
				const lastUnderscore = payload.lastIndexOf('_');
				clubId = payload.substring(0, lastUnderscore);
				employeeRawId = payload.substring(lastUnderscore + 1);
			}

			const employeeId = await resolveTID(env, employeeRawId);
			if (!employeeId) return answerCallback(cb.id, token, '❌ Employee not found.', true);

			await env.DB.prepare('DELETE FROM club_employees WHERE club_id = ? AND user_id = ?').bind(clubId, employeeId.toString()).run();

			await answerCallback(cb.id, token, '🥾 Employment contract terminated.', true);
			await sendMessageHTML(employeeId, '💼 <b>Employment Terminated:</b> Your contract has been dissolved by the owner.', token).catch(
				() => {},
			);

			const { sendGroupMemberCard } = await import('../../ui/chat.js');
			return sendGroupMemberCard(chatId, employeeId, env, token);
		}

		if (data.startsWith('club_deposit_')) {
			const clubId = data.replace('club_deposit_', '');
			user.awaitingInput = `club_deposit_amount:${clubId}`;
			user.awaitingInputTs = Date.now();
			await saveUser(env, chatId, user);

			await answerCallback(cb.id, token);
			await tg('deleteMessage', { chat_id: chatId, message_id: msgId }, token).catch(() => {});

			return sendMessageHTML(
				chatId,
				`💰 <b>Deposit Coins to Vault</b>\n\nEnter the amount of coins you want to transfer from your personal wallet to your company's vault:`,
				token,
			);
		}

		if (data.startsWith('club_set_price_menu_')) {
			const clubId = data.replace('club_set_price_menu_', '');
			const club = await getClub(env.DB, clubId);
			if (!club) return answerCallback(cb.id, token, '❌ Club not found.');

			const buttons = [
				[
					{ text: `Day Rate (${club.priceDay}🪙)`, callback_data: `club_prompt_price_${clubId}_day` },
					{ text: `Week Rate (${club.priceWeek}🪙)`, callback_data: `club_prompt_price_${clubId}_week` },
				],
				[
					{ text: `Month Rate (${club.priceMonth}🪙)`, callback_data: `club_prompt_price_${clubId}_month` },
					{ text: `Lifetime VIP (${club.priceLifetime}🪙)`, callback_data: `club_prompt_price_${clubId}_life` },
				],
				[{ text: '⬅️ Back to Panel', callback_data: `manage_club_${clubId}` }],
			];

			await answerCallback(cb.id, token);
			return sendMenuOrEdit(
				chatId,
				`⚙️ <b>Configure Admission Prices:</b>\n\nSelect which ticket rate you want to change:`,
				buttons,
				token,
				msgId,
				'HTML',
			);
		}

		if (data.startsWith('club_prompt_price_')) {
			const payload = data.replace('club_prompt_price_', '');
			const lastUnderscore = payload.lastIndexOf('_');
			const clubId = payload.substring(0, lastUnderscore);
			const tier = payload.substring(lastUnderscore + 1);

			user.awaitingInput = `club_set_price:${clubId}:${tier}`;
			user.awaitingInputTs = Date.now();
			await saveUser(env, chatId, user);

			await answerCallback(cb.id, token);
			await tg('deleteMessage', { chat_id: chatId, message_id: msgId }, token).catch(() => {});

			return sendMessageHTML(
				chatId,
				`⚙️ <b>Set ${tier.toUpperCase()} Price</b>\n\nEnter the new price (coins) for this admission ticket:`,
				token,
			);
		}
	}

	if (data.startsWith('club_edit_name_')) {
		const clubId = data.replace('club_edit_name_', '');
		user.awaitingInput = `club_set_name:${clubId}`;
		user.awaitingInputTs = Date.now();
		await saveUser(env, chatId, user);

		await answerCallback(cb.id, token);
		await tg('deleteMessage', { chat_id: chatId, message_id: msgId }, token).catch(() => {});

		return sendMessageHTML(chatId, `🏢 <b>Edit Company Name</b>\n\nEnter the new name for your company (max 30 chars):`, token);
	}

	if (data.startsWith('club_edit_intro_')) {
		const clubId = data.replace('club_edit_intro_', '');
		user.awaitingInput = `club_set_intro:${clubId}`;
		user.awaitingInputTs = Date.now();
		await saveUser(env, chatId, user);

		await answerCallback(cb.id, token);
		await tg('deleteMessage', { chat_id: chatId, message_id: msgId }, token).catch(() => {});

		return sendMessageHTML(
			chatId,
			`📝 <b>Edit Company Intro</b>\n\nEnter the introduction text for your room. You can use Markdown formatting like:\n\n` +
				`• <code>**bold**</code> for bold\n` +
				`• <code>*italic*</code> for italics\n` +
				`• <code>__underline__</code> for underlines\n` +
				`• <code>\`code\`</code> for code highlights`,
			token,
		);
	}

	if (data.startsWith('club_edit_rules_')) {
		const clubId = data.replace('club_edit_rules_', '');
		user.awaitingInput = `club_set_rules:${clubId}`;
		user.awaitingInputTs = Date.now();
		await saveUser(env, chatId, user);

		await answerCallback(cb.id, token);
		await tg('deleteMessage', { chat_id: chatId, message_id: msgId }, token).catch(() => {});

		return sendMessageHTML(chatId, `📜 <b>Edit Company Rules</b>\n\nEnter the custom rules for your room in Markdown format:`, token);
	}

	// 🌍 GEOGRAPHICAL NUDGE INTERCEPTION: Standardizes location and executes direct-joins
	if (data.startsWith('nudge_join_')) {
		const countryId = data.replace('nudge_join_', '');
		await answerCallback(cb.id, token);

		const configs = {
			india: { name: 'India', code: 'IN', flag: '🇮🇳', lobbyId: 'lobby_india_sfw', continent: 'Asia' },
			germany: { name: 'Germany', code: 'DE', flag: '🇩🇪', lobbyId: 'lobby_germany_sfw', continent: 'Europe' },
			italy: { name: 'Italy', code: 'IT', flag: '🇮🇹', lobbyId: 'lobby_italy_sfw', continent: 'Europe' },
		};

		const cfg = configs[countryId];
		if (!cfg) return;

		// 1. Update geographic coordinate schemas in user profile
		user.profile.location = {
			country: cfg.name,
			countryCode: cfg.code,
			continent: cfg.continent,
			region: null,
			rawInput: cfg.name,
		};
		user.profile.country = `${cfg.name} ${cfg.flag}`;
		await saveUser(env, chatId, user);

		// 2. Perform direct join in-place
		const { performDirectJoin } = await import('./chat/join.js');
		return performDirectJoin(cfg.lobbyId, { ...context, isConfirmed: true });
	}

	console.warn(`[CHAT-CALLBACK-UNHANDLED] ${data.match(/^[a-z]+(_[a-z]+)?/)?.[0] || '?'}`);
}
