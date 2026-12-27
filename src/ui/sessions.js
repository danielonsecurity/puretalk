// src/ui/sessions.js
import { ICEBREAKERS_1V1_COUNT } from '../config/constants.js';
import { displayName, getKarmaTier } from '../core/user.js';
import { getAccountAge, esc } from '../lib/utils.js';
import { getUser, getRoom, getKV } from '../lib/db.js';
import { t } from '../config/locales.js';
import { sendMenu, sendMenuOrEdit, sendMessageHTML } from '../lib/telegram.js';
import { startLink } from '../lib/links.js';

export async function sendMatchedCard(chatId, me, partner, token, icebreakerKey) {
	const lang = me.profile.botLang || 'en';
	const partnerId = partner.id || me.partnerId;
	const partnerBotId = partner.botId || 'N/A';
	const partnerLangName = partner.profile.botLang || 'en';

	const { calculateTrustScore, getKarmaTier } = await import('../core/user.js');
	const trustScore = calculateTrustScore(partner);
	const tier = getKarmaTier(partner);

	const iSpeakPartnerLang = (me.profile.languages || []).includes(partnerLangName);
	const isManualDisabled = (me.noTransUsers || []).includes(partnerId);

	let transValue = t(
		lang,
		lang === partnerLangName || iSpeakPartnerLang ? 'trans_not_needed' : isManualDisabled ? 'trans_disabled' : 'trans_active',
	);

	const myInterests = me.profile?.interests || [];
	const theirInterests = partner.profile?.interests || [];
	const sharedIds = theirInterests.filter((id) => myInterests.includes(id));

	const sharedTxt =
		sharedIds.length > 0 ? t(lang, 'match_shared_ints', { shared: sharedIds.map((id) => t(lang, `int_${id}`)).join(', ') }) : '';

	const myAge = parseInt(me.profile.age, 10);
	const partnerAge = parseInt(partner.profile.age, 10);

	let safetyNotice = '';
	if ((!isNaN(myAge) && myAge < 18) || (!isNaN(partnerAge) && partnerAge < 18)) {
		safetyNotice = `⚠️ <b>${t(lang, 'match_warn_minor')}</b>\n\n`;
	} else if (isNaN(myAge) || isNaN(partnerAge)) {
		safetyNotice = `⚠️ <b>${t(lang, 'match_warn_unk')}</b>\n\n`;
	}

	const prefStr = partner.profile.genderPref?.length
		? partner.profile.genderPref.map((id) => t(lang, `gender_${id}`)).join(', ')
		: t(lang, 'none');

	const ageMin = partner.profile.ageMin || 13;
	const ageMax = partner.profile.ageMax || 99;
	const ageRange = `${ageMin}–${ageMax}`;

	const now = Date.now();
	const lastActionMin = Math.floor((now - (partner.lastActionTs || partner.createdAt || now)) / 60000);
	const activeStatusLabel =
		lastActionMin < 3
			? t(lang, 'status_partner_active_hot', { default: '⚡ Active now' })
			: t(lang, 'status_partner_active_cold', { mins: lastActionMin, default: `💤 Inactive (${lastActionMin}m ago)` });

	const txt = t(lang, 'match_card', {
		name: esc(displayName(partner, lang)),
		accountAge: getAccountAge(partner.createdAt, lang),
		transStatus: transValue,
		age: partner.profile.age,
		gender: t(lang, `gender_${partner.profile.gender || 'a'}`),
		country: partner.profile.country || t(lang, 'hidden'),
		langs:
			partner.profile.languages?.length > 0
				? partner.profile.languages.map((l) => t(lang, `lang_${l}`)).join(', ')
				: t(lang, `lang_${partner.profile.botLang}`),
		safetyWarning: safetyNotice,
		karma: trustScore ?? t(lang, 'label_none'),
		tier_e: t(lang, tier.e),
		tier_name: t(lang, tier.name),
		mood: t(lang, `mood_${partner.profile.mood || 'chill'}`),
		bio: partner.profile.bio ? esc(partner.profile.bio) : t(lang, 'empty_bio'),
		ints: partner.profile.interests?.map((i) => t(lang, `int_${i}`)).join(', ') || t(lang, 'none'),
		sharedTxt,
		bnds: (partner.profile.boundaries || []).map((id) => t(lang, `bnd_${id}`)).join('\n') || t(lang, 'bnd_standard_sfw'),
		icebreaker: icebreakerKey?.startsWith('ib_') ? t(lang, icebreakerKey) : t(lang, icebreakerKey),
		prefStr: prefStr,
		ageRange: ageRange,
		activity: activeStatusLabel,
	});

	const isFriend = (me.friends || []).includes(partnerId.toString());

	const firstRow = [
		isFriend
			? { text: t(lang, 'label_friends'), callback_data: 'noop' }
			: { text: t(lang, 'btn_add_friend'), callback_data: `friend_add_${partnerBotId}` },
		{ text: t(lang, 'btn_gift'), callback_data: 'open_gifts' },
	];

	const myLang = me.profile?.botLang || 'en';
	const partnerLang = partner.profile?.botLang || 'en';
	const speaksSame = myLang === partnerLang;

	if (!speaksSame && !me.blocked?.includes(partnerId)) {
		const transOff = (me.noTransUsers || []).includes(partnerId);
		firstRow.push({
			text: transOff ? '🌐 Enable Translation' : '🌐 Disable Translation',
			callback_data: `toggle_trans_${partnerBotId}`,
		});
	}

	const buttons = [
		firstRow,
		[
			{ text: t(lang, 'btn_arcade'), callback_data: 'group_arcade' },
			{ text: t(lang, 'btn_spin_bottle'), callback_data: 'game_spin' },
		],
		[
			{ text: t(lang, 'btn_block'), callback_data: `block_${partnerId}` },
			{ text: t(lang, 'btn_report'), callback_data: `report_target_${partnerId}` },
		],
	];

	if (me.activeBountyId) {
		const { getShoutoutById } = await import('../core/shoutouts.js');
		const ad = await getShoutoutById(globalThis.env, me.activeBountyId);

		if (ad && ad.status === 'active' && (ad.tid === me.id || ad.tid === chatId.toString())) {
			const workerName = partner.profile.nickname || partner.tempName;
			buttons.unshift([
				{
					text: t(lang, 'btn_bounty_award_label', {
						reward: ad.bountyReward,
						name: esc(workerName),
					}),
					callback_data: `bounty_release:${ad.id}`, // the partner gets it (Telegram allows 64 bytes)
				},
			]);
		}
	}

	const { botsButton } = await import('../platform/bots/private.js');
	const botsBtn = await botsButton(globalThis.env, { ...me, state: 'in_1v1', partnerId }, partnerId).catch(() => null);
	if (botsBtn) buttons.push([botsBtn]);

	buttons.push([
		{ text: t(lang, 'btn_next'), callback_data: 'do_next' },
		{ text: t(lang, 'btn_stop'), callback_data: 'do_stop' },
	]);

	await sendMenu(chatId, txt, buttons, token, 'HTML');

	const statusTxt = `${t(lang, 'status_1v1_connected', { default: 'Connected' })}`;
	const { getReplyKeyboard } = await import('./main_menu.js');
	return sendMessageHTML(chatId, statusTxt, token, {
		reply_markup: getReplyKeyboard(me, lang),
		disablePreview: true,
	});
}

function convertMarkdownToHtml(md) {
	if (!md) return '';
	return md
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/\*\*(.*?)\*\*/g, '<b>$1</b>')
		.replace(/\*(.*?)\*/g, '<i>$1</i>')
		.replace(/__(.*?)__/g, '<u>$1</u>')
		.replace(/`(.*?)`/g, '<code>$1</code>');
}

export async function announceJoin(chatId, user, roster, meta, token, opts = {}) {
	const lang = user.profile.botLang || 'en';
	const env = globalThis.env;
	const { PERMANENT_LOBBIES } = await import('../config/lobbies.js');

	const lobbyDef = PERMANENT_LOBBIES.find((l) => l.id === user.groupId);
	const isLobby = meta.isLobby || !!lobbyDef;
	const max = meta.limitOverride || (isLobby ? 100 : meta.isParty ? 10 : 5);

	const isJail = user.groupId === 'sfw_jail' || user.groupId === 'nsfw_jail';
	const isClub = user.groupId?.startsWith('club_');

	let txt = '';
	let topicTxt = '';
	let roomName = '';
	const typeLabel = meta.type === 'nsfw' ? t(lang, 'label_nsfw') : t(lang, 'label_sfw');

	const { getFilteredRoomCount, getClub } = await import('../lib/db.js');
	const filteredCount = await getFilteredRoomCount(env, user.groupId);

	if (isClub) {
		const club = await getClub(env.DB, user.groupId);
		const roomName = club ? club.title : 'Company Room';

		const ownerData = club ? await getUser(env, club.ownerId) : null;
		const ownerName = ownerData ? ownerData.profile?.nickname || ownerData.tempName : 'Unknown';

		const customIntro = await getKV(env, `club_intro:${user.groupId}`, '');

		const botUsername = env.BOT_USERNAME || 'PureTalkBot';
		const link = startLink(`${user.groupId}__ref_${user.botId}`);

		// Short on purpose: the details are one tap away in /rules.
		txt += `🚪 <b>Welcome to 🏢 ${esc(roomName)}</b> · 👑 ${esc(ownerName)}\n`;
		txt += `${t(lang, 'room_members_label', { count: filteredCount, max })} · ${typeLabel}\n`;
		if (customIntro) txt += `\n${convertMarkdownToHtml(customIntro)}\n`;
		txt += `\n${t(lang, 'room_welcome_rules_hint')}`;
		txt += `\n🔗 <code>${link}</code>`;
	} else {
		roomName = lobbyDef
			? lobbyDef.custom
				? lobbyDef.name_key // an admin's own room: the name as they typed it
				: t(lang, lobbyDef.name_key) === lobbyDef.name_key
				? lobbyDef.id === 'nsfw_jail'
					? 'Horny Jail 🔞'
					: 'Jail 🔒'
				: t(lang, lobbyDef.name_key)
			: meta.isParty
				? meta.isPrivate
					? t(lang, 'label_room_party_private', { default: 'Private Party' })
					: t(lang, 'label_room_party_public', { default: 'Party' })
				: t(lang, 'label_room_group');

		topicTxt = meta.topic || '';
		if (topicTxt && (topicTxt.startsWith('ib_') || topicTxt.startsWith('lobby_name_'))) {
			topicTxt = t(lang, topicTxt);
		}

		// Short on purpose: nobody read the old wall of rules. They're one tap away in /rules.
		txt = t(lang, 'room_welcome_header', { roomName }) + '\n';
		if (topicTxt && topicTxt !== roomName) txt += t(lang, 'room_topic_label', { topic: esc(topicTxt) }) + '\n';
		txt += `${t(lang, 'room_members_label', { count: filteredCount, max })} · ${typeLabel}\n\n`;
		txt += isJail ? t(lang, 'room_welcome_jail') : t(lang, 'room_welcome_rules_hint');
	}

	// /where asks for a link to hand out so others can join this room (clubs already print theirs above).
	if (opts.withLink && !isClub && !isJail && user.groupId) {
		txt += `\n🔗 <code>${startLink(`${user.groupId}__ref_${user.botId}`)}</code>`;
	}

	const inlineButtons = [];

	if (isJail) {
		inlineButtons.push([
			{ text: t(lang, 'btn_keyboard_who'), callback_data: 'group_who' },
			{ text: '🎰 Play Arcade', callback_data: 'group_arcade' },
		]);
		inlineButtons.push([{ text: '🛎️ Call Staff / Request Talk', callback_data: `jail_ping_mods_${user.groupId}` }]);
	} else if (isClub) {
		const isOwner = meta.hostId === chatId.toString();

		inlineButtons.push([
			{ text: t(lang, 'btn_keyboard_who'), callback_data: 'group_who' },
			{ text: t(lang, 'btn_games'), callback_data: 'group_arcade' },
		]);
		inlineButtons.push([
			{ text: t(lang, 'btn_spin_bottle_cost', { cost: 2 }), callback_data: 'game_spin' },
			{ text: t(lang, 'btn_create_poll', { default: '📊 Create Poll' }), callback_data: 'poll_init' },
		]);
		inlineButtons.push([{ text: '🏆 Vault', callback_data: `bet_init_${user.groupId}` }]);

		if (isOwner) {
			inlineButtons.push([{ text: '💼 Manage Company', callback_data: `manage_club_${user.groupId}` }]);
		}

		inlineButtons.push([{ text: t(lang, 'btn_keyboard_leave'), callback_data: 'do_stop' }]);
	} else {
		inlineButtons.push([
			{ text: t(lang, 'btn_keyboard_who'), callback_data: 'group_who' },
			{ text: t(lang, 'btn_games'), callback_data: 'group_arcade' },
		]);
		inlineButtons.push([
			{ text: t(lang, 'btn_spin_bottle_cost', { cost: 2 }), callback_data: 'game_spin' },
			{ text: t(lang, 'btn_create_poll', { default: '📊 Create Poll' }), callback_data: 'poll_init' },
		]);
		inlineButtons.push([{ text: '🏆 Vault', callback_data: `bet_init_${user.groupId}` }]);

		if (user.groupId?.startsWith('party_') && meta.hostId === chatId.toString()) {
			inlineButtons.push([{ text: t(lang, 'btn_manage_party'), callback_data: `manage_party_${user.groupId}` }]);
		}

		inlineButtons.push([{ text: t(lang, 'btn_keyboard_leave'), callback_data: 'do_stop' }]);
	}

	// 1. Send Message 1 (Welcome Card with inline actions)
	await sendMenuOrEdit(chatId, txt, inlineButtons, token, null, 'HTML');

	// 2. Compile the correct, active Group Status Line [3]
	const statusLine = t(lang, 'status_group', {
		type: typeLabel,
		topic: esc(isClub ? meta.topic || 'Company Room' : topicTxt || roomName),
		count: filteredCount,
		max: max,
	});

	// 3. Send Message 2 (Status Card) to reliably update the bottom keyboard to the Group Layout [3]
	const { getReplyKeyboard } = await import('./main_menu.js');
	return sendMessageHTML(chatId, statusLine, token, {
		reply_markup: getReplyKeyboard(user, lang),
		disable_notification: true,
	});
}

export async function sendChatConfirmation(chatId, user, token, type = 'stop', msgId = null) {
	const lang = user.profile.botLang || 'en';
	const buttons = [
		[{ text: t(lang, 'btn_confirm_yes'), callback_data: `confirm_${type}_yes` }],
		[{ text: t(lang, 'btn_confirm_no'), callback_data: 'back_chat' }],
	];
	return sendMenuOrEdit(chatId, t(lang, type === 'skip' ? 'confirm_skip_title' : 'confirm_stop_title'), buttons, token, msgId, 'HTML');
}

export function pickIcebreaker(type = '1v1') {
	const max = type === '1v1' ? ICEBREAKERS_1V1_COUNT : 10;
	const index = Math.floor(Math.random() * max);
	return type === '1v1' ? `ib_1v1_${index}` : `ib_grp_${index}`;
}
