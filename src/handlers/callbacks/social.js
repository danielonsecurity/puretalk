// src/handlers/callbacks/social.js

import { REPORT_REASONS } from '../../config/constants.js';
import { getUser, saveUser, addInboxMessage, deleteInboxMessage, getInboxMessages, getModUserIds, resolveIdentity } from '../../lib/db.js'; // Relational SQL imports
import { displayName, migrateUser } from '../../core/user.js';
import { sendMessageHTML, sendMenuHTML, answerCallback } from '../../lib/telegram.js';
import { sendFriendsMenu, sendFriendCard, sendBlockList, sendReferralMenu, sendAchievements, sendHelp } from '../../ui/social.js';
import { showMainMenu } from '../../ui/chat.js';
import { t } from '../../config/locales.js';
import { esc } from '../../lib/utils.js';
import { startLink } from '../../lib/links.js';

export async function handleSocialCallbacks({ env, user, data, chatId, token, msgId, cb }) {
	const lang = user.profile.botLang || 'en';
	const adminId = env.ADMIN_ID ? env.ADMIN_ID.toString() : '0';

	// 1. Main Friends Menu
	if (data === 'view_friends' || data.startsWith('view_friends_page_')) {
		const page = data.includes('page_') ? parseInt(data.split('_')[3]) : 1;
		return sendFriendsMenu(chatId, user, env, token, msgId, page);
	}

	// 2. Manage specific friend
	if (data.startsWith('social_manage_friend_')) {
		const fid = data.slice(21);
		return sendFriendCard(chatId, fid, env, token, msgId);
	}

	// 3. View friend's full bio/profile
	if (data.startsWith('social_view_profile_')) {
		const fid = data.slice(20);
		const { sendGroupMemberCard } = await import('../../ui/chat.js');
		return sendGroupMemberCard(chatId, fid, env, token);
	}

	// 4. Block List Management
	if (data === 'social_view_blocks') {
		return sendBlockList(chatId, user, env, token, msgId);
	}

	// 5. Secret DM (Group -> Inbox)
	if (data.startsWith('secretdm_')) {
		const tid = data.slice(9);
		const targetUuid = await resolveIdentity(env, tid);
		if (user.id === targetUuid) {
			return answerCallback(cb.id, token, '❌ You cannot send a secret DM to yourself!', true);
		}

		// 🎯 BLOCK GATE
		const { hasBlockConflict } = await import('../../lib/db.js');
		if (await hasBlockConflict(env, chatId, tid)) {
			return answerCallback(cb.id, token, '❌ Privacy settings block this action.', true);
		}

		let target = await getUser(env, tid); // Relational lookup
		if (!target) return answerCallback(cb.id, token, t(lang, 'err_user_not_found'), true);

		const cost = user.wallet?.isPremium ? 10 : 25;
		if (user.wallet.coins < cost) return answerCallback(cb.id, token, t(lang, 'err_low_coins', { amount: cost }), true);

		user.awaitingInput = `secretdm_text:${tid}`;
		user.awaitingInputTs = Date.now();
		await saveUser(env, chatId, user);

		return sendMessageHTML(chatId, t(lang, 'prompt_secret_dm_ext', { cost }), token);
	}

	// 6. Friend Removal (Mutual)
	if (data.startsWith('friend_rm_')) {
		const tid = data.slice(10);
		// Both sides, whichever id form an older row holds (core/friends.js).
		const { removeFriend } = await import('../../core/friends.js');
		await removeFriend(env, user, tid);
		await answerCallback(cb.id, token, t(lang, 'msg_friend_removed_toast'));
		return sendFriendsMenu(chatId, user, env, token, msgId);
	}

	// 6b. One-tap chat with a friend (core/friends.js): live if they're online, else an inbox invite
	if (data.startsWith('friend_chat_')) {
		const { requestChat } = await import('../../core/friends.js');
		const res = await requestChat(env, user, data.slice('friend_chat_'.length), token);
		if (!res.ok) return answerCallback(cb.id, token, res.message.replace(/<[^>]+>/g, ''), true);
		await answerCallback(cb.id, token, res.live ? t(lang, 'msg_friend_chat_sent_toast') : '', false);
		if (!res.live) return sendMessageHTML(chatId, res.message, token);
		return;
	}

	// 7. Direct Invitation Ping
	if (data.startsWith('ping_friend_')) {
		const tid = data.replace('ping_friend_', '');
		const targetUuid = await resolveIdentity(env, tid);
		if (user.id === targetUuid) {
			return answerCallback(cb.id, token, '❌ You cannot invite yourself!', true);
		}
		if (String(targetUuid).startsWith('fedfed')) {
			// A friend on another server: their server asks them.
			const { requestChat } = await import('../../core/friends.js');
			const res = await requestChat(env, user, targetUuid, token);
			await answerCallback(cb.id, token);
			return res.message ? sendMessageHTML(chatId, res.message, token) : undefined;
		}
		// 🎯 BLOCK GATE
		const { hasBlockConflict } = await import('../../lib/db.js');
		if (await hasBlockConflict(env, chatId, tid)) {
			return answerCallback(cb.id, token, '❌ Privacy settings block this action.', true);
		}

		// --- Relational Change: Check if an active, unexpired direct invite is already in SQL ---
		const twelveHoursAgo = Date.now() - 12 * 60 * 60 * 1000;
		const activeInviteRow = await env.DB.prepare(
			"SELECT 1 FROM inbox_messages WHERE user_id = ? AND from_id = ? AND type = 'chat_invite' AND bounty_id IS NULL AND created_at > ? LIMIT 1",
		)
			.bind(tid.toString(), chatId.toString(), twelveHoursAgo)
			.first();

		if (activeInviteRow) {
			return answerCallback(cb.id, token, t(lang, 'err_ping_cooldown'), true);
		}

		let target = await getUser(env, tid); // Relational lookup
		if (!target) return answerCallback(cb.id, token, t(lang, 'err_user_not_found'), true);

		const targetLang = target.profile?.botLang || 'en';
		const myName = displayName(user, targetLang);

		// Delete existing direct pings specifically to prevent duplication
		await deleteInboxMessage(env, tid, chatId, 'chat_invite', null);

		// Save direct invitation cleanly into inbox_messages table
		await addInboxMessage(
			env,
			tid,
			chatId,
			t(targetLang, 'inbox_prefix_invite') + ' ' + t(targetLang, 'msg_direct_invite_received', { name: myName }),
			'chat_invite',
		);

		const inviteTxt = t(targetLang, 'msg_direct_invite_received_alert', { name: myName });
		const inviteButtons = [
			[{ text: t(targetLang, 'btn_accept'), callback_data: `accept_inbox_${user.botId}` }],
			[{ text: t(targetLang, 'btn_ignore'), callback_data: 'noop' }],
		];

		await sendMenuHTML(tid, inviteTxt, inviteButtons, token).catch(() => {});
		await answerCallback(cb.id, token, t(lang, 'msg_invite_sent_toast'));

		const targetNickname =
			target.profile?.nickname !== 'identity_anon' && target.profile?.nickname !== 'Anon'
				? target.profile.nickname
				: target.tempName || 'your friend';

		// Inside a room: say plainly that you're still there and will only switch if they accept.
		// We deliberately do NOT re-show their /who card here: it looked identical to a private
		// chat and left people unsure whether they'd left the room.
		if (user.groupId) {
			const { roomName } = await import('../../core/shoutouts.js');
			const room = (await roomName(env, user.groupId, lang)) || t(lang, 'label_room_group');
			const notice = t(lang, 'msg_invite_sent_feedback_room', {
				name: esc(targetNickname),
				room: esc(room),
				default: `✅ <b>Invited ${esc(targetNickname)}</b> to a private chat. You're still in <b>${esc(room)}</b> — you'll move to a 1-on-1 with them only if they accept.`,
			});
			return sendMessageHTML(chatId, notice, token).catch(() => {});
		}

		const textNotice = t(lang, 'msg_invite_sent_feedback_lounge', {
			name: esc(targetNickname),
			default: `✅ <b>Invitation Sent:</b> An invitation has been successfully delivered to <b>${esc(targetNickname)}</b>.`,
		});
		await sendMessageHTML(chatId, textNotice, token).catch(() => {});
		return sendFriendCard(chatId, tid, env, token, msgId);
	}

	// 8. Group Summon Outbound (Context-Aware Multi-Room inviter)
	if (data.startsWith('group_summon_one_')) {
		const targetTID = data.replace('group_summon_one_', '');

		// CAPACITY GATE
		const { getRoster } = await import('../../core/groups.js');
		const { getLobbyIds } = await import('../../config/lobbies.js');

		const roster = await getRoster(env, user.groupId);
		const { getRoom } = await import('../../lib/db.js');
		const meta = await getRoom(env, user.groupId);

		const isLobby = getLobbyIds().includes(user.groupId);
		const limit = meta.limitOverride || (isLobby ? 100 : meta.isParty ? 10 : 5);

		if (roster.length >= limit) {
			return answerCallback(cb.id, token, t(lang, 'err_room_full_cannot_invite'), true);
		}

		const botUsername = env.BOT_USERNAME || 'PureTalkBot';
		const joinLink = startLink(`${user.groupId}`);

		let target = await getUser(env, targetTID); // Relational lookup
		if (target) {
			const targetLang = target.profile?.botLang || 'en';
			const myName = displayName(user, targetLang);
			const topicDisplay = meta.topic?.startsWith('ib_')
				? t(targetLang, meta.topic)
				: meta.topic || t(targetLang, 'label_chatting_lowercase');

			const { LOBBY_SFW_ID, LOBBY_NSFW_ID, LOBBY_LADIES_ID } = await import('../../config/constants.js');
			let roomName = '';
			if (user.groupId === LOBBY_SFW_ID) roomName = t(targetLang, 'label_sfw_lounge');
			else if (user.groupId === LOBBY_NSFW_ID) roomName = t(targetLang, 'label_nsfw_den');
			else if (user.groupId === LOBBY_LADIES_ID) roomName = t(targetLang, 'label_ladies_lounge');
			else roomName = t(targetLang, 'label_private_party');

			const summonTxt = t(targetLang, 'msg_group_summon_received', { name: myName, room: roomName, topic: topicDisplay });

			// 🛡️ SECURITY SAFEGUARD: Clear previous invitations specifically for this room to prevent unique constraint failures
			await deleteInboxMessage(env, targetTID, chatId, 'chat_invite', user.groupId);

			// Save summons cleanly
			await addInboxMessage(env, targetTID, chatId, summonTxt, 'chat_invite', user.groupId);

			const summonButtons = [[{ text: t(targetLang, 'btn_join_room'), url: joinLink }]];

			await sendMenuHTML(targetTID, summonTxt, summonButtons, token).catch(() => {});
			await answerCallback(cb.id, token, t(lang, 'msg_invite_sent_toast'));

			// 🎯 EXPLICIT TEXT FEEDBACK: Inform the host of the successful delivery in private chat
			const targetNickname =
				target.profile?.nickname !== 'identity_anon' && target.profile?.nickname !== 'Anon'
					? target.profile.nickname
					: target.tempName || 'your friend';

			const textNotice = t(lang, 'msg_invite_sent_feedback_lounge', {
				name: esc(targetNickname),
				default: `✅ <b>Invitation Sent:</b> An invitation has been successfully delivered to <b>${esc(targetNickname)}</b>.`,
			});
			await sendMessageHTML(chatId, textNotice, token).catch(() => {});
		}

		const { sendGroupInviteMenu } = await import('../../ui/social.js');
		return sendGroupInviteMenu(chatId, user, env, token, msgId);
	}

	if (data.startsWith('friend_add_')) {
		const tid = data.split('_')[2];
		const targetUuid = await resolveIdentity(env, tid);
		const senderUuid = user.id;

		if (senderUuid === targetUuid) {
			return answerCallback(cb.id, token, '❌ You cannot add yourself!', true);
		}

		let target = await getUser(env, targetUuid);
		if (!target) return answerCallback(cb.id, token, t(lang, 'err_user_not_found'), true);

		// 🎯 GUEST COOLDOWN LOCK: Prevent guest accounts from establishing friendships [3]
		if (user.account_status === 'guest' || target.account_status === 'guest') {
			return answerCallback(
				cb.id,
				token,
				'❌ Guest accounts cannot establish permanent friendships. Please register to add friends!',
				true,
			);
		}

		// Someone on another server: that server asks them.
		const { maybeStandIn } = await import('../../platform/federation/match.js');
		if (maybeStandIn(target.id)) {
			const { requestFriend } = await import('../../platform/federation/friends.js');
			const res = await requestFriend(env, user, target.id);
			await answerCallback(cb.id, token);
			if (res.friends) return sendMessageHTML(chatId, `🎉 You are now friends with <b>${esc(res.name)}</b>!`, token);
			return sendMessageHTML(chatId, res.ok ? t(lang, 'msg_friend_req_sent') : res.message, token);
		}

		const targetLang = target.profile?.botLang || 'en';
		const myName = displayName(user, targetLang).replace(/&/g, '&amp;').replace(/</g, '&lt;');

		await sendMenuHTML(
			targetUuid,
			t(targetLang, 'msg_friend_req_received', { name: myName }),
			[
				[
					{ text: t(targetLang, 'btn_accept'), callback_data: `friend_accept_${chatId}` },
					{ text: t(targetLang, 'btn_decline'), callback_data: `friend_decline_${chatId}` },
				],
			],
			token,
		).catch(() => {});

		return sendMessageHTML(chatId, t(lang, 'msg_friend_req_sent'), token);
	}

	// 10. ACCEPT FRIEND REQUEST
	if (data.startsWith('friend_accept_')) {
		const tid = data.slice(14);
		await answerCallback(cb.id, token);

		let requester = await getUser(env, tid);
		if (!requester) return;

		// 🎯 GUEST COOLDOWN LOCK: Prevent guest accounts from accepting friendships [3]
		if (user.account_status === 'guest' || requester.account_status === 'guest') {
			return sendMessageHTML(chatId, '❌ Guest accounts cannot accept friendship requests.', token);
		}

		const { maybeStandIn } = await import('../../platform/federation/match.js');
		if (maybeStandIn(requester.id)) {
			const { acceptFriend } = await import('../../platform/federation/friends.js');
			const res = await acceptFriend(env, user, requester.id);
			return sendMessageHTML(chatId, res.ok ? `🎉 You are now friends with <b>${esc(res.name)}</b>!` : res.message, token);
		}

		// Account ids on both sides (Telegram ids here used to end up in friend lists).
		const { addFriendship } = await import('../../core/friends.js');
		await addFriendship(env, user, requester);

		const invLang = requester.profile?.botLang || 'en';
		const notifyMsg = `🎉 <b>Friend request accepted!</b> You are now friends with <b>${esc(displayName(user, invLang))}</b>!`;
		await sendMessageHTML(tid, notifyMsg, token).catch(() => {});

		return sendMessageHTML(chatId, `🎉 You are now friends with <b>${esc(displayName(requester, lang))}</b>!`, token);
	}

	// 11. BLOCK USER
	if (data.startsWith('block_')) {
		const tid = data.slice(6);
		await answerCallback(cb.id, token);

		if (!user.blocked) user.blocked = [];
		if (!user.blocked.includes(tid)) user.blocked.push(tid);

		user.friends = (user.friends || []).filter((f) => f !== tid);
		const { removeFriend } = await import('../../core/friends.js');
		await removeFriend(env, user, tid).catch(() => {});

		let target = await getUser(env, tid); // Relational lookup
		if (target) {

			if (user.state === 'in_1v1' && user.partnerId === tid) {
				const targetLang = target.profile?.botLang || 'en';
				await sendMessageHTML(tid, t(targetLang, 'chat_partner_left', { action: t(targetLang, 'chat_left') }), token);
				target.state = 'idle';
				target.partnerId = null;
			}
			await saveUser(env, tid, target);
		}

		if (user.state === 'in_1v1' && user.partnerId === tid) {
			user.state = 'idle';
			user.partnerId = null;
		}

		await saveUser(env, chatId, user);

		await sendMessageHTML(chatId, t(lang, 'msg_blocked_stalker'), token);
		return showMainMenu(chatId, token, user);
	}

	// 12. UNBLOCK USER
	if (data.startsWith('unblock_')) {
		const tid = data.slice(8);
		user.blocked = (user.blocked || []).filter((b) => b !== tid);
		await saveUser(env, chatId, user);

		await answerCallback(cb.id, token, '🔊 User Unblocked');

		// 🎯 CONTEXT-AWARE RELOAD: Instantly updates card when unblocking directly from their profile
		if (user.groupId) {
			const { sendGroupMemberCard } = await import('../../ui/chat.js');
			return sendGroupMemberCard(chatId, tid, env, token, msgId);
		}
		return sendBlockList(chatId, user, env, token, msgId);
	}

	// 13. REPORT TARGET
	if (data.startsWith('report_target_')) {
		const tid = data.split('_')[2];
		const { sendReportMenu } = await import('../../ui/shop.js');

		await answerCallback(cb.id, token, t(lang, 'msg_reporting_member_toast'), false);
		return sendReportMenu(chatId, user, tid, token);
	}

	// 14. REPORT REASON PROCESSOR
	// src/handlers/callbacks/social.js (Locate and replace the report_reason_ block)

	// 14. REPORT REASON PROCESSOR
	if (data.startsWith('report_reason_')) {
		const parts = data.split('_');
		const targetId = parts[2];
		const reasonIdx = parseInt(parts[3], 10);

		const { REPORT_REASONS, AUTO_BAN_REPORTS } = await import('../../config/constants.js');
		const reasonKey = REPORT_REASONS[reasonIdx] || 'other';

		let target = await getUser(env, targetId);
		if (!target) return answerCallback(cb.id, token, t(lang, 'err_user_not_found'));

		target = migrateUser(target, targetId, env.ADMIN_ID?.toString());

		if (!target.stats.reportedBy) target.stats.reportedBy = [];

		const alreadyReported = target.stats.reportedBy.some((r) => (typeof r === 'object' ? r.id === chatId : r === chatId));

		if (alreadyReported) {
			await answerCallback(cb.id, token, t(lang, 'err_already_reported_toast'), true);
			return showMainMenu(chatId, token, user);
		}

		// Record the report relationally in D1 [4]
		const resReport = await env.DB.prepare(
			`INSERT OR IGNORE INTO user_reports (target_id, reporter_id, reason, created_at)
			 VALUES (?, ?, ?, ?)`,
		)
			.bind(targetId.toString(), chatId.toString(), reasonKey, Date.now())
			.run();

		const isNewReport = resReport && resReport.meta && resReport.meta.changes > 0;

		// Someone on another server: their server's staff and rules handle it too.
		if (isNewReport) {
			const { standInOf, forwardReport } = await import('../../platform/federation/match.js');
			const remote = await standInOf(env, target.id || targetId); // the button may carry a public alias
			if (remote) await forwardReport(env, user.id, remote, reasonKey).catch(() => {});
		}

		if (isNewReport) {
			await env.DB.prepare('UPDATE users SET reports_count = reports_count + 1 WHERE id = ?').bind(targetId.toString()).run();
			target.stats.reports = (target.stats.reports || 0) + 1;
		}

		const mods = await getModUserIds(env);
		const staffToNotify = new Set(mods);
		if (adminId && adminId !== '0') staffToNotify.add(adminId);

		// Resolve names cleanly to prevent displaying anonymous tags
		const isTargetAnon = !target.profile?.nickname || target.profile.nickname === 'identity_anon' || target.profile.nickname === 'Anon';
		const targetName = isTargetAnon ? target.tempName : target.profile.nickname;

		const isReporterAnon = !user.profile?.nickname || user.profile.nickname === 'identity_anon' || user.profile.nickname === 'Anon';
		const reporterName = isReporterAnon ? user.tempName : user.profile.nickname;

		if (target.stats.reportedBy.length >= AUTO_BAN_REPORTS) {
			const finalReason = reasonKey.toUpperCase();

			const { executeBan } = await import('../../core/user.js');
			await executeBan(env, targetId, `AUTO_BAN_${finalReason}`, 'SYSTEM_AUTO_BAN', token);

			const targetLang = target.profile?.botLang || 'en';
			await sendMessageHTML(targetId, t(targetLang, 'msg_autoban_target'), token).catch(() => {});

			if (staffToNotify.size > 0) {
				const banMsg = t('en', 'admin_alert_autoban', {
					name: esc(targetName),
					targetId,
					reports: target.stats.reports,
					reason: reasonKey.toUpperCase(),
				});

				for (const staffId of staffToNotify) {
					await sendMessageHTML(staffId, banMsg, token).catch(() => {});
				}
			}
		} else {
			await saveUser(env, targetId, target);

			if (staffToNotify.size > 0) {
				// 🎯 FIXED: Formatted output uses system UUIDs and displays the resolved nicknames [3]
				const reportMsg =
					`🚩 <b>New Report Filed</b>\n` +
					`• Target: <code>${target.id}</code> (<b>${esc(targetName)}</b>)\n` +
					`• Reporter: <code>${user.id}</code> (<b>${esc(reporterName)}</b>)\n` +
					`• Reason: <b>${reasonKey.toUpperCase()}</b>\n\n` +
					`Action: <code>/mod user ${target.id}</code>`;

				for (const staffId of staffToNotify) {
					await sendMessageHTML(staffId, reportMsg, token).catch(() => {});
				}
			}
		}

		await answerCallback(cb.id, token, t(lang, 'msg_report_submitted'), true);
		return showMainMenu(chatId, token, user);
	}

	// 15. PARTY INVITATIONS MENU
	if (data === 'party_invite_friends') {
		const { sendPartyInviteMenu } = await import('../../ui/social.js');
		return sendPartyInviteMenu(chatId, user, env, token, msgId);
	}

	// 16. EXECUTE PARTY INVITATIONS
	if (data === 'party_invite_all' || data.startsWith('party_invite_one_')) {
		if (user.state !== 'in_group' || !user.groupId) {
			return answerCallback(cb.id, token, t(lang, 'err_not_in_group'), true);
		}

		const { getRoom } = await import('../../lib/db.js');
		const meta = await getRoom(env, user.groupId);
		const isNsfwParty = meta.type === 'nsfw';
		const botUsername = env.BOT_USERNAME || 'PureTalkBot';
		const inviteLink = startLink(`${user.groupId}`);

		let targets = [];
		if (data === 'party_invite_all') {
			targets = (user.friends || []).filter((id) => !String(id).startsWith('fedfed')); // not people on other servers
		} else {
			targets = [data.split('_')[3]];
		}

		let count = 0;
		for (const fid of targets) {
			const friend = await getUser(env, fid); // Relational lookup
			if (!friend) continue;
			if (isNsfwParty && !friend.profile?.nsfwEnabled) continue;

			const fLang = friend.profile?.botLang || 'en';
			const msgKey = isNsfwParty ? 'msg_party_invite_nsfw' : 'msg_party_invite_received';
			const finalMyName = displayName(user, fLang);

			await sendMenuHTML(
				fid,
				t(fLang, msgKey, { name: finalMyName, topic: meta.topic || t(fLang, 'label_untitled_party') }),
				[[{ text: t(fLang, 'btn_join_party'), url: inviteLink }]],
				token,
			).catch(() => {});
			count++;
		}

		await answerCallback(cb.id, token, t(lang, 'msg_invites_sent', { count }));
		const { sendGroupRoster } = await import('../../ui/chat.js');
		return sendGroupRoster(chatId, user, env, token, msgId);
	}

	// 17. VIEW SYSTEM UTILITIES
	if (data === 'view_achievements') return sendAchievements(chatId, user, token, msgId);
	if (data === 'view_referral') return sendReferralMenu(chatId, user, env, token, msgId);
	if (data === 'view_help') return sendHelp(chatId, user, token, msgId);

	// 18. ADMIN CONTACT
	if (data === 'contact_admin') {
		user.awaitingInput = 'contact_admin_text';
		user.awaitingInputTs = Date.now();
		await saveUser(env, chatId, user);
		return sendMessageHTML(chatId, t(lang, 'contact_admin_prompt'), token);
	}

	// 19. GROUP INVITATIONS MENU
	if (data === 'group_invite_friends' || data.startsWith('group_invite_friends_page_')) {
		const page = data.includes('page_') ? parseInt(data.split('_')[4], 10) : 1;
		const { sendGroupInviteMenu } = await import('../../ui/social.js');
		return sendGroupInviteMenu(chatId, user, env, token, msgId, page);
	}
	// 20. WAVES / POKES ( anti-flood rating cooldown verification )
	if (data.startsWith('poke_')) {
		const targetTID = data.replace('poke_', '');

		// --- Relational Change: Check wave/poke cooldown directly from SQL ---
		const twentyFourHoursAgo = Date.now() - 24 * 60 * 60 * 1000;
		const hasPokedRow = await env.DB.prepare(
			'SELECT 1 FROM poke_cooldowns WHERE sender_id = ? AND target_id = ? AND created_at > ? LIMIT 1',
		)
			.bind(chatId.toString(), targetTID.toString(), twentyFourHoursAgo)
			.first();

		if (hasPokedRow) {
			return answerCallback(cb.id, token, t(lang, 'err_wave_cooldown_toast'), true);
		}

		let target = await getUser(env, targetTID); // Relational lookup
		if (!target) return answerCallback(cb.id, token, t(lang, 'err_user_not_found'), true);

		target = migrateUser(target, targetTID, env.ADMIN_ID?.toString());

		const getRawBaseName = (u, l) => {
			const isAnon = u.profile?.nickname === 'identity_anon' || u.profile?.nickname === 'Anon';
			return isAnon ? u.tempName || t(l, 'identity_anon') : u.profile.nickname;
		};

		const tLang = target.profile?.botLang || 'en';

		const myName = getRawBaseName(user, tLang);
		const targetName = getRawBaseName(target, lang);

		await sendMessageHTML(targetTID, t(tLang, 'msg_waved_at_you_notif', { name: esc(myName) }), token, {
			reply_markup: { inline_keyboard: [[{ text: t(tLang, 'btn_wave_back'), callback_data: `poke_${user.botId}` }]] },
		}).catch(() => {});

		await env.DB.prepare('INSERT OR REPLACE INTO poke_cooldowns (sender_id, target_id, created_at) VALUES (?, ?, ?)')
			.bind(chatId.toString(), targetTID.toString(), Date.now())
			.run();

		await answerCallback(cb.id, token, t(lang, 'msg_wave_sent_toast'));
		return sendMessageHTML(chatId, t(lang, 'msg_waved_at_user_feedback', { name: esc(targetName) }), token);
	}
}
