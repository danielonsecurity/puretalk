// src/ui/main_menu.js
import { getLobbyIds } from '../config/lobbies.js';
import { sendMessageHTML } from '../lib/telegram.js';
import { displayName } from '../core/user.js';
import { esc } from '../lib/utils.js';
import { getUser, getRoom, getRoomRoster } from '../lib/db.js';
import { t } from '../config/locales.js';

/**
 * 🎯 AGNOSTIC MODEL: Compiles the physical keyboard layout purely as flat text labels [2]
 * This can be consumed by both Telegram keyboards and Web/HTML interfaces.
 */
export function getAgnosticReplyKeyboard(user, lang) {
	const getKbdText = (key, fallbackKey) => {
		const val = t(lang, key);
		return val === key ? t(lang, fallbackKey) : val;
	};

	if (user.groupId === 'sfw_jail' || user.groupId === 'nsfw_jail') {
		return [[{ text: '/rules' }, { text: '/who' }, { text: '/arcade' }]];
	}

	// 1-on-1 Chatting context keyboard
	if (user.state === 'in_1v1' || user.partnerId) {
		return [
			[{ text: getKbdText('btn_keyboard_next', 'btn_next') }, { text: getKbdText('btn_keyboard_stop', 'btn_stop') }],
			[{ text: getKbdText('btn_keyboard_main', 'btn_main_menu') }, { text: getKbdText('btn_hub', 'btn_hub') }],
			[{ text: getKbdText('btn_keyboard_where', 'btn_keyboard_where') }, { text: getKbdText('btn_keyboard_report', 'btn_report') }],
		];
	}

	// Active Group Room/Lobby context keyboard
	if (user.state === 'in_group' || user.groupId) {
		const isLobby = getLobbyIds().includes(user.groupId);
		const isClub = user.groupId?.startsWith('club_');

		let row3 = [{ text: getKbdText('btn_keyboard_leave', 'btn_leave_group') }, { text: getKbdText('btn_keyboard_report', 'btn_report') }];

		if (!isLobby && !isClub) {
			row3.unshift({ text: getKbdText('btn_keyboard_next_group', 'btn_next_group') });
		}

		return [
			[{ text: getKbdText('btn_start_1v1', 'btn_start_1v1') }, { text: getKbdText('btn_hub', 'btn_hub') }],
			[{ text: getKbdText('btn_keyboard_who', 'btn_who') }, { text: getKbdText('btn_keyboard_where', 'btn_keyboard_where') }],
			row3,
		];
	}

	// Idle context keyboard
	return [[{ text: getKbdText('btn_start_1v1', 'btn_start_1v1') }, { text: getKbdText('btn_hub', 'btn_hub') }]];
}

/**
 * 🎯 AGNOSTIC MODEL: Compiles all data and actions required to render the Main Menu [2]
 * This returns raw, platform-independent JSON metadata instead of Telegram-specific markups.
 */
export async function getMainMenuData(env, user, lang) {
	// 1. Fetch actual inbox message count relationally
	const inboxCountRow = await env.DB.prepare('SELECT COUNT(*) as count FROM inbox_messages WHERE user_id = ?').bind(user.id).first();

	const inboxCount = inboxCountRow ? inboxCountRow.count : 0;
	const { getLiveShoutouts } = await import('../lib/db.js');
	const shoutCount = (await getLiveShoutouts(env, user)).filter((s) => s.tid !== user.id).length;
	const friendsOnline = await (await import('../core/friends.js')).onlineFriendCount(env, user).catch(() => 0);
	const ev = await import('../core/events.js');
	const eventsToday = (await ev.listEvents(env, user, { days: 1 }).catch(() => [])).filter((e) => ev.dayIndex(e.startsAt, user.tzOffset ?? 0) <= 0).length;

	// 2. Resolve active state data
	let status = { type: 'idle', label: '' };
	const isIdle = !user.state || user.state === 'idle';
	const isInGroup = user.state === 'in_group' && user.groupId;

	if (user.state === 'searching') {
		status = { type: 'searching', label: t(lang, 'status_searching') };
	} else if (user.state === 'searching_group') {
		const roster = await getRoomRoster(env, user.groupId);
		status = { type: 'searching_group', label: t(lang, 'status_searching_group', { count: roster.length }), count: roster.length };
	} else if (user.partnerId && user.state === 'in_1v1') {
		const p = await getUser(env, user.partnerId);
		const partnerName = p ? displayName(p, lang) : t(lang, 'identity_anon');
		status = { type: 'in_1v1', label: t(lang, 'status_1v1', { name: partnerName }), partnerName };
	} else if (isIdle || isInGroup) {
		if (isInGroup) {
			const meta = await getRoom(env, user.groupId);
			const { getFilteredRoomCount } = await import('../lib/db.js');
			const filteredCount = await getFilteredRoomCount(env, user.groupId);

			const { PERMANENT_LOBBIES } = await import('../config/lobbies.js');
			const lobbyDef = PERMANENT_LOBBIES.find((l) => l.id === user.groupId);
			const isClub = user.groupId?.startsWith('club_');
			const isParty = user.groupId?.startsWith('party_');

			const roomName = lobbyDef
				? lobbyDef.custom
					? lobbyDef.name_key // an admin's own room: the name as they typed it
					: t(lang, lobbyDef.name_key) === lobbyDef.name_key
					? lobbyDef.id === 'nsfw_jail'
						? 'Horny Jail 🔞'
						: 'Jail 🔒'
					: t(lang, lobbyDef.name_key)
				: isClub
					? '🏢 Company Room'
					: isParty
						? t(lang, 'label_room_party')
						: t(lang, 'label_room_group');

			const topic = meta.topic?.startsWith('ib_') || meta.topic?.startsWith('lobby_name_') ? t(lang, meta.topic) : meta.topic || '';
			const max = meta.limitOverride || (lobbyDef ? 100 : meta.isParty ? 10 : 5);

			status = {
				type: 'in_group',
				groupId: user.groupId,
				roomName,
				topic,
				count: filteredCount,
				max,
				isLobby: !!lobbyDef,
				isClub,
				isParty,
			};
		} else {
			status = { type: 'idle', label: 'Idle (Not in a chat)' };
		}
	}

	const streakDisplay =
		user.streak.count > 0 ? t(lang, 'streak_hot', { count: user.streak.count }) : t(lang, 'streak_hot', { count: user.streak.count });
	const name = displayName(user, lang);
	const isPremium = !!user.wallet?.isPremium;

	return {
		user: {
			id: user.id,
			name,
			isPremium,
			coins: user.wallet?.coins || 0,
			streakCount: user.streak.count,
			streakDisplay,
		},
		status,
		inboxCount,
		// Declarative Action Routes (Agnostic view layer)
		actions: [
			{ id: 'view_profile', label: t(lang, 'btn_profile') },
			{ id: 'view_friends', label: friendsOnline ? t(lang, 'btn_friends_online', { count: friendsOnline }) : t(lang, 'btn_friends') },
			{ id: 'view_inbox', label: t(lang, 'btn_inbox', { count: inboxCount }), badge: inboxCount },
			{ id: 'shout_board_0', label: shoutCount ? t(lang, 'btn_shoutouts_count', { count: shoutCount }) : t(lang, 'btn_shoutouts'), badge: shoutCount },
			{ id: 'ev_list', label: eventsToday ? t(lang, 'btn_whats_on_n', { count: eventsToday }) : t(lang, 'btn_whats_on'), badge: eventsToday },
			{ id: 'view_shop', label: t(lang, 'btn_shop') },
			{ id: 'view_leaderboard', label: t(lang, 'btn_leaderboard') === 'btn_leaderboard' ? '🏆 Leaderboard' : t(lang, 'btn_leaderboard') },
			{ id: 'view_help', label: t(lang, 'btn_help') },
		],
		searchingActions:
			user.state === 'searching' || user.state === 'searching_group' ? [{ id: 'force_stop', label: t(lang, 'btn_cancel_search') }] : [],
	};
}

/**
 * 📢 TELEGRAM ADAPTER: Renders the agnostic Main Menu model into a Telegram Keyboard [2]
 */
export async function renderMainMenuForTelegram(chatId, token, user, lang, menuData, msgId = null) {
	const v = menuData.user.isPremium ? t(lang, 'icon_premium') : '';

	let statusLine = '';
	if (menuData.status.type === 'searching' || menuData.status.type === 'searching_group' || menuData.status.type === 'in_1v1') {
		statusLine = menuData.status.label;
	} else if (menuData.status.type === 'in_group') {
		const s = menuData.status;
		const topicStr = s.topic && s.topic !== s.roomName ? ` (<i>"${s.topic}"</i>)` : '';
		const typeLabel = s.groupId.includes('nsfw') ? t(lang, 'label_nsfw') : t(lang, 'label_sfw');
		statusLine = `🚪 <b>Current Room:</b> [${typeLabel}] <b>${esc(s.roomName)}</b>${topicStr} (👥 ${s.count}/${s.max})`;
	} else {
		statusLine = `💤 <b>Status:</b> Idle (Not in a chat)`;
	}

	const welcomeTxt = t(lang, 'main_welcome', {
		v,
		name: esc(menuData.user.name),
		coins: menuData.user.coins,
		streak: menuData.user.streakDisplay,
		statusLine: '',
	});

	// Translate agnostic actions into Telegram's 2-column inline layout
	const inlineButtons = [];
	const actions = menuData.actions;
	for (let i = 0; i < actions.length; i += 2) {
		const row = [];
		row.push({ text: actions[i].label, callback_data: actions[i].id });
		if (actions[i + 1]) {
			row.push({ text: actions[i + 1].label, callback_data: actions[i + 1].id });
		}
		inlineButtons.push(row);
	}

	const { canVisit } = await import('../platform/federation/home.js');
	const { activePeers } = await import('../platform/federation/peers.js');
	if (canVisit() && menuData.searchingActions.length === 0 && (await activePeers(globalThis.env).catch(() => [])).length) {
		inlineButtons.push([{ text: '🌐 Other PureTalk servers', callback_data: 'fed_menu' }]);
	}

	if (menuData.searchingActions.length > 0) {
		inlineButtons.unshift([{ text: menuData.searchingActions[0].label, callback_data: menuData.searchingActions[0].id }]);
	}

	const { sendMenuOrEdit } = await import('../lib/telegram.js');

	if (msgId) {
		return sendMenuOrEdit(chatId, welcomeTxt, inlineButtons, token, msgId, 'HTML');
	}

	// 1. Send Message 1 (Welcome Card)
	await sendMessageHTML(chatId, welcomeTxt, token, {
		reply_markup: { inline_keyboard: inlineButtons },
	});

	// 2. Send Message 2 (Status Card) stables physical layout
	return sendMessageHTML(chatId, statusLine, token, {
		reply_markup: getReplyKeyboard(user, lang),
		disable_notification: true,
	});
}

/**
 * 📢 TELEGRAM ADAPTER: Converts agnostic keyboard rows into Physical Reply Markup [3]
 */
export function getReplyKeyboard(user, lang) {
	const rows = getAgnosticReplyKeyboard(user, lang);
	return {
		keyboard: rows,
		resize_keyboard: true,
		is_persistent: false,
		one_time_keyboard: true,
	};
}

/**
 * 📢 TELEGRAM ENTRY ADAPTER: Preserves signature to ensure zero-downtime bot operations [3]
 */
export async function showMainMenu(chatId, token, user, msgId = null) {
	const env = globalThis.env;
	const lang = user.profile?.botLang || 'en';

	if (user.state === 'in_group' && user.partnerId) {
		user.partnerId = null;
		await (await import('../core/user.js')).saveUser(env, chatId, user);
	}
	if (user.state === 'in_1v1' && user.groupId) {
		user.groupId = null;
		await (await import('../core/user.js')).saveUser(env, chatId, user);
	}

	// Compile the agnostic model and render via the Telegram adapter [2]
	const menuData = await getMainMenuData(env, user, lang);
	return await renderMainMenuForTelegram(chatId, token, user, lang, menuData, msgId);
}
