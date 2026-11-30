// src/handlers/callbacks/chat/rooms.js
import { joinGroup, leaveGroup, getRoster, getMeta } from '../../../core/groups.js';
import { getRoom, saveRoom, getRoomRoster, joinRoom, getUser, saveUser } from '../../../lib/db.js';
import {
	showMainMenu,
	sendHubSfw,
	sendHubNsfw,
	sendGroupRoster,
	sendGroupMemberCard,
	pickIcebreaker,
	announceJoin,
} from '../../../ui/chat.js';
import { dequeue } from '../../../core/matching.js';
import { answerCallback, sendMessageHTML } from '../../../lib/telegram.js';
import { PERMANENT_LOBBIES } from '../../../config/lobbies.js';
import { t } from '../../../config/locales.js';
import { performDirectJoin } from './join.js';

/**
 * Reusable matchmaker that places a user into SFW/NSFW random groups cleanly
 */
export async function joinRandomGroupMatchmaker(env, chatId, user, type, token, ctx) {
	const lang = user.profile.botLang || 'en';

	// 🛠️ TEMPORARY EXPERIMENT: Disable Group Matchmaking
	const GROUPS_TEMPORARILY_OFFLINE = true; // Set to false to end the experiment
	if (GROUPS_TEMPORARILY_OFFLINE) {
		const offlineMsg =
			'⚠️ <b>Group matchmaking is temporarily offline!</b>\n\nWe are running a temporary experiment for the next couple of days, so everyone can connect in 1-on-1 private chats instead! ⚡\n\nGo back to the Main Menu and tap <b>Start 1v1</b> to find a partner!';
		return sendMessageHTML(chatId, offlineMsg, token);
	}

	if (type === 'nsfw' && !user.profile.nsfwEnabled) {
		return sendMessageHTML(chatId, `❌ <b>${t(lang, 'err_party_nsfw_gate')}</b>`, token);
	}

	const { findOrCreateGroup, leaveGroup } = await import('../../../core/groups.js');
	const { dequeue } = await import('../../../core/matching.js');
	const { joinRoom, saveRoom } = await import('../../../lib/db.js');

	const { groupId, meta } = await findOrCreateGroup(env, chatId, user, type);

	// Tear down previous 1v1 partners safely
	if (user.partnerId) {
		const pData = await getUser(env, user.partnerId);
		if (pData && pData.partnerId === chatId.toString()) {
			const pLang = pData.profile?.botLang || 'en';
			await sendMessageHTML(user.partnerId, t(pLang, 'msg_partner_left_queue'), token).catch(() => {});
			pData.state = 'idle';
			pData.partnerId = null;
			await saveUser(env, user.partnerId, pData);
		}
	}

	// Tear down previous group associations cleanly
	if (user.groupId && user.groupId !== groupId) {
		await leaveGroup(env, chatId, user, token);
	}
	await dequeue(env, chatId);

	const roster = await joinRoom(env, groupId, chatId, user.profile.botLang || 'en');
	user.state = 'searching_group';
	user.groupId = groupId;
	user.partnerId = null;
	await saveUser(env, chatId, user);

	// 🎯 Threshold changed to 2: Activate the room as live as soon as a pair forms!
	if (roster.length === 2 && meta.status !== 'live') {
		meta.status = 'live';
		meta.lastActivityTs = Date.now();
		const { getSmartIcebreakerKey } = await import('../../../core/icebreakers.js');
		meta.topic = getSmartIcebreakerKey([], type === 'nsfw');
		await saveRoom(env, groupId, meta);

		for (const item of roster) {
			const [mId, mLang] = item.split('|');
			const mUser = await getUser(env, mId);
			if (mUser && mUser.groupId === groupId) {
				mUser.state = 'in_group';
				await saveUser(env, mId, mUser);
				if (mId !== chatId.toString()) {
					const mIdLang = mUser.profile?.botLang || 'en';
					await sendMessageHTML(mId, t(mIdLang, 'msg_group_match_found_alert'), token).catch(() => {});
					await announceJoin(mId, mUser, roster, meta, token);
				}
			}
		}
		return announceJoin(chatId, user, roster, meta, token);
	}

	// Joining an already live group (Users 3, 4, and 5)
	if (meta.status === 'live') {
		user.state = 'in_group';
		await saveUser(env, chatId, user);

		const { announceJoinToGroup } = await import('../../../core/groups.js');
		if (ctx?.waitUntil) {
			ctx.waitUntil(announceJoinToGroup(env, groupId, user, roster, meta, token, chatId));
		} else {
			await announceJoinToGroup(env, groupId, user, roster, meta, token, chatId);
		}

		return announceJoin(chatId, user, roster, meta, token);
	}

	return showMainMenu(chatId, token, user);
}

export async function handleLobbyCallbacks(context) {
	const { env, user, data, chatId, token, msgId, cb } = context;
	const lang = user.profile.botLang || 'en';

	const GROUPS_TEMPORARILY_OFFLINE = false; // Set to false to end the experiment
	if (GROUPS_TEMPORARILY_OFFLINE) {
		const alertText = "⚠️ Lobbies are temporarily unavailable during our 1-on-1 chat experiment! Please try 'Start 1v1' instead! ⚡";
		return answerCallback(cb.id, token, alertText, true);
	}

	const lobbyId = data.replace('join_lobby_', '');
	// A bot joining its room keeps the others it's in (a Telegram group may have added it).
	const { getBot } = await import('../../../platform/bots/index.js');
	const bot = await getBot(env, user.id);
	if (bot && bot.kind !== 'tg_group') {
		const { botJoin } = await import('../../../platform/bots/rooms.js');
		const r = await botJoin(env, user.id, lobbyId, { home: true });
		return answerCallback(cb.id, token, r.ok ? '' : String(r.message || r.error).replace(/<[^>]+>/g, ''), !r.ok);
	}
	const tgGroups = await import('../../../platform/telegram-groups/index.js');
	if (tgGroups.isGroupRoom(lobbyId)) {
		const { performDirectJoin } = await import('./join.js');
		return performDirectJoin(lobbyId, context);
	}
	const lobbyDef = PERMANENT_LOBBIES.find((l) => l.id === lobbyId);

	if (!lobbyDef) return answerCallback(cb.id, token, t(lang, 'err_room_not_configured'), true);

	if (lobbyDef.canAccess && !lobbyDef.canAccess(user)) {
		return answerCallback(cb.id, token, t(lang, 'err_no_room_access'), true);
	}

	if (lobbyDef.type === 'nsfw' && !user.profile.nsfwEnabled) {
		return answerCallback(cb.id, token, t(lang, 'err_party_nsfw_gate'), true);
	}

	return performDirectJoin(lobbyId, context);
}

export async function handleRoomCallbacks(context) {
	const { env, user, data, chatId, token, msgId, cb, ctx } = context;
	const lang = user.profile.botLang || 'en';

	const GROUPS_TEMPORARILY_OFFLINE = false; // Set to false to end the experiment
	if (GROUPS_TEMPORARILY_OFFLINE) {
		const isJoiningAction = data.startsWith('join_quick_group_') || data.startsWith('search_group_') || data.startsWith('join_lobby_');

		if (isJoiningAction) {
			const alertText =
				"⚠️ Group matchmaking is temporarily unavailable during our 1-on-1 chat experiment! Please try 'Start 1v1' instead! ⚡";
			return answerCallback(cb.id, token, alertText, true);
		}
	}

	// The Hub's "All rooms" (the old Lounges / Dens lists open it too).
	if (data === 'hub_view_all' || data === 'hub_view_sfw' || data === 'hub_view_nsfw') {
		const { sendAllRooms } = await import('../../../ui/hub.js');
		return sendAllRooms(chatId, user, token, msgId);
	}
	if (data === 'hub_view_communities') {
		// Telegram groups that opened their room to PureTalk (platform/telegram-groups).
		const { openGroupsFor } = await import('../../../platform/telegram-groups/index.js');
		const list = await openGroupsFor(env, user);
		const { sendMenuOrEdit } = await import('../../../lib/telegram.js');
		const { esc } = await import('../../../lib/utils.js');
		const lines = list.map((g) => t(lang, 'hub_community_line', { title: esc(g.title || ''), active: g.activeToday, here: g.inRoom }));
		const buttons = list.slice(0, 10).map((g) => [{ text: `👥 ${String(g.title || '').slice(0, 40)}`, callback_data: `join_lobby_${g.roomId}` }]);
		buttons.push([{ text: t(lang, 'btn_back_hub'), callback_data: 'start_group' }]);
		return sendMenuOrEdit(chatId, `${t(lang, 'hub_communities_title')}\n\n${lines.join('\n') || t(lang, 'hub_communities_empty')}`, buttons, token, msgId, 'HTML');
	}
	if (data === 'hub_view_nsfw') return sendHubNsfw(chatId, user, token, msgId, cb);

	if (data === 'group_who') return sendGroupRoster(chatId, user, env, token, msgId, 1);
	if (data.startsWith('group_who_page_')) return sendGroupRoster(chatId, user, env, token, msgId, parseInt(data.split('_')[3]));
	if (data.startsWith('group_member_')) return sendGroupMemberCard(chatId, data.slice(13), env, token);

	if (data === 'join_quick_group_sfw' || data === 'join_quick_group_nsfw') {
		const type = data.endsWith('_nsfw') ? 'nsfw' : 'sfw';

		if (type === 'nsfw' && !user.profile.nsfwEnabled) {
			return answerCallback(cb.id, token, t(lang, 'err_party_nsfw_gate'), true);
		}

		await answerCallback(cb.id, token, t(lang, 'msg_matching_group_toast'));

		const { findOrCreateGroup } = await import('../../../core/groups.js');
		const { groupId, meta } = await findOrCreateGroup(env, chatId, user, type);

		return performDirectJoin(groupId, context, meta);
	}

	if (data === 'search_group_sfw' || data === 'search_group_nsfw') {
		const type = data.endsWith('_nsfw') ? 'nsfw' : 'sfw';
		await answerCallback(cb.id, token, t(lang, 'msg_entering_group_queue_toast'));
		return joinRandomGroupMatchmaker(env, chatId, user, type, token, ctx);
	}
}
