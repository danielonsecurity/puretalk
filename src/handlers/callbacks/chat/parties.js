// src/handlers/callbacks/chat/parties.js
import { createPartyRoom } from '../../../core/groups.js';
import { getRoom, getRoomRoster, saveRoom, delDb, getUser, saveUser } from '../../../lib/db.js';
import { sendHubParties, sendMyPartiesMenu, sendPartyManageDetail } from '../../../ui/chat.js';
import { answerCallback, sendMessageHTML, sendMenuOrEdit } from '../../../lib/telegram.js';
import { t } from '../../../config/locales.js';
import { esc, chunkArray, sleep } from '../../../lib/utils.js';
import { performDirectJoin } from './join.js';
import { startLink } from '../../../lib/links.js';

export async function handlePartyCallbacks(context) {
	const { env, user, data, chatId, token, msgId, cb, ctx } = context;
	const lang = user.profile.botLang || 'en';

	if (data === 'view_my_parties') return sendMyPartiesMenu(chatId, user, env, token, msgId);

	if (data.startsWith('manage_party_')) {
		const partyId = data.replace('manage_party_', '');
		return sendPartyManageDetail(chatId, partyId, env, token, msgId);
	}

	if (data === 'host_party_menu') {
		const txt = t(lang, 'host_party_select_vibe');
		const buttons = [
			[{ text: t(lang, 'btn_host_party_sfw'), callback_data: 'host_party_sfw' }],
			[{ text: t(lang, 'btn_host_party_nsfw'), callback_data: 'host_party_nsfw' }],
			[{ text: t(lang, 'btn_back_main'), callback_data: 'start_group' }],
		];
		return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
	}

	if (data.startsWith('host_party_') && data !== 'host_party_menu') {
		const type = data.endsWith('_nsfw') ? 'nsfw' : 'sfw';
		if (type === 'nsfw' && !user.profile.nsfwEnabled) return answerCallback(cb.id, token, t(lang, 'err_party_nsfw_gate'), true);
		user.awaitingInput = `create_party_topic:${type}`;
		await saveUser(env, chatId, user);
		await answerCallback(cb.id, token);
		return sendMessageHTML(chatId, t(lang, 'prompt_party_topic'), token);
	}

	if (data.startsWith('host_vis_')) {
		const isPrivate = data === 'host_vis_private';

		// Store details directly on the SQL-serialized active record object
		if (!user.pendingParty) user.pendingParty = {};
		user.pendingParty.isPrivate = isPrivate;
		await saveUser(env, chatId, user);

		// Now, or a real day and time: that's an event on the schedule (core/events.js).
		const buttons = [
			[{ text: t(lang, 'party_time_now'), callback_data: 'host_time_0' }],
			[{ text: t(lang, 'btn_party_pick_time'), callback_data: 'ev_from_party' }],
			[{ text: t(lang, 'btn_cancel'), callback_data: 'start_group' }],
		];

		await answerCallback(cb.id, token);
		return sendMenuOrEdit(
			chatId,
			t(lang, 'host_step_schedule', { topic: user.pendingParty.topic || t(lang, 'label_untitled_party') }),
			buttons,
			token,
			msgId,
			'HTML',
		);
	}

	if (data.startsWith('host_time_')) {
		const timeIdx = parseInt(data.replace('host_time_', ''));
		const { PARTY_TIME_OPTIONS } = await import('../../../config/constants.js');
		const waitMins = PARTY_TIME_OPTIONS[timeIdx]?.mins || 0;

		const pending = user.pendingParty || {};
		const type = pending.type || 'sfw';
		const topic = pending.topic || t(lang, 'label_untitled_party');
		const isPrivate = pending.isPrivate || false;

		await answerCallback(cb.id, token, t(lang, 'msg_creating_party_toast'));

		const { partyId, meta } = await createPartyRoom(env, chatId, user.botId, topic, type, waitMins, pending.capacity);

		meta.isPrivate = isPrivate;
		await saveRoom(env, partyId, meta);
		// Their close friends hear about it (once per party, 2 a day at most; core/friends.js).
		const { notifyPartyHosted } = await import('../../../core/friends.js');
		ctx.waitUntil(notifyPartyHosted(env, user.id, partyId, meta, token).catch((e) => console.error('[FRIEND-PARTY]', e?.message || e)));

		const botUsername = env.BOT_USERNAME || 'PureTalkBot';
		const link = startLink(`${partyId}`);

		const currentGroupId = user.groupId;

		// Clean up the relational database column cleanly
		user.pendingParty = null;
		await saveUser(env, chatId, user);

		if (currentGroupId && waitMins === 0) {
			const txt = t(lang, 'confirm_publish_party', {
				default:
					'📣 <b>Publish Party Invite?</b>\n\nYou are currently in a group. Would you like to post the invitation link to your current group members before you leave, or proceed silently?',
			});
			const buttons = [
				[{ text: t(lang, 'btn_publish_and_leave', { default: '📣 Publish & Leave' }), callback_data: `party_pub_${partyId}` }],
				[{ text: t(lang, 'btn_go_silently', { default: '🤫 Go Silently' }), callback_data: `party_sil_${partyId}` }],
			];
			return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
		}

		if (waitMins > 0) {
			const confirmTxt = t(lang, 'msg_party_scheduled_success', { topic, link });
			await sendMessageHTML(chatId, confirmTxt, token);
			return sendHubParties(chatId, user, token, msgId);
		} else {
			await answerCallback(cb.id, token, t(lang, 'msg_joining_party_toast'));
			return performDirectJoin(partyId, context, meta);
		}
	}

	if (data.startsWith('party_cancel_confirm_')) {
		const partyId = data.replace('party_cancel_confirm_', '');
		const txt = t(lang, 'prompt_cancel_party_confirm');
		const buttons = [
			[{ text: t(lang, 'btn_dissolve_party'), callback_data: `party_do_cancel_${partyId}` }],
			[{ text: t(lang, 'btn_keep_party'), callback_data: `manage_party_${partyId}` }],
		];
		return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
	}

	if (data.startsWith('party_do_cancel_')) {
		const partyId = data.replace('party_do_cancel_', '');

		const roster = await getRoomRoster(env, partyId);
		const meta = await getRoom(env, partyId);

		if (!meta) {
			return answerCallback(cb.id, token, t(lang, 'err_party_not_found'), true);
		}

		if (meta.hostId !== chatId.toString()) {
			return answerCallback(cb.id, token, t(lang, 'err_party_host_only'), true);
		}

		await answerCallback(cb.id, token, t(lang, 'msg_party_dissolved_toast'));

		// Reset active members in the party room
		for (const entry of roster) {
			const mId = entry.split('|')[0];
			const mUser = await getUser(env, mId);
			if (mUser && mUser.groupId === partyId) {
				mUser.state = 'idle';
				mUser.groupId = null;
				await saveUser(env, mId, mUser);
				const mIdLang = mUser.profile?.botLang || 'en';
				await sendMessageHTML(mId, t(mIdLang, 'msg_party_ended_host'), token).catch(() => {});
			}
		}

		// 🎯 RELATIONAL CLEANUP: Delete the room record entirely from SQLite D1
		await env.DB.batch([
			env.DB.prepare('DELETE FROM rooms WHERE id = ?').bind(partyId),
			env.DB.prepare('DELETE FROM room_members WHERE room_id = ?').bind(partyId),
			env.DB.prepare('DELETE FROM party_bans WHERE room_id = ?').bind(partyId),
			env.DB.prepare('DELETE FROM party_mutes WHERE room_id = ?').bind(partyId),
			env.DB.prepare('DELETE FROM cooldowns WHERE key = ?').bind(`room_rules:${partyId}`),
		]).catch((e) => console.error('[PARTY-CANCEL-SQL-FAIL]', e));

		return sendHubParties(chatId, user, token, msgId);
	}

	if (data.startsWith('party_pub_') || data.startsWith('party_sil_')) {
		const partyId = data.substring(10);
		const meta = await getRoom(env, partyId);
		if (!meta) return answerCallback(cb.id, token, t(lang, 'err_party_not_found'), true);

		if (data.startsWith('party_pub_')) {
			const currentGroupId = user.groupId;
			if (currentGroupId) {
				const botUsername = env.BOT_USERNAME || 'PureTalkBot';
				const link = startLink(`${partyId}`);
				const topic = meta.topic || t(lang, 'label_untitled_party');

				const { getRoster } = await import('../../../core/groups.js');
				const { displayName } = await import('../../../core/user.js');

				const roster = await getRoster(env, currentGroupId);
				const myName = displayName(user, lang);

				ctx.waitUntil(
					(async () => {
						const chunks = chunkArray(roster, 15);
						for (const chunk of chunks) {
							const promises = chunk.map(async (item) => {
								const mId = item.split('|')[0];
								if (mId === chatId.toString()) return;

								const mUser = await getUser(env, mId);
								const mLang = mUser?.profile?.botLang || 'en';

								const announceText = t(mLang, 'msg_group_party_started_announcement', {
									name: esc(myName),
									topic: esc(topic),
									link: link,
								});

								const buttons = [[{ text: t(mLang, 'btn_join_party'), url: link }]];
								return sendMessageHTML(mId, announceText, token, { reply_markup: { inline_keyboard: buttons } }).catch(() => {});
							});
							await Promise.allSettled(promises);
							await sleep(100);
						}
					})(),
				);
			}
		}

		await answerCallback(cb.id, token, t(lang, 'msg_joining_party_toast'));
		return performDirectJoin(partyId, context, meta);
	}

	if (data.startsWith('party_mute_') || data.startsWith('party_unmute_')) {
		const isMute = data.startsWith('party_mute_');
		const targetBotId = data.replace(isMute ? 'party_mute_' : 'party_unmute_', '');
		const { resolveTID, muteInParty, unmuteInParty } = await import('../../../lib/db.js');
		const targetId = await resolveTID(env, targetBotId);

		if (!targetId) return answerCallback(cb.id, token, t(lang, 'err_user_not_found'), true);

		if (isMute) {
			await muteInParty(env, user.groupId, targetId);
			await answerCallback(cb.id, token, '🔇 Member Muted');
			await sendMessageHTML(
				targetId,
				t(lang, 'msg_party_you_are_muted', { default: '🔇 <b>You have been muted in this party by the host.</b>' }),
				token,
			).catch(() => {});
		} else {
			await unmuteInParty(env, user.groupId, targetId);
			await answerCallback(cb.id, token, '🔊 Member Unmuted');
			await sendMessageHTML(
				targetId,
				t(lang, 'msg_party_you_are_unmuted', { default: '🔊 <b>You have been unmuted in this party by the host.</b>' }),
				token,
			).catch(() => {});
		}

		const { sendGroupMemberCard } = await import('../../../ui/chat.js');
		return sendGroupMemberCard(chatId, targetId, env, token);
	}

	if (data.startsWith('party_kick_') || data.startsWith('party_ban_')) {
		const isBan = data.startsWith('party_ban_');
		const targetBotId = data.replace(isBan ? 'party_ban_' : 'party_kick_', '');
		const { resolveTID, banFromParty } = await import('../../../lib/db.js');
		const targetId = await resolveTID(env, targetBotId);

		if (!targetId) return answerCallback(cb.id, token, t(lang, 'err_user_not_found'), true);

		let targetUser = await getUser(env, targetId);
		if (targetUser && targetUser.groupId === user.groupId) {
			const { leaveGroup } = await import('../../../core/groups.js');
			await leaveGroup(env, targetId, targetUser, token);

			targetUser.state = 'idle';
			targetUser.groupId = null;
			await saveUser(env, targetId, targetUser);

			const noticeKey = isBan ? 'msg_party_banned_notice' : 'msg_party_kicked_notice';
			const noticeDefault = isBan
				? '🛑 <b>You have been permanently banned from this party by the host.</b>'
				: '🛑 <b>You have been kicked out of this party by the host.</b>';
			await sendMessageHTML(targetId, t(targetUser.profile?.botLang || 'en', noticeKey, { default: noticeDefault }), token).catch(() => {});
		}

		if (isBan) {
			await banFromParty(env, user.groupId, targetId);
			await answerCallback(cb.id, token, '⛔ Member Banned Permanently', true);
		} else {
			await answerCallback(cb.id, token, '🥾 Member Kicked', true);
		}

		const { sendGroupRoster } = await import('../../../ui/chat.js');
		return sendGroupRoster(chatId, user, env, token, msgId);
	}
}
