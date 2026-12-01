// src/ui/hub.js
import { t } from '../config/locales.js';
import { chunkArray, esc } from '../lib/utils.js';
import { sendMenuOrEdit, sendMessageHTML } from '../lib/telegram.js';
import { getRoom } from '../lib/db.js';
import { startLink } from '../lib/links.js';

// ============================================================
// 🎯 AGNOSTIC DATA MODELS
// ============================================================

export async function getHubMenuData(env, user, lang) {
	const now = Date.now();
	const thirtyMinutes = 30 * 60 * 1000;

	const { PERMANENT_LOBBIES } = await import('../config/lobbies.js');
	const { getFilteredRoomCount } = await import('../lib/db.js');

	const visibleLobbies = PERMANENT_LOBBIES.filter((l) => {
		if (l.type === 'nsfw' && !user.profile.nsfwEnabled) return false;
		return !l.canAccess || l.canAccess(user);
	});

	const counts = await Promise.all(visibleLobbies.map((l) => getFilteredRoomCount(env, l.id)));
	const metas = await Promise.all(visibleLobbies.map((l) => getRoom(env, l.id)));

	const lobbyData = visibleLobbies
		.map((l, i) => {
			if (l.id === user.groupId) return null;
			const shortName = t(lang, `${l.name_key}_short`);
			const displayName = shortName === `${l.name_key}_short` ? t(lang, l.name_key) : shortName;
			const lobbyKey = l.id.startsWith('lobby_') ? l.id : `lobby_${l.id}`;
			const emoji = t(lang, `icon_${lobbyKey}`) || '🛋️';
			const meta = metas[i];
			const lastActivityTs = meta ? meta.lastActivityTs || meta.createdAt || 0 : 0;
			const isVibrant = counts[i] > 1 && now - lastActivityTs < thirtyMinutes;

			return { lobby: l, count: counts[i], name: displayName, emoji, isVibrant };
		})
		.filter(Boolean);

	lobbyData.sort((a, b) => b.count - a.count);

	let partiesQuery = "SELECT id, topic, type FROM rooms WHERE id LIKE 'party_%' AND is_private = 0 AND status != 'ended'";
	if (!user.profile.nsfwEnabled) partiesQuery += " AND type = 'sfw'";
	const partiesRows = await env.DB.prepare(partiesQuery).all();

	const partyList = [];
	for (const row of partiesRows.results || []) {
		if (row.id === user.groupId) continue;
		const count = await getFilteredRoomCount(env, row.id);
		const pMeta = await getRoom(env, row.id);
		const lastActivityTs = pMeta ? pMeta.lastActivityTs || pMeta.createdAt || 0 : 0;
		const isVibrant = count > 1 && now - lastActivityTs < thirtyMinutes;

		partyList.push({ id: row.id, name: row.topic || 'Party', count, emoji: row.type === 'nsfw' ? '🔞' : '🎉', isVibrant });
	}
	partyList.sort((a, b) => b.count - a.count);

	let clubsQuery = "SELECT id, topic, type FROM rooms WHERE id LIKE 'club_%' AND status != 'ended'";
	if (!user.profile.nsfwEnabled) clubsQuery += " AND type = 'sfw'";
	const clubsRows = await env.DB.prepare(clubsQuery).all();

	const clubList = [];
	for (const row of clubsRows.results || []) {
		if (row.id === user.groupId) continue;
		const count = await getFilteredRoomCount(env, row.id);
		const pMeta = await getRoom(env, row.id);
		const lastActivityTs = pMeta ? pMeta.lastActivityTs || pMeta.createdAt || 0 : 0;
		const isVibrant = count > 1 && now - lastActivityTs < thirtyMinutes;

		const { getClub } = await import('../lib/db.js');
		const club = await getClub(env.DB, row.id);
		clubList.push({ id: row.id, name: club ? club.title : row.topic || 'Club', count, emoji: '🏢', isVibrant });
	}
	clubList.sort((a, b) => b.count - a.count);

	return {
		lobbyData,
		partyList,
		clubList,
	};
}

export async function getHubSfwData(env, user, lang) {
	const { PERMANENT_LOBBIES } = await import('../config/lobbies.js');
	const lobbies = PERMANENT_LOBBIES.filter((l) => l.type === 'sfw');
	const visibleSpecial = lobbies.filter((l) => l.id !== 'global_sfw_lounge' && (!l.canAccess || l.canAccess(user)));

	const { getFilteredRoomCount, getActiveGroupIds } = await import('../lib/db.js');
	const coreLobbyCount = await getFilteredRoomCount(env, 'global_sfw_lounge');
	const specialCounts = await Promise.all(visibleSpecial.map((l) => getFilteredRoomCount(env, l.id)));

	const botUsername = env.BOT_USERNAME || 'PureTalkBot';
	const link = startLink(`global_sfw_lounge__ref_${user.botId}`);

	const activeGroups = await getActiveGroupIds(env);
	let totalActiveSfwPlayers = 0;

	if (activeGroups.length > 0) {
		const metas = await Promise.all(activeGroups.map((gId) => getRoom(env, gId)));
		const counts = await Promise.all(activeGroups.map((gId) => getFilteredRoomCount(env, gId)));

		for (let i = 0; i < activeGroups.length; i++) {
			const meta = metas[i];
			if (meta && !meta.isLobby && !meta.isParty && meta.type === 'sfw') {
				totalActiveSfwPlayers += counts[i];
			}
		}
	}

	const specialLobbies = visibleSpecial.map((l, index) => ({
		id: l.id,
		name: t(lang, l.name_key),
		count: specialCounts[index],
	}));

	return {
		coreLobbyCount,
		specialLobbies,
		link,
		totalActiveSfwPlayers,
	};
}

export async function getHubNsfwData(env, user, lang) {
	const { PERMANENT_LOBBIES } = await import('../config/lobbies.js');
	const lobbies = PERMANENT_LOBBIES.filter((l) => l.type === 'nsfw');
	const visibleSpecial = lobbies.filter((l) => l.id !== 'global_nsfw_den' && (!l.canAccess || l.canAccess(user)));

	const { getFilteredRoomCount, getActiveGroupIds } = await import('../lib/db.js');
	const coreDenCount = await getFilteredRoomCount(env, 'global_nsfw_den');
	const specialCounts = await Promise.all(visibleSpecial.map((l) => getFilteredRoomCount(env, l.id)));

	const botUsername = env.BOT_USERNAME || 'PureTalkBot';
	const link = startLink(`global_nsfw_den__ref_${user.botId}`);

	const activeGroups = await getActiveGroupIds(env);
	let totalActiveNsfwPlayers = 0;

	if (activeGroups.length > 0) {
		const metas = await Promise.all(activeGroups.map((gId) => getRoom(env, gId)));
		const counts = await Promise.all(activeGroups.map((gId) => getFilteredRoomCount(env, gId)));

		for (let i = 0; i < activeGroups.length; i++) {
			const meta = metas[i];
			if (meta && !meta.isLobby && !meta.isParty && meta.type === 'nsfw') {
				totalActiveNsfwPlayers += counts[i];
			}
		}
	}

	const specialLobbies = visibleSpecial.map((l, index) => ({
		id: l.id,
		name: t(lang, l.name_key),
		count: specialCounts[index],
	}));

	return {
		coreDenCount,
		specialLobbies,
		link,
		totalActiveNsfwPlayers,
	};
}

// ============================================================
// 📢 TELEGRAM ADAPTER RENDERERS
// ============================================================

export async function renderHubMenuForTelegram(chatId, token, menuData, lang, user) {
	const env = globalThis.env;
	const { getKV, delKV, putKV } = await import('../lib/db.js');
	const { tg } = await import('../lib/telegram.js');

	// Load previous Message 2 ID to delete and clean up stale shortcuts
	const oldMsg2Id = await getKV(env, `hub_msg2:${chatId}`, null);
	if (oldMsg2Id) {
		await tg('deleteMessage', { chat_id: chatId, message_id: oldMsg2Id }, token).catch(() => {});
		await delKV(env, `hub_msg2:${chatId}`);
	}

	const navButtons = [
		[{ text: '🟢 Public Lounges', callback_data: 'hub_view_sfw' }],
		[{ text: '🔞 Private Dens', callback_data: 'hub_view_nsfw' }],
		[{ text: '🎪 Party Central', callback_data: 'hub_view_parties' }],
		[{ text: '🏢 Clubs & Businesses', callback_data: 'view_clubs_board' }],
		[{ text: t(lang, 'btn_shoutouts'), callback_data: 'shout_board_0' }],
		[{ text: t(lang, 'btn_hub_communities'), callback_data: 'hub_view_communities' }],
		[{ text: t(lang, 'btn_back_main'), callback_data: 'back_main' }],
	];

	const msg1Text =
		t(lang, 'hub_main_title') === 'hub_main_title'
			? '👥 <b>The Community Hub</b>\n\nSelect a category to find your vibe:'
			: t(lang, 'hub_main_title');
	await sendMenuOrEdit(chatId, msg1Text, navButtons, token, null, 'HTML');

	// --- MESSAGE 2: Active Shortcuts ---
	const activeLobbies = menuData.lobbyData.filter((x) => x.count > 0);
	const activeParties = menuData.partyList.filter((x) => x.count > 0);
	const activeClubs = menuData.clubList.filter((x) => x.count > 0);

	const hasActiveRooms = activeLobbies.length > 0 || activeParties.length > 0 || activeClubs.length > 0;

	if (hasActiveRooms) {
		const lobbyListStr = activeLobbies.map((x) => `${x.emoji} ${x.name} (${x.count})`).join(', ');
		const partyStr = activeParties.map((p) => `${p.emoji} ${p.name} (${p.count})`).join(', ');
		const clubStr = activeClubs.map((c) => `${c.emoji} ${c.name} (${c.count})`).join(', ');

		let activeTxt = `📊 <b>ACTIVE DIRECTORY ROOMS:</b>\n\n`;
		if (lobbyListStr) activeTxt += `🏘 <b>Active Lobbies:</b> ${lobbyListStr}\n`;
		if (partyStr) activeTxt += `🎉 <b>Active Parties:</b> ${partyStr}\n`;
		if (clubStr) activeTxt += `🏢 <b>Active Clubs:</b> ${clubStr}\n`;

		const activeRow = [];
		activeLobbies.slice(0, 2).forEach((x) => {
			activeRow.push({
				text: `${x.emoji} Join ${x.name} (${x.count})` + (x.isVibrant ? ' 🔥' : ''),
				callback_data: `join_lobby_${x.lobby.id}`,
			});
		});

		activeParties.slice(0, 2).forEach((x) => {
			activeRow.push({
				text: `${x.emoji} Join ${x.name.substring(0, 10)} (${x.count})` + (x.isVibrant ? ' 🔥' : ''),
				callback_data: `party_join_direct_${x.id}`,
			});
		});

		activeClubs.slice(0, 2).forEach((x) => {
			activeRow.push({
				text: `${x.emoji} Enter ${x.name.substring(0, 10)} (${x.count})` + (x.isVibrant ? ' 🔥' : ''),
				callback_data: `club_join_select_${x.id}`,
			});
		});

		const activeButtons = chunkArray(activeRow, 2);

		const resMsg2 = await sendMessageHTML(chatId, activeTxt, token, {
			reply_markup: { inline_keyboard: activeButtons },
			disable_notification: true,
		});

		if (resMsg2?.result?.message_id) {
			await putKV(env, `hub_msg2:${chatId}`, resMsg2.result.message_id.toString());
		}
	}
}

export async function renderHubSfwForTelegram(chatId, token, sfwData, lang, msgId = null) {
	let txt = t(lang, 'hub_sfw_title');
	txt += `\n\n🔗 <b>SFW Random Group Link (Tap to Copy):</b>\n<code>${sfwData.link}</code>`;

	const buttons = [
		[
			{
				text: t(lang, 'btn_hub_room_format', {
					icon: t(lang, 'icon_lobby_global_sfw_lounge'),
					name: t(lang, 'lobby_name_lounge'),
					count: sfwData.coreLobbyCount,
				}),
				callback_data: 'join_lobby_global_sfw_lounge',
			},
		],
	];

	if (sfwData.specialLobbies.length > 0) {
		const specialButtons = sfwData.specialLobbies.map((l) => ({
			text: t(lang, 'btn_hub_room_format', {
				icon: t(lang, `icon_${l.id}`),
				name: l.name,
				count: l.count,
			}),
			callback_data: `join_lobby_${l.id}`,
		}));
		buttons.push(...chunkArray(specialButtons, 2));
	}

	const sfwGroupText = t(lang, 'btn_search_group_sfw_format', {
		default: '🎲 Random SFW Group (3-5 users) (👥 {count})',
	}).replace('{count}', sfwData.totalActiveSfwPlayers);

	buttons.push([{ text: sfwGroupText, callback_data: 'search_group_sfw' }]);
	buttons.push([{ text: t(lang, 'btn_back_hub'), callback_data: 'start_group' }]);
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export async function renderHubNsfwForTelegram(chatId, token, nsfwData, lang, msgId = null) {
	let txt = t(lang, 'hub_nsfw_title');
	txt += `\n\n🔗 <b>NSFW Random Link (Tap to Copy):</b>\n<code>${nsfwData.link}</code>`;

	const buttons = [
		[
			{
				text: t(lang, 'btn_hub_room_format', {
					icon: t(lang, 'icon_lobby_global_nsfw_den'),
					name: t(lang, 'lobby_name_den'),
					count: nsfwData.coreDenCount,
				}),
				callback_data: 'join_lobby_global_nsfw_den',
			},
		],
	];

	if (nsfwData.specialLobbies.length > 0) {
		const specialButtons = nsfwData.specialLobbies.map((l) => ({
			text: t(lang, 'btn_hub_room_format', {
				icon: t(lang, `icon_${l.id}`),
				name: l.name,
				count: l.count,
			}),
			callback_data: `join_lobby_${l.id}`,
		}));
		buttons.push(...chunkArray(specialButtons, 2));
	}

	const nsfwGroupText = t(lang, 'btn_search_group_nsfw_format', {
		default: '🎲 Random NSFW Group (3-5 users) (👥 {count})',
	}).replace('{count}', nsfwData.totalActiveNsfwPlayers);

	buttons.push([{ text: nsfwGroupText, callback_data: 'search_group_nsfw' }]);
	buttons.push([{ text: t(lang, 'btn_back_hub'), callback_data: 'start_group' }]);
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

// ============================================================
// 📢 PRESERVED ENTRY-APIS (TELEGRAM EXPORTS)
// ============================================================

// ============================================================
// 🏠 THE HUB: busy rooms first, everything else one tap away
// ============================================================

/** Every room this user could walk into now, with how many people (not bots) are in it. */
export async function enterableRooms(env, user, lang) {
	const { PERMANENT_LOBBIES, lobbyCategory } = await import('../config/lobbies.js');
	const now = Date.now();
	const people = async (roomId) =>
		(
			await env.DB.prepare(
				`SELECT COUNT(*) n FROM room_members rm JOIN users u ON u.id = rm.user_id
				 WHERE rm.room_id = ? AND rm.user_id NOT IN (SELECT user_id FROM bots)
				   AND NOT (u.ghost_enabled = 1 AND (u.is_premium = 1 OR u.ghost_until > ?))`,
			)
				.bind(roomId, now)
				.first()
		)?.n || 0;
	const out = [];
	for (const l of PERMANENT_LOBBIES) {
		// Jails (and staff rooms) are for admins and mods only: the jails' canAccess
		// says so, the same gate the web's room list uses.
		if (l.staffOnly && !(user.isAdmin || user.isMod)) continue;
		if (l.type === 'nsfw' && !user.profile?.nsfwEnabled) continue;
		if (l.canAccess && !l.canAccess(user)) continue;
		const lobbyKey = l.id.startsWith('lobby_') ? l.id : `lobby_${l.id}`;
		const icon = t(lang, `icon_${lobbyKey}`);
		const shortName = t(lang, `${l.name_key}_short`);
		out.push({
			id: l.id,
			name: l.custom ? l.name_key : shortName !== `${l.name_key}_short` ? shortName : t(lang, l.name_key),
			emoji: icon && icon !== `icon_${lobbyKey}` ? icon : l.type === 'nsfw' ? '🔞' : '💬',
			category: lobbyCategory(l),
			count: await people(l.id),
			join: `join_lobby_${l.id}`,
		});
	}
	const parties = await env.DB.prepare("SELECT id, topic, type FROM rooms WHERE id LIKE 'party_%' AND is_private = 0 AND status = 'live'").all();
	for (const p of parties.results || []) {
		if (p.type === 'nsfw' && !user.profile?.nsfwEnabled) continue;
		out.push({ id: p.id, name: p.topic || t(lang, 'label_room_party'), emoji: p.type === 'nsfw' ? '🔞' : '🎉', category: 'party', count: await people(p.id), join: `party_join_direct_${p.id}` });
	}
	const { openGroupsFor } = await import('../platform/telegram-groups/index.js');
	for (const g of await openGroupsFor(env, user).catch(() => [])) {
		out.push({ id: g.roomId, name: g.title, emoji: '👥', category: 'community', count: g.inRoom + g.activeToday, join: `join_lobby_${g.roomId}` });
	}
	return out;
}

const short = (s, n = 22) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));

export async function sendHubMenu(chatId, user, token, msgId = null) {
	const env = globalThis.env;
	const lang = user.profile.botLang || 'en';
	// The old Hub sent a second "active rooms" message: tidy it away.
	const { getKV, delKV } = await import('../lib/db.js');
	const { tg } = await import('../lib/telegram.js');
	const oldMsg2Id = await getKV(env, `hub_msg2:${chatId}`, null).catch(() => null);
	if (oldMsg2Id) {
		await tg('deleteMessage', { chat_id: chatId, message_id: oldMsg2Id }, token).catch(() => {});
		await delKV(env, `hub_msg2:${chatId}`).catch(() => {});
	}

	const rooms = (await enterableRooms(env, user, lang)).filter((r) => r.id !== user.groupId);
	const total = rooms.filter((r) => r.category !== 'community').reduce((n, r) => n + r.count, 0);
	const isJail = (r) => /_jail$/.test(r.id);
	const busy = rooms.filter((r) => r.count > 0 && !isJail(r)).sort((a, b) => b.count - a.count).slice(0, 4);
	const lounge = rooms.find((r) => r.id === 'global_sfw_lounge');
	if (!busy.length && lounge) busy.push(lounge);

	const button = (r) => ({ text: `${r.emoji} ${short(r.name)}${r.count ? ` · ${r.count}` : ''}`, callback_data: r.join });
	const buttons = chunkArray(busy.map(button), 2);
	// Staff always get the jails one tap away, busy or not (only staff have them in the list).
	const jails = rooms.filter(isJail);
	if (jails.length) buttons.push(jails.map(button));
	buttons.push([
		{ text: t(lang, 'btn_hub_all_rooms'), callback_data: 'hub_view_all' },
		{ text: t(lang, 'btn_hub_parties'), callback_data: 'hub_view_parties' },
	]);
	buttons.push([
		{ text: t(lang, 'btn_hub_communities'), callback_data: 'hub_view_communities' },
		{ text: t(lang, 'btn_whats_on'), callback_data: 'ev_list' },
	]);
	buttons.push([
		{ text: t(lang, 'btn_hub_clubs'), callback_data: 'view_clubs_board' },
		{ text: t(lang, 'btn_back_main'), callback_data: 'back_main' },
	]);
	// Other servers in the PureTalk network (platform/federation).
	const fed = await import('../platform/federation/home.js');
	if (fed.canVisit() && (await (await import('../platform/federation/peers.js')).activePeers(env).catch(() => [])).length) {
		buttons.splice(buttons.length - 1, 0, [{ text: '🌐 Other PureTalk servers', callback_data: 'fed_menu' }]);
	}
	const txt = total ? t(lang, 'hub_rooms_title', { count: total }) : t(lang, 'hub_rooms_title_empty');
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

/** One list of every room you can enter, grouped, busiest first. */
export async function sendAllRooms(chatId, user, token, msgId = null) {
	const env = globalThis.env;
	const lang = user.profile.botLang || 'en';
	const rooms = await enterableRooms(env, user, lang);
	const order = ['general', 'topics', 'regions', 'nsfw'];
	let txt = t(lang, 'hub_all_title');
	const buttons = [];
	for (const cat of order) {
		const list = rooms.filter((r) => r.category === cat).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
		if (!list.length) continue;
		txt += `\n\n<b>${t(lang, `hub_cat_${cat}`)}</b>\n${list.map((r) => `${r.emoji} ${esc(r.name)}${r.count ? ` · <b>${r.count}</b>` : ''}`).join('\n')}`;
		for (const row of chunkArray(list.map((r) => ({ text: `${r.emoji} ${short(r.name, 18)}${r.count ? ` · ${r.count}` : ''}`, callback_data: r.join })), 2)) buttons.push(row);
	}
	const clubs = await env.DB.prepare("SELECT COUNT(*) n FROM rooms WHERE id LIKE 'club_%' AND status != 'ended'").first().catch(() => null);
	const last = [];
	if (clubs?.n) last.push({ text: t(lang, 'btn_hub_clubs'), callback_data: 'view_clubs_board' });
	last.push({ text: t(lang, 'btn_back_hub'), callback_data: 'start_group' });
	buttons.push(last);
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export async function sendHubSfw(chatId, user, token, msgId = null) {
	const env = globalThis.env;
	const lang = user.profile.botLang || 'en';
	const data = await getHubSfwData(env, user, lang);
	return await renderHubSfwForTelegram(chatId, token, data, lang, msgId);
}

export async function sendHubNsfw(chatId, user, token, msgId = null, cb = null) {
	const env = globalThis.env;
	const lang = user.profile.botLang || 'en';

	if (!user.profile.nsfwEnabled) {
		const { answerCallback } = await import('../lib/telegram.js');
		return answerCallback(cb?.id, token, t(lang, 'err_party_nsfw_gate'), true);
	}

	const data = await getHubNsfwData(env, user, lang);
	return await renderHubNsfwForTelegram(chatId, token, data, lang, msgId);
}
