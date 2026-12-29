// src/ui/parties.js
import { MAX_PARTY_SIZE } from '../config/constants.js';
import { getActiveGroupIds, getUser, getRoom, getRoomRoster, resolveIdentity } from '../lib/db.js';
import { t } from '../config/locales.js';
import { esc } from '../lib/utils.js';
import { sendMenuOrEdit } from '../lib/telegram.js';
import { startLink } from '../lib/links.js';

// ============================================================
// 🎯 AGNOSTIC DATA MODELS
// ============================================================

export async function getHubPartiesData(lang) {
	return { title: t(lang, 'hub_party_title') };
}

export async function getMyPartiesMenuData(env, userUuid, lang) {
	const activeGroups = await getActiveGroupIds(env);
	const myParties = [];

	for (const gId of activeGroups) {
		if (!gId?.startsWith('party_')) continue;
		const meta = (await getRoom(env, gId)) || {};

		// 🎯 FIXED: Correctly matches the system UUID instead of numeric Telegram IDs
		if (meta.hostId === userUuid) {
			myParties.push({ id: gId, meta });
		}
	}

	const { getPartyRsvpRoster } = await import('../lib/db.js');
	const compiledParties = [];

	for (const p of myParties) {
		const mins = Math.ceil((p.meta.startTime - Date.now()) / 60000);
		const statusLabel = p.meta.status === 'live' ? t(lang, 'status_live') : t(lang, 'status_scheduled_mins', { mins });
		const rsvps = await getPartyRsvpRoster(env, p.id);

		compiledParties.push({
			id: p.id,
			topic: p.meta.topic,
			statusLabel,
			rsvpCount: rsvps.length,
		});
	}

	return { parties: compiledParties };
}

export async function getPartyBoardData(env, user, lang) {
	const userUuid = user.id; // User's UUID
	const activeGroups = await getActiveGroupIds(env);
	const compiledParties = [];

	const { getPartyRsvpRoster } = await import('../lib/db.js');

	for (const gId of activeGroups) {
		if (!gId?.startsWith('party_')) continue;
		const meta = await getRoom(env, gId);
		if (!meta || meta.isPrivate || (meta.type === 'nsfw' && !user.profile.nsfwEnabled)) continue;

		const roster = await getRoomRoster(env, gId);
		const cap = meta.limitOverride || MAX_PARTY_SIZE;
		const isFull = roster.length >= cap;
		const statusLabel = isFull ? t(lang, 'label_full') : meta.status === 'scheduled' ? t(lang, 'label_scheduled') : t(lang, 'label_live');
		const typeIcon = meta.type === 'nsfw' ? t(lang, 'icon_nsfw') : t(lang, 'icon_sfw');
		const name = meta.topic?.startsWith('ib_') ? t(lang, meta.topic) : meta.topic || t(lang, 'label_untitled');

		const rsvps = await getPartyRsvpRoster(env, gId);
		const countVal = meta.status === 'scheduled' ? rsvps.length : roster.length;

		compiledParties.push({
			id: gId,
			name,
			typeIcon,
			statusLabel,
			count: countVal,
			max: cap,
			isFull,
			isHost: meta.hostId === userUuid,
			isBlacklisted: (meta.blacklisted || []).includes(userUuid),
		});
	}

	return { parties: compiledParties };
}

export async function getPartyManageDetailData(env, viewerUuid, partyId, lang) {
	const meta = await getRoom(env, partyId);
	if (!meta) return null;

	const uData = await getUser(env, viewerUuid);
	const typeLabel = meta.type === 'nsfw' ? t(lang, 'label_nsfw') : t(lang, 'label_sfw');

	const { getPartyRsvpRoster } = await import('../lib/db.js');
	const rsvps = await getPartyRsvpRoster(env, partyId);

	let timeLabel = '';
	if (meta.status === 'scheduled') {
		const diffMins = Math.ceil((meta.startTime - Date.now()) / 60000);
		if (diffMins > 0) {
			if (diffMins < 60) {
				timeLabel = `\n⏰ <b>Starts in:</b> <b>${diffMins} minutes</b>`;
			} else {
				const hours = Math.floor(diffMins / 60);
				const mins = diffMins % 60;
				timeLabel = `\n⏰ <b>Starts in:</b> <b>${hours}h ${mins}m</b>`;
			}
		} else {
			timeLabel = `\n⏰ <b>Status:</b> Starting now...`;
		}
	}

	const botUsername = env.BOT_USERNAME || 'PureTalkBot';
	const link = startLink(`${partyId}__ref_${uData?.botId || 'u_anon'}`);

	return {
		id: partyId,
		topic: meta.topic,
		vibeLabel: typeLabel,
		status: meta.status.toUpperCase(),
		link,
		timeLabel,
		rsvpCount: rsvps.length,
	};
}

// ============================================================
// 📢 TELEGRAM ADAPTER RENDERERS
// ============================================================

export async function renderHubPartiesForTelegram(chatId, token, partiesData, lang, msgId = null) {
	const buttons = [
		[
			{ text: t(lang, 'btn_party_board'), callback_data: 'view_party_board' },
			{ text: t(lang, 'btn_host_party_menu'), callback_data: 'host_party_menu' },
		],
		[{ text: t(lang, 'btn_my_events'), callback_data: 'view_my_parties' }],
		[{ text: t(lang, 'btn_back_hub'), callback_data: 'start_group' }],
	];
	return sendMenuOrEdit(chatId, partiesData.title, buttons, token, msgId, 'HTML');
}

export async function renderMyPartiesMenuForTelegram(chatId, token, myPartiesData, lang, msgId = null) {
	let txt = t(lang, 'my_parties_title') + '\n';
	const buttons = [];

	if (myPartiesData.parties.length === 0) {
		txt += t(lang, 'my_parties_empty');
	} else {
		myPartiesData.parties.forEach((p) => {
			txt += t(lang, 'my_parties_item', { topic: esc(p.topic), status: p.statusLabel, count: p.rsvpCount });
			buttons.push([{ text: t(lang, 'btn_manage_party_name', { name: p.topic }), callback_data: `manage_party_${p.id}` }]);
		});
	}

	buttons.push(
		[{ text: t(lang, 'btn_host_party_sfw'), callback_data: 'host_party_sfw' }],
		[{ text: t(lang, 'btn_back_main'), callback_data: 'back_main' }],
	);
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export async function renderPartyBoardForTelegram(chatId, token, boardData, lang, msgId = null) {
	let txt = t(lang, 'party_board_title') + '\n';
	const buttons = [];

	if (boardData.parties.length === 0) {
		txt += t(lang, 'party_board_empty');
	} else {
		boardData.parties.forEach((p) => {
			txt += t(lang, 'party_board_item', { icon: p.typeIcon, name: esc(p.name), status: p.statusLabel, count: p.count, max: p.max });

			if (p.isHost) {
				buttons.push([
					{
						text: `⚙️ Manage "${p.name.substring(0, 15)}"`,
						callback_data: `manage_party_${p.id}`,
					},
				]);
			} else if (!p.isFull && !p.isBlacklisted) {
				buttons.push([
					{
						text: t(lang, 'btn_join_party_name', { name: p.name.substring(0, 15) }),
						callback_data: `party_join_direct_${p.id}`, // an upcoming one: RSVP
					},
				]);
			}
		});
	}

	buttons.push(
		[
			{ text: t(lang, 'btn_host_party_sfw'), callback_data: 'host_party_sfw' },
			{ text: t(lang, 'btn_host_party_nsfw'), callback_data: 'host_party_nsfw' },
		],
		[{ text: t(lang, 'btn_back_main'), callback_data: 'back_main' }],
	);
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export async function renderPartyManageDetailForTelegram(chatId, token, detailData, lang, msgId = null) {
	const rsvpCountLabel = `\n\n👥 <b>Invitations Accepted (RSVPs):</b> <b>${detailData.rsvpCount}</b>`;
	const txt =
		t(lang, 'party_manage_detail', {
			topic: esc(detailData.topic),
			vibe: detailData.vibeLabel,
			status: detailData.status,
			link: detailData.link,
		}) +
		detailData.timeLabel +
		rsvpCountLabel;

	const buttons = [
		[{ text: t(lang, 'btn_summon_friends'), callback_data: `party_invite_friends` }],
		[{ text: t(lang, 'btn_cancel_party'), callback_data: `party_cancel_confirm_${detailData.id}` }],
		[{ text: t(lang, 'btn_back'), callback_data: 'view_my_parties' }],
	];

	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

// ============================================================
// 📢 PRESERVED ENTRY-APIS (TELEGRAM EXPORTS)
// ============================================================

export async function sendHubParties(chatId, user, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const data = await getHubPartiesData(lang);
	return await renderHubPartiesForTelegram(chatId, token, data, lang, msgId);
}

export async function sendMyPartiesMenu(chatId, user, env, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const userUuid = await resolveIdentity(env, chatId);

	const data = await getMyPartiesMenuData(env, userUuid, lang);
	return await renderMyPartiesMenuForTelegram(chatId, token, data, lang, msgId);
}

export async function sendPartyBoard(chatId, user, env, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const data = await getPartyBoardData(env, user, lang);
	return await renderPartyBoardForTelegram(chatId, token, data, lang, msgId);
}

export async function sendPartyManageDetail(chatId, partyId, env, token, msgId = null) {
	const userUuid = await resolveIdentity(env, chatId);
	const uData = await getUser(env, userUuid);
	const lang = uData?.profile?.botLang || 'en';

	const data = await getPartyManageDetailData(env, userUuid, partyId, lang);
	if (!data) return;

	return await renderPartyManageDetailForTelegram(chatId, token, data, lang, msgId);
}
