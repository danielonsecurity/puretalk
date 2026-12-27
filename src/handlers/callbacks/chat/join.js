// src/handlers/callbacks/chat/join.js

import { saveRoom, getRoom, getRoomRoster, joinRoom, getUser, saveUser, deleteInboxMessage } from '../../../lib/db.js';
import { sendMessageHTML, sendMenuHTML, sendMenuOrEdit, answerCallback } from '../../../lib/telegram.js';
import { t } from '../../../config/locales.js';
import { esc } from '../../../lib/utils.js';
import { dequeue } from '../../../core/matching.js';

import { leaveGroup } from '../../../core/groups.js';
import { checkAchievements } from '../../../core/user.js';
import { pickIcebreaker, sendMatchedCard } from '../../../ui/chat.js';
import { maybeStandIn } from '../../../platform/federation/match.js';
import { startLink } from '../../../lib/links.js';

export async function performConnection(chatId, user, targetId, pData, env, token, cb, { via = 'alert' } = {}) {
	// A friend on another server: their server has to agree first (platform/federation/friends.js).
	if (maybeStandIn(targetId) && via !== 'remote') {
		const { requestChat } = await import('../../../core/friends.js');
		const res = await requestChat(env, user, targetId, token);
		return res.message ? sendMessageHTML(chatId, res.message, token) : undefined;
	}
	// Both step out of their rooms for this chat and go back when it ends; neither is looking any more.
	const greeters = await import('../../../core/greeters.js');
	greeters.rememberRoom(user);
	greeters.rememberRoom(pData);
	await greeters.stopLooking(env, user, 'matched', via, token);
	await greeters.stopLooking(env, pData, 'matched', via, token);
	// Two friends talking: that's what "close friends" (core/friends.js) are made of.
	await (await import('../../../core/friends.js')).noteFriendChat(env, user, pData).catch(() => {});

	await deleteInboxMessage(env, user.id, targetId);
	await deleteInboxMessage(env, targetId, user.id);

	if (user.partnerId) {
		let myEx = await getUser(env, user.partnerId);
		if (myEx && myEx.partnerId === user.id) {
			const myExLang = myEx.profile?.botLang || 'en';
			await sendMessageHTML(user.partnerId, t(myExLang, 'msg_partner_ended_switch'), token).catch(() => {});
			myEx.state = 'idle';
			myEx.partnerId = null;
			await saveUser(env, user.partnerId, myEx);
		}
	}
	if (user.groupId) {
		await leaveGroup(env, chatId || user.id, user, token);
		user.groupId = null;
	}
	await dequeue(env, chatId || user.id);

	if (pData.partnerId) {
		let theirEx = await getUser(env, targetId);
		if (theirEx && theirEx.partnerId === targetId.toString()) {
			const theirExLang = theirEx.profile?.botLang || 'en';
			await sendMessageHTML(pData.partnerId, t(theirExLang, 'msg_partner_ended_session'), token).catch(() => {});
			theirEx.state = 'idle';
			theirEx.partnerId = null;
			await saveUser(env, targetId, theirEx);
		}
	}
	if (pData.groupId) {
		await leaveGroup(env, targetId, pData, token);
		pData.groupId = null;
	}
	await dequeue(env, targetId);

	user.state = 'in_1v1';
	user.partnerId = targetId;
	user.groupId = null;
	user.lastMatchTs = Date.now();

	if (!user.stats) user.stats = {};
	user.stats.matches = (user.stats.matches || 0) + 1;

	pData.state = 'in_1v1';
	pData.partnerId = user.id;
	pData.groupId = null;
	pData.lastMatchTs = Date.now();

	if (!pData.stats) pData.stats = {};
	pData.stats.matches = (pData.stats.matches || 0) + 1;

	if (user.inbox) user.inbox = user.inbox.filter((msg) => msg.from !== targetId);
	if (pData.inbox) pData.inbox = pData.inbox.filter((msg) => msg.from !== user.id);

	// 🎯 FIXED: Always save the state using the resolved System UUID to prevent duplication loops [1]
	await Promise.all([saveUser(env, chatId || user.id, user), saveUser(env, targetId, pData)]);

	await checkAchievements(env, chatId || user.id, user, token);
	await checkAchievements(env, targetId, pData, token);

	// Matched cards: addressed by user id, delivered on Telegram or web.
	const ice = pickIcebreaker('1v1');
	if (chatId) {
		await sendMatchedCard(chatId, user, pData, token, ice);
	}
	await sendMatchedCard(targetId, pData, user, token, ice);
	// 🛠️ TEMPORARY EXPERIMENT: Cross-boundary SFW/NSFW Safety Warning
	const eitherSfw = !user.profile?.nsfwEnabled || !pData.profile?.nsfwEnabled;
	if (eitherSfw) {
		const sfwWarning =
			'⚠️ <b>SAFETY WARNING: STRICTLY SFW!</b> ⚠️\n\n' +
			'At least one participant in this chat has <b>SFW Mode</b> active. ' +
			'Please keep all messages, media, and topics completely safe-for-work!\n\n' +
			'🚨 <i>Sending adult, explicit, or highly suggestive content in SFW matches will result in an immediate and permanent ban.</i>';

		if (chatId) {
			await sendMessageHTML(chatId, sfwWarning, token).catch(() => {});
		}
		await sendMessageHTML(targetId, sfwWarning, token).catch(() => {});
	}
}

export async function performDirectJoin(partyId, context, existingMeta = null) {
	const { env, user, chatId, token, cb, msgId, ctx } = context;
	const lang = user.profile.botLang || 'en';

	let meta = existingMeta || (await getRoom(env, partyId));

	if (!meta) {
		const { PERMANENT_LOBBIES } = await import('../../../config/lobbies.js');
		const lobbyDef = PERMANENT_LOBBIES.find((l) => l.id === partyId);
		if (lobbyDef) {
			meta = { topic: lobbyDef.name_key, type: lobbyDef.type, isLobby: true, createdAt: Date.now(), lastActivityTs: Date.now() };
			await saveRoom(env, partyId, meta);
		} else {
			return answerCallback(cb.id, token, t(lang, 'err_party_not_found'), true);
		}
	}

	const tgGroups = await import('../../../platform/telegram-groups/index.js');
	if (tgGroups.isGroupRoom(partyId)) {
		const ok = await tgGroups.checkJoin(env, user, partyId, { viaLink: !!context.viaLink });
		if (!ok.ok) return answerCallback(cb.id, token, ok.message.replace(/<[^>]+>/g, ''), true);
	}

	if (user.state === 'in_1v1' && !context.isConfirmed) {
		const topic = meta.topic?.startsWith('ib_') || meta.topic?.startsWith('lobby_name_') ? t(lang, meta.topic) : meta.topic;
		const txt = t(lang, 'confirm_leave_1v1_for_group', { topic: esc(topic) });
		const buttons = [
			[{ text: t(lang, 'btn_confirm_join_group'), callback_data: `confirm_join_room_${partyId}` }],
			[{ text: t(lang, 'btn_cancel'), callback_data: 'back_chat' }],
		];
		if (cb.id !== '0') await answerCallback(cb.id, token);
		return sendMenuOrEdit(chatId, txt, buttons, token, context.msgId, 'HTML');
	}

	const { isPartyBanned } = await import('../../../lib/db.js');
	if (await isPartyBanned(env, partyId, chatId)) {
		return answerCallback(
			cb.id,
			token,
			t(lang, 'err_party_banned') === 'err_party_banned' ? '❌ You are permanently banned from this party!' : t(lang, 'err_party_banned'),
			true,
		);
	}

	if (meta.type === 'nsfw' && !user.profile.nsfwEnabled) {
		return answerCallback(cb.id, token, t(lang, 'err_party_nsfw_gate'), true);
	}

	if (meta.status === 'scheduled') {
		const { addPartyRsvp, getPartyRsvpRoster } = await import('../../../lib/db.js');
		await addPartyRsvp(env, partyId, chatId);
		const rsvps = await getPartyRsvpRoster(env, partyId);

		const mins = Math.max(0, Math.ceil((meta.startTime - Date.now()) / 60000));
		await answerCallback(cb.id, token, t(lang, 'msg_rsvp_confirmed_toast'));

		return sendMessageHTML(chatId, t(lang, 'msg_party_rsvp_confirmed', { topic: meta.topic, mins, count: rsvps.length }), token);
	}

	const roster = await getRoomRoster(env, partyId);

	const { getLobbyIds } = await import('../../../config/lobbies.js');
	const isLobby = getLobbyIds().includes(partyId);

	const limit = meta.limitOverride || (isLobby ? 100 : meta.isParty ? 10 : 5);
	if (roster.length >= limit) return answerCallback(cb.id, token, t(lang, 'err_party_full'), true);

	if (user.groupId && user.groupId !== partyId) {
		await leaveGroup(env, chatId, user, token);
	}
	await dequeue(env, chatId);

	// Picking a room yourself means you're done with the old one, and (unless you chose
	// "wait in the Lounge") with looking for a 1-on-1.
	user.returnRoom = null;
	if (user.lookingSince && !context.keepLooking) {
		const { stopLooking } = await import('../../../core/greeters.js');
		await stopLooking(env, user, 'cancelled', null, token);
	}

	user.state = 'in_group';
	user.groupId = partyId;
	user.partnerId = null;
	user.lastActiveInGroupTs = Date.now();
	user.ghostSalt = Math.floor(Math.random() * 1000000);

	const newRoster = await joinRoom(env, partyId, chatId, user.profile.botLang || 'en');
	await saveUser(env, chatId, user);

	if (cb.id && cb.id !== '0') await answerCallback(cb.id, token);

	const { announceJoinToGroup } = await import('../../../core/groups.js');
	ctx.waitUntil(announceJoinToGroup(env, partyId, user, newRoster, meta, token, chatId));
	if (tgGroups.isGroupRoom(partyId)) ctx.waitUntil(tgGroups.afterJoin(env, user, partyId));

	const uiChat = await import('../../../ui/chat.js');
	return uiChat.announceJoin(chatId, user, newRoster, meta, token);
}
