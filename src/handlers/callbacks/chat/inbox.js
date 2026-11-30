// src/handlers/callbacks/chat/inbox.js
import { saveUser, displayName } from '../../../core/user.js';
import { getUser, getInboxMessages, deleteInboxMessage, getMsgLink } from '../../../lib/db.js'; // Relational imports
import { sendInboxMenu } from '../../../ui/feed.js';
import { performConnection } from './join.js';
import { answerCallback, sendMessageHTML, sendMenuHTML, sendMenuOrEdit } from '../../../lib/telegram.js'; // Added sendMenuOrEdit
import { t } from '../../../config/locales.js';
import { esc } from '../../../lib/utils.js';

export async function handleInboxCallbacks(context) {
	const { env, user, data, chatId, token, msgId, cb } = context;
	const lang = user.profile.botLang || 'en';

	// Locate and replace this case block inside handleInboxCallbacks() in src/handlers/callbacks/chat/inbox.js:

	if (data.startsWith('accept_inbox_') || data.startsWith('force_accept_inbox_')) {
		const isForce = data.startsWith('force_accept_inbox_');
		const targetId = data.replace(isForce ? 'force_accept_inbox_' : 'accept_inbox_', '');

		// --- Relational Change: Read message list directly from SQL ---
		const inboxMessages = await getInboxMessages(env, chatId);
		const inboxMsg = inboxMessages.find((m) => m.from === targetId);
		const twelveHours = 12 * 60 * 60 * 1000;

		if (inboxMsg && Date.now() - inboxMsg.ts > twelveHours) {
			await deleteInboxMessage(env, chatId, targetId); // Relational Delete
			return answerCallback(cb.id, token, t(lang, 'err_invite_expired'), true);
		}

		// 🎯 CASE C: GROUP MENTION SCROLL-TO ACTIONS
		if (inboxMsg && inboxMsg.type === 'group_mention') {
			const globalId = inboxMsg.bountyId; // Pull global ID from our database field

			// Determine the target room where they were tagged
			const { results: targetRooms } = await env.DB.prepare('SELECT room_id FROM message_links WHERE global_id = ? LIMIT 1')
				.bind(globalId)
				.all();

			const targetRoomId = targetRooms && targetRooms[0] ? targetRooms[0].room_id : null;

			if (!targetRoomId) {
				await deleteInboxMessage(env, chatId, targetId);
				return answerCallback(cb.id, token, '❌ The room where you were mentioned has been dissolved.', true);
			}

			await answerCallback(cb.id, token);
			await deleteInboxMessage(env, chatId, targetId); // Consume the notification

			// If they were swept or left, join them back automatically
			if (user.groupId !== targetRoomId) {
				const { getMeta } = await import('../../../core/groups.js');
				const meta = await getMeta(env, targetRoomId);
				const { performDirectJoin } = await import('./join.js');
				return performDirectJoin(targetRoomId, { ...context, isConfirmed: true }, meta);
			}

			// Retrieve the local message ID assigned to this user's chat history for this specific mention
			const localMsgId = await getMsgLink(env, targetRoomId, globalId, chatId);
			if (localMsgId) {
				// 🎯 REPLY-QUOTE TRIGGER: Sends a message replying directly to that spot to trigger client-side scroll
				const scrollNotice = t(lang, 'msg_mention_scroll_header', {
					default: '👇 <b>Mention Scroll:</b> Tap this quoted header to scroll up to the message where you were tagged!',
				});
				await sendMessageHTML(chatId, scrollNotice, token, { reply_to_message_id: Number(localMsgId) });
			} else {
				// Fallback if message wasn't indexed/copied
				await sendMessageHTML(chatId, '🛰 <b>You are in the room!</b> Check the chat history above to see your mention.', token);
			}
			return;
		}

		if (user.state === 'in_1v1' && user.partnerId === targetId) {
			await deleteInboxMessage(env, chatId, targetId); // Relational Delete
			return answerCallback(cb.id, token, t(lang, 'msg_already_in_chat_toast'), true);
		}

		let pData = await getUser(env, targetId);
		if (!pData) return answerCallback(cb.id, token, t(lang, 'err_user_not_found'), true);

		if (user.state === 'in_1v1' && user.partnerId && user.partnerId !== targetId && !isForce) {
			const targetName = pData.profile?.nickname !== 'identity_anon' ? pData.profile?.nickname : pData.tempName || t(lang, 'identity_anon');
			const txt = t(lang, 'confirm_leave_1v1_for_chat', { name: esc(targetName) });
			const buttons = [
				[{ text: t(lang, 'btn_confirm_connect'), callback_data: `force_accept_inbox_${targetId}` }],
				[{ text: t(lang, 'btn_cancel'), callback_data: 'back_chat' }],
			];

			await answerCallback(cb.id, token);
			return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
		}

		const bountyMsg = inboxMessages.find((m) => m.from === targetId && m.type === 'bounty_claim');
		if (bountyMsg) {
			user.activeBountyId = bountyMsg.bountyId;
		}

		// 🎯 DIRECT CONNECTION COOLDOWN: If target is engaged in another active session, notify them
		if ((pData.state === 'in_1v1' || (pData.state === 'in_group' && pData.groupId)) && !isForce) {
			const myName = displayName(user, lang);
			const pLang = pData.profile?.botLang || 'en';
			await sendMenuHTML(
				targetId,
				t(pLang, 'msg_partner_waiting', { name: myName }),
				[[{ text: t(pLang, 'btn_switch_chat', { name: myName }), callback_data: `force_accept_inbox_${user.botId}` }]],
				token,
			).catch(() => {});
			await answerCallback(cb.id, token);
			return sendMessageHTML(chatId, t(lang, 'msg_waiting_sent', { name: displayName(pData, lang) }), token);
		}

		// 🎯 ELIMINATED: The redundant 'pData.state === idle' block that triggered the circular loop.
		// Any user who is idle, searching, or forced now falls cleanly to the bottom and is connected immediately.

		// Connect relationally and consume/delete inbox invite
		await deleteInboxMessage(env, chatId, targetId);
		return performConnection(chatId, user, targetId, pData, env, token, cb);
	}

	if (data.startsWith('delete_inbox_')) {
		const targetId = data.replace('delete_inbox_', '');

		// --- Relational Change: Perform delete directly in SQL ---
		await deleteInboxMessage(env, chatId, targetId);

		await answerCallback(cb.id, token, t(lang, 'msg_deleted_toast'));

		await env.DB.prepare('DELETE FROM cooldowns WHERE key = ?')
			.bind(`last_room_alert_to:${targetId}`)
			.run()
			.catch(() => {});

		return sendInboxMenu(chatId, user, env, token, msgId);
	}
}
