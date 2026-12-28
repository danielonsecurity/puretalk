// src/ui/roster.js
import { MAX_LOBBY_SIZE, MAX_PARTY_SIZE, MAX_GROUP_SIZE } from '../config/constants.js';
import { getLobbyIds, PERMANENT_LOBBIES } from '../config/lobbies.js';
import { getKarmaTier, migrateUser, getBadge, compactDisplayName, displayName, karmaOf } from '../core/user.js';
import { esc, chunkArray, getAccountAge } from '../lib/utils.js';
import { getUser, getRoom, getRoomRoster, getKV, isPartyMuted, resolveIdentity } from '../lib/db.js';
import { t } from '../config/locales.js';
import { sendMenuOrEdit, sendMenu, sendMessageHTML } from '../lib/telegram.js';

// ============================================================
// 🎯 AGNOSTIC DATA MODELS
// ============================================================

export async function getGroupRosterData(env, viewerId, user, page = 1) {
	const lang = user.profile.botLang || 'en';
	if (!user.groupId) return null;

	const roster = await getRoomRoster(env, user.groupId);
	const meta = (await getRoom(env, user.groupId)) || {};

	const isLobby = getLobbyIds().includes(user.groupId);
	const isClub = user.groupId?.startsWith('club_');
	const maxSize = isLobby || isClub ? MAX_LOBBY_SIZE : user.groupId?.startsWith('party_') ? MAX_PARTY_SIZE : MAX_GROUP_SIZE;

	const membersDetailed = [];
	const now = Date.now();
	const { listBots } = await import('../platform/bots/index.js');
	const bots = await listBots(env);
	const myFriends = new Set(await (await import('../core/friends.js')).friendIds(env, user));

	for (const item of roster) {
		const mId = item.split('|')[0];

		// 🎯 FIXED: Filter out the active viewer themselves from the list [2]
		if (mId === viewerId.toString()) continue;

		const m = await getUser(env, mId);
		// People are in one room at a time (their groupId); bots can be in several, and
		// groupId is only their current one: for them the room's member list decides.
		if (m && (m.groupId === user.groupId || bots.has(String(mId)))) {
			const isGhost = m.ghostEnabled && (m.wallet?.isPremium || (m.ghostUntil || 0) > Date.now());
			if (isGhost) continue;
			const lastActiveVal = Math.max(m.lastActionTs || 0, m.lastActiveInGroupTs || 0);
			membersDetailed.push({ id: mId, lastActive: lastActiveVal, data: m, isBot: bots.has(String(mId)), isGroupSeat: bots.get(String(mId))?.kind === 'tg_group' });
		}
	}
	// People first, then bots, each most recently active first.
	membersDetailed.sort((a, b) => a.isBot - b.isBot || b.lastActive - a.lastActive || a.id.localeCompare(b.id));
	const botCount = membersDetailed.filter((m) => m.isBot).length;

	const totalPages = Math.ceil(membersDetailed.length / 8) || 1;
	const currPage = Math.max(1, Math.min(page, totalPages));
	const pageMembers = membersDetailed.slice((currPage - 1) * 8, currPage * 8);

	const topicText =
		meta.topic && (meta.topic.startsWith('ib_') || meta.topic.startsWith('lobby_name_'))
			? t(lang, meta.topic)
			: meta.topic || t(lang, 'label_none');

	const { getMasqGame } = await import('../lib/db.js');
	const masqGame = await getMasqGame(env.DB, user.groupId);
	const isMasqPlaying = masqGame && masqGame.status === 'playing';

	const isParty = user.groupId?.startsWith('party_');
	let ownerId = null;
	let hostId = null;

	if (isClub) {
		const { getClub } = await import('../lib/db.js');
		const club = await getClub(env.DB, user.groupId);
		ownerId = club ? club.ownerId : null;
	} else if (isParty) {
		hostId = meta ? meta.hostId : null;
	}

	const compiledMembers = pageMembers.map((m) => {
		const u = migrateUser(m.data, m.id, env.ADMIN_ID?.toString());
		const diff = now - m.lastActive;

		let onlineStatus = 'offline';
		if (m.lastActive > 0 && diff < 300000) onlineStatus = 'online';
		else if (m.lastActive > 0 && diff < 1800000) onlineStatus = 'away';

		let cName = compactDisplayName(u, lang);
		let gender = u.profile.gender;
		let age = u.profile.age;

		if (isMasqPlaying) {
			const p = masqGame.players[m.id];
			if (p && p.mockUserId) {
				const maskOwner = masqGame.players[p.mockUserId];
				const maskNickname =
					maskOwner.realProfile.nickname !== 'identity_anon' && maskOwner.realProfile.nickname !== 'Anon'
						? maskOwner.realProfile.nickname
						: maskOwner.name;

				cName = `🎭 <b>@${esc(maskNickname)}</b>`;
				gender = maskOwner.realProfile.gender;
				age = maskOwner.realProfile.age;
			}
		}

		let roleLabel = 'member';
		if (isClub && m.id === ownerId) {
			roleLabel = 'owner';
		} else if (isParty && m.id === hostId) {
			roleLabel = 'host';
		}

		const tier = getKarmaTier(u);

		return {
			id: m.id,
			botId: u.botId,
			name: cName,
			displayName: displayName(u, lang),
			onlineStatus,
			gender,
			age: age || '?',
			isPremium: !!u.wallet?.isPremium,
			isGuest: u.account_status === 'guest' && !m.isBot,
			isBot: m.isBot,
			isGroupSeat: !!m.isGroupSeat,
			isFriend: myFriends.has(String(m.id)),
			isAdmin: !!u.isAdmin,
			isMod: !!u.isMod,
			tier,
			roleLabel,
			badge: getBadge(u),
		};
	});

	return {
		topicText,
		roomType: meta.type || 'sfw',
		count: membersDetailed.length,
		botCount,
		maxSize,
		currPage,
		totalPages,
		members: compiledMembers,
		isHost: user.groupId?.startsWith('party_') && meta.hostId === viewerId,
		groupId: user.groupId,
	};
}

export async function getGroupMemberCardData(env, viewer, targetId, lang) {
	const targetUuid = await resolveIdentity(env, targetId);
	if (!targetUuid) return null;

	let m = await getUser(env, targetUuid);
	if (!m) return null;
	m = migrateUser(m, targetUuid, env.ADMIN_ID?.toString());

	const tier = getKarmaTier(m);
	const cost = viewer?.wallet?.isPremium ? 10 : 25;

	const { getMasqGame } = await import('../lib/db.js');
	const masqGame = viewer.groupId ? await getMasqGame(env.DB, viewer.groupId) : null;
	const isMasqPlaying = masqGame && masqGame.status === 'playing';

	let displayNameValue = displayName(m, lang);

	if (m.wallet?.isPremium) {
		displayNameValue = `<b><u>${displayNameValue}</u></b>`;
	}

	if (isMasqPlaying) {
		const p = masqGame.players[targetUuid];
		if (p && p.mockUserId && !p.eliminated) {
			const maskOwner = masqGame.players[p.mockUserId];
			const maskProfile = maskOwner.realProfile;

			m.profile.nickname = maskProfile.nickname;
			m.profile.bio = maskProfile.bio;
			m.profile.country = maskProfile.country;
			m.profile.mood = maskProfile.mood;
			m.profile.interests = maskProfile.interests;
			m.profile.gender = maskProfile.gender;
			m.profile.age = maskProfile.age;

			const maskNickname =
				maskProfile.nickname !== 'identity_anon' && maskProfile.nickname !== 'Anon' ? maskProfile.nickname : maskOwner.name;
			displayNameValue = `🎭 @${maskNickname}`;
		}
	}

	const isGhost = m.ghostEnabled && (m.wallet?.isPremium || (m.ghostUntil || 0) > Date.now());
	if (isGhost) {
		const { getObserverGhostIndex } = await import('../lib/db.js');
		const gIdx = getObserverGhostIndex(viewer.groupId || m.groupId, targetUuid, viewer.id, m.ghostSalt || 0);
		displayNameValue = `Ghost_${gIdx}`;
		m.profile.age = '??';
		m.profile.gender = 'a';
		m.profile.country = t(lang, 'hidden');
		m.profile.mood = null;
		m.profile.bio = 'Profile details are hidden while in Ghost Mode.';
		m.profile.interests = [];
		m.profile.boundaries = [];
		m.profile.languages = [];
		m.stats.matches = 0;
		m.stats.ratingCount = 0;
		m.stats.ratingSum = 0;
	}

	const cleanBnds = (m.profile.boundaries || []).filter((b) => typeof b === 'string' && b.includes('_'));
	const bndsLabel = cleanBnds.length > 0 ? cleanBnds.map((id) => t(lang, `bnd_${id}`)).join(', ') : t(lang, 'bnd_standard_sfw');

	const { getLangId } = await import('../config/geo.js');
	const cleanLangs = (m.profile.languages || []).map((l) => {
		const cleanCode = l.length > 2 ? getLangId(l) : l;
		return t(lang, `lang_${cleanCode}`);
	});

	const targetBotLang = m.profile.botLang || 'en';
	const cleanTargetBotLang = targetBotLang.length > 2 ? getLangId(targetBotLang) : targetBotLang;

	const langsLabel = cleanLangs.length ? cleanLangs.join(', ') : t(lang, `lang_${cleanTargetBotLang}`);
	const prefStr = m.profile.genderPref?.length ? m.profile.genderPref.map((id) => t(lang, `gender_${id}`)).join(', ') : t(lang, 'none');

	const lastActiveTs = m.lastActionTs || 0;
	const diffMs = Date.now() - lastActiveTs;
	let activeLabel = '';

	if (lastActiveTs === 0) {
		activeLabel = t(lang, 'status_active_never', { default: 'Never' });
	} else if (diffMs < 30000) {
		activeLabel = t(lang, 'status_active_now', { default: '⚡ Active now' });
	} else if (diffMs < 60000) {
		activeLabel = t(lang, 'status_active_just_now', { default: 'Just now' });
	} else if (diffMs < 3600000) {
		const mins = Math.floor(diffMs / 60000);
		activeLabel = t(lang, 'status_active_mins_ago', { mins, default: `${mins}m ago` });
	} else if (diffMs < 86400000) {
		const hours = Math.floor(diffMs / 3600000);
		activeLabel = t(lang, 'status_active_hours_ago', { hours, default: `${hours}h ago` });
	} else {
		const days = Math.floor(diffMs / 86400000);
		activeLabel = t(lang, 'status_active_days_ago', { days, default: `${days}d ago` });
	}

	const mutedInParty = viewer.groupId ? await isPartyMuted(env, viewer.groupId, targetUuid) : false;

	let giftShowcase = '';
	if (!isGhost) {
		const { formatReceivedGifts } = await import('./profile.js');
		giftShowcase = formatReceivedGifts(m, lang);
	}

	const isActuallyInMyGroup = viewer.groupId && m.groupId === viewer.groupId;

	const { isUserBlockedBy, hasBlockConflict } = await import('../lib/db.js');
	const blocked = await isUserBlockedBy(env, viewer.id, targetUuid);
	const blockedConflict = await hasBlockConflict(env, viewer.id, targetUuid);

	const viewerLang = viewer.profile?.botLang || 'en';
	const targetLang = m.profile?.botLang || 'en';
	const speaksSame = viewerLang === targetLang;

	const meta = viewer.groupId ? await getRoom(env, viewer.groupId) : null;
	const isHost = meta && meta.isParty && meta.hostId === viewer.id;

	const isClub = viewer.groupId?.startsWith('club_');
	const isClubOwner = isClub && meta && meta.hostId === viewer.id;

	let employeeStatus = 'none';
	if (isClubOwner && isActuallyInMyGroup) {
		const empCheck = await env.DB.prepare('SELECT 1 FROM club_employees WHERE club_id = ? AND user_id = ? LIMIT 1')
			.bind(viewer.groupId, targetUuid)
			.first();
		employeeStatus = !!empCheck ? 'employee' : 'hireable';
	}

	const transOff = (viewer.noTransUsers || []).includes(targetUuid);
	const isFriend = (await (await import('../core/friends.js')).friendIds(env, viewer)).includes(targetUuid);
	const groupId = viewer.groupId;

	return {
		target: {
			id: targetUuid,
			botId: m.botId,
			name: displayNameValue,
			createdAt: m.createdAt, // was missing: without it every member card read "joined today"
			isPremium: !!m.wallet?.isPremium,
			isGhost,
			nsfwEnabled: !!m.profile.nsfwEnabled,
			age: m.profile.age || '?',
			gender: t(lang, `gender_${m.profile.gender || 'a'}`),
			country: m.profile.country || t(lang, 'hidden'),
			mood: m.profile.mood ? t(lang, `mood_${m.profile.mood}`) : t(lang, 'none'),
			bio: m.profile.bio,
			interests: m.profile.interests || [],
			bnds: bndsLabel,
			langs: langsLabel,
			prefStr,
			ageMin: m.profile.ageMin || 13,
			ageMax: m.profile.ageMax || 99,
			activity: activeLabel,
			karma: karmaOf(m) ?? t(lang, 'label_none'),
			tier,
			accountStatus: m.account_status || 'registered',
			...(await (async () => {
				const b = await (await import('../platform/bots/index.js')).getBot(env, targetUuid);
				return { isBot: !!b, botKind: b ? (b.kind === 'external' ? 'owned' : 'builtin') : null };
			})()),
		},
		viewerIsGuest: viewer.account_status === 'guest', // 🎯 NEW: Pass active viewer guest state [3]
		giftShowcase,
		mutedInParty,
		isActuallyInMyGroup,
		blocked,
		blockedConflict,
		speaksSame,
		isHost,
		isClubOwner,
		employeeStatus,
		cost,
		isMasqPlaying,
		viewerIsStaff: !!(viewer.isMod || viewer.isAdmin),
		transOff,
		isFriend,
		groupId,
	};
}

export async function getGroupReportPickerData(env, viewerId, user, page = 1) {
	const lang = user.profile.botLang || 'en';
	const roster = await getRoomRoster(env, user.groupId);
	const membersDetailed = [];

	for (const item of roster) {
		const mId = item.split('|')[0];
		if (mId === viewerId) continue;
		let mData = await getUser(env, mId);
		if (mData) {
			const u = migrateUser(mData, mId, env.ADMIN_ID?.toString());
			const isGhost = u.ghostEnabled && (u.ghostUntil || 0) > Date.now();

			if (isGhost) continue;

			const name =
				u.profile.nickname && u.profile.nickname !== 'identity_anon' && u.profile.nickname !== 'Anon'
					? u.profile.nickname
					: u.tempName || t(lang, 'identity_anon');
			membersDetailed.push({
				botId: u.botId || mId,
				lastActive: mData.lastActiveInGroupTs || 0,
				btnText: `${t(lang, getBadge(u))} ${name}`,
			});
		}
	}
	membersDetailed.sort((a, b) => b.lastActive - a.lastActive);
	const totalPages = Math.ceil(membersDetailed.length / 10) || 1;
	const currPage = Math.max(1, Math.min(page, totalPages));
	const slice = membersDetailed.slice((currPage - 1) * 10, currPage * 10);

	return {
		members: slice,
		currPage,
		totalPages,
	};
}

export async function getGroupJailPickerData(env, viewerId, user, page = 1) {
	return await getGroupReportPickerData(env, viewerId, user, page);
}

// ============================================================
// 📢 TELEGRAM ADAPTER RENDERERS
// ============================================================

export async function renderGroupRosterForTelegram(chatId, token, rosterData, lang, msgId = null) {
	let txt =
		t(lang, 'label_roster_header', {
			icon: rosterData.roomType === 'nsfw' ? t(lang, 'icon_nsfw') : t(lang, 'icon_sfw'),
			topic: esc(rosterData.topicText),
		}) + '\n';
	txt +=
		t(lang, 'label_roster_stats', {
			count: rosterData.count,
			max: rosterData.maxSize,
			curr: rosterData.currPage,
			total: rosterData.totalPages,
		}) +
		(rosterData.botCount ? t(lang, 'label_roster_bots', { people: rosterData.count - rosterData.botCount, bots: rosterData.botCount }) : '') +
		'\n\n';

	const buttons = [];

	for (const m of rosterData.members) {
		if (m.isGroupSeat) {
			txt += `👥 <b>${esc(m.displayName)}</b> <i>${t(lang, 'label_tg_group')}</i>\n`;
			continue;
		}
		if (m.isBot) {
			// Bots: no age, gender or online dot (they're programs), clearly labelled.
			txt += `🤖 <b>${esc(m.displayName)}</b> <i>${t(lang, 'label_bot')}</i>\n`;
			buttons.push([{ text: `🤖 ${esc(m.displayName)}`, callback_data: `group_member_${m.botId}` }]);
			continue;
		}
		const isMe = m.id === chatId ? ` (${t(lang, 'label_you')})` : '';
		const dot = m.onlineStatus === 'online' ? t(lang, 'icon_online') : m.onlineStatus === 'away' ? t(lang, 'icon_away') : '';

		let suffixIcons = '';
		if (m.isFriend) suffixIcons += ' 👥';
		if (m.isPremium) suffixIcons += ' 💎';
		if (m.isGuest) suffixIcons += ' 👤 (Guest)'; // 🎯 NEW: Append Guest tag [3]
		if (m.isAdmin) suffixIcons += ' 👑';
		else if (m.isMod) suffixIcons += ' 🛡️';

		const tierEmoji = t(lang, m.tier.e);
		if (m.tier.e && tierEmoji && tierEmoji !== '') {
			suffixIcons += ` ${tierEmoji}`;
		}

		let hostSuffix = '';
		if (m.roleLabel === 'owner') {
			hostSuffix = ` <b>(💼 Owner)</b>`;
		} else if (m.roleLabel === 'host') {
			hostSuffix = ` <b>(🎉 Host)</b>`;
		}

		txt += `${dot} ${m.name}${hostSuffix} [${m.gender.toUpperCase()} ${m.age}]${suffixIcons}${isMe}\n`;

		if (m.id !== chatId) {
			let prefix = t(lang, m.badge);
			if (m.roleLabel === 'owner') {
				prefix = '💼 [Owner]';
			} else if (m.roleLabel === 'host') {
				prefix = '🎉 [Host]';
			}

			buttons.push([{ text: `${prefix} ${esc(m.displayName)}`, callback_data: `group_member_${m.botId}` }]);
		}
	}

	const navRow = [];
	if (rosterData.currPage > 1) navRow.push({ text: t(lang, 'icon_prev'), callback_data: `group_who_page_${rosterData.currPage - 1}` });
	if (rosterData.currPage < rosterData.totalPages)
		navRow.push({ text: t(lang, 'icon_next'), callback_data: `group_who_page_${rosterData.currPage + 1}` });
	if (navRow.length > 0) buttons.push(navRow);

	if (rosterData.isHost) {
		buttons.push([{ text: t(lang, 'btn_manage_party'), callback_data: `manage_party_${rosterData.groupId}` }]);
	}
	buttons.push([{ text: t(lang, 'btn_invite_to_group'), callback_data: 'group_invite_friends' }]);
	buttons.push([
		{ text: t(lang, 'btn_refresh'), callback_data: `group_who_page_${rosterData.currPage}` },
		{ text: t(lang, 'btn_back_chat'), callback_data: 'back_chat' },
	]);

	const { sendMenuOrEdit } = await import('../lib/telegram.js');
	return sendMenuOrEdit(chatId, txt, chunkArray(buttons.flat(), 2), token, msgId, 'HTML');
}

export async function renderGroupMemberCardForTelegram(chatId, token, cardData, lang) {
	const tObj = cardData.target;
	const mutedSuffix = cardData.mutedInParty ? ' (🔇 Muted)' : '';

	// 🎯 NEW: Interactive Account Type indicator
	let accountStatusLine = '';
	if (tObj.isBot) {
		accountStatusLine = `\n${t(lang, tObj.botKind === 'builtin' ? 'label_account_bot_builtin' : 'label_account_bot')}\n`;
	} else if (!tObj.isGhost) {
		accountStatusLine =
			tObj.accountStatus === 'guest'
				? `\n⚠️ <b>Account Type:</b> <code>Temporary Guest 👤</code>\n`
				: `\n🛡️ <b>Account Type:</b> <code>Verified Member 🤝</code>\n`;
	}

	const txt =
		t(lang, 'group_member_card', {
			name: esc(tObj.name) + mutedSuffix,
			v: tObj.isPremium && !tObj.isGhost ? t(lang, 'icon_premium') : '',
			accountAge: tObj.isGhost ? '??' : getAccountAge(tObj.createdAt, lang),
			age: tObj.age,
			gender: tObj.gender,
			country: tObj.country,
			mood: tObj.mood,
			bio: tObj.bio ? esc(tObj.bio) : t(lang, 'empty_bio'),
			ints: tObj.interests.map((i) => t(lang, `int_${i}`)).join(', ') || t(lang, 'none'),
			karma: tObj.karma,
			tier_e: t(lang, tObj.tier.e),
			tier_name: t(lang, tObj.tier.name),
			matches: tObj.matches,
			nsfw: tObj.nsfwEnabled ? t(lang, 'prof_nsfw_on') : t(lang, 'prof_nsfw_off'),
			bnds: tObj.bnds,
			langs: tObj.langs,
			prefStr: tObj.prefStr,
			ageMin: tObj.ageMin,
			ageMax: tObj.ageMax,
			activity: tObj.activity,
		}) +
		accountStatusLine +
		cardData.giftShowcase;

	const firstRow = [];
	if (!cardData.blockedConflict && !cardData.isMasqPlaying && !cardData.isGhost) {
		firstRow.push({ text: t(lang, 'btn_secret_dm', { cost: cardData.cost }), callback_data: `secretdm_${tObj.botId}` });
	}
	firstRow.push({ text: t(lang, 'btn_gift'), callback_data: `init_gift_${tObj.botId}` });
	if (!cardData.blockedConflict) firstRow.push({ text: t(lang, 'btn_tip'), callback_data: `tip_menu_${tObj.botId}` });

	if (!cardData.speaksSame && !cardData.blockedConflict && !cardData.isMasqPlaying && !cardData.isGhost) {
		firstRow.push({
			text: cardData.transOff ? '🌐 Enable Translation' : '🌐 Disable Translation',
			callback_data: `toggle_trans_${tObj.botId}`,
		});
	}

	const secondRow = [];
	if (!cardData.blockedConflict && !cardData.isMasqPlaying && !cardData.isGhost) {
		secondRow.push({ text: t(lang, 'btn_wave'), callback_data: `poke_${tObj.botId}` });
		secondRow.push(
			cardData.isFriend
				? { text: t(lang, 'btn_invite_chat'), callback_data: `ping_friend_${tObj.botId}` }
				: { text: t(lang, 'btn_add_friend'), callback_data: `friend_add_${tObj.botId}` },
		);
	}
	secondRow.push({
		text: cardData.blocked ? '🔊 Unblock' : '🚫 Block',
		callback_data: cardData.blocked ? `unblock_${tObj.botId}` : `block_${tObj.botId}`,
	});

	const buttons = [
		firstRow,
		secondRow,
		[
			{
				text: cardData.isActuallyInMyGroup ? t(lang, 'btn_back_roster') : t(lang, 'btn_back_list'),
				callback_data: cardData.isActuallyInMyGroup ? 'group_who' : 'view_friends',
			},
		],
	];

	if (cardData.isHost && cardData.isActuallyInMyGroup) {
		buttons.splice(2, 0, [
			{
				text: cardData.mutedInParty ? '🔊 Unmute' : '🔇 Mute',
				callback_data: cardData.mutedInParty ? `party_unmute_${tObj.botId}` : `party_mute_${tObj.botId}`,
			},
			{ text: '🥾 Kick', callback_data: `party_kick_${tObj.botId}` },
			{ text: '⛔ Ban', callback_data: `party_ban_${tObj.botId}` },
		]);
	}

	if (cardData.isClubOwner && cardData.isActuallyInMyGroup) {
		if (cardData.employeeStatus === 'employee') {
			buttons.splice(2, 0, [
				{ text: '💰 Pay Salary', callback_data: `club_pay_${cardData.groupId}_${tObj.botId}` },
				{ text: '🥾 Fire Employee', callback_data: `club_fire_${cardData.groupId}_${tObj.botId}` },
			]);
		} else {
			buttons.splice(2, 0, [{ text: '💼 Hire as Employee', callback_data: `club_hire_init_${cardData.groupId}_${tObj.botId}` }]);
		}
	}

	if (cardData.viewerIsStaff) {
		buttons.splice(2, 0, [
			{ text: t(lang, 'btn_mod_warn'), callback_data: `mod_warn_${tObj.botId}` },
			{ text: t(lang, 'btn_mod_ban'), callback_data: `mod_ban_${tObj.botId}` },
		]);
	}

	return sendMenu(chatId, txt, buttons, token, 'HTML');
}

export async function renderGroupReportPickerForTelegram(chatId, token, pickerData, lang, msgId = null) {
	const { sendMenuOrEdit } = await import('../lib/telegram.js');
	let txt = t(lang, 'report_picker_header');
	const buttons = [];
	let row = [];

	pickerData.members.forEach((m) => {
		row.push({ text: esc(m.btnText), callback_data: `report_target_${m.botId}` });
		if (row.length === 2) {
			buttons.push(row);
			row = [];
		}
	});
	if (row.length > 0) buttons.push(row);

	const nav = [];
	if (pickerData.currPage > 1) nav.push({ text: t(lang, 'icon_prev'), callback_data: `report_page_${pickerData.currPage - 1}` });
	if (pickerData.currPage < pickerData.totalPages)
		nav.push({ text: t(lang, 'icon_next'), callback_data: `report_page_${pickerData.currPage + 1}` });
	if (nav.length > 0) buttons.push(nav);

	buttons.push([{ text: t(lang, 'btn_cancel'), callback_data: 'back_chat' }]);
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

// ============================================================
// 📢 PRESERVED ENTRY-APIS (TELEGRAM EXPORTS)
// ============================================================

export async function sendGroupRoster(chatId, user, env, token, msgId = null, page = 1) {
	const lang = user.profile.botLang || 'en';
	const data = await getGroupRosterData(env, chatId, user, page);
	if (!data) return (await import('./main_menu.js')).showMainMenu(chatId, token, user, msgId);
	return await renderGroupRosterForTelegram(chatId, token, data, lang, msgId);
}

export async function sendGroupMemberCard(chatId, targetId, env, token) {
	const viewer = await getUser(env, chatId);
	const lang = viewer?.profile?.botLang || 'en';
	const data = await getGroupMemberCardData(env, viewer, targetId, lang);

	if (!data) return sendMessageHTML(chatId, t(lang, 'err_user_not_found'), token);
	return await renderGroupMemberCardForTelegram(chatId, token, data, lang);
}

export async function sendGroupReportPicker(chatId, user, env, token, msgId = null, page = 1) {
	const lang = user.profile.botLang || 'en';
	const data = await getGroupReportPickerData(env, chatId, user, page);
	return await renderGroupReportPickerForTelegram(chatId, token, data, lang, msgId);
}

export async function sendGroupJailPicker(chatId, user, env, token, msgId = null, page = 1) {
	const lang = user.profile.botLang || 'en';
	const roster = await getRoomRoster(env, user.groupId);
	const membersDetailed = [];
	for (const item of roster) {
		const mId = item.split('|')[0];
		if (mId === chatId.toString()) continue;
		let mData = await getUser(env, mId);
		if (mData) {
			const u = migrateUser(mData, mId, env.ADMIN_ID?.toString());
			const isGhost = u.ghostEnabled && (u.ghostUntil || 0) > Date.now();

			if (isGhost) continue;

			const name =
				u.profile.nickname && u.profile.nickname !== 'identity_anon' && u.profile.nickname !== 'Anon'
					? u.profile.nickname
					: u.tempName || t(lang, 'identity_anon');
			membersDetailed.push({
				botId: u.botId || mId,
				lastActive: mData.lastActiveInGroupTs || 0,
				btnText: `${t(lang, getBadge(u))} ${name}`,
			});
		}
	}
	membersDetailed.sort((a, b) => b.lastActive - a.lastActive);
	const totalPages = Math.ceil(membersDetailed.length / 10) || 1;
	const currPage = Math.max(1, Math.min(page, totalPages));
	const slice = membersDetailed.slice((currPage - 1) * 10, currPage * 10);

	let txt =
		t(lang, 'jail_picker_header') === 'jail_picker_header' ? '⚖️ <b>Select a member to vote for Jail:</b>' : t(lang, 'jail_picker_header');
	const buttons = [];
	let row = [];
	for (const m of slice) {
		row.push({ text: esc(m.btnText), callback_data: `jail_target_${m.botId}` });
		if (row.length === 2) {
			buttons.push(row);
			row = [];
		}
	}
	if (row.length > 0) buttons.push(row);
	const nav = [];
	if (currPage > 1) nav.push({ text: t(lang, 'icon_prev'), callback_data: `jail_page_${currPage - 1}` });
	if (currPage < totalPages) nav.push({ text: t(lang, 'icon_next'), callback_data: `jail_page_${currPage + 1}` });
	if (nav.length > 0) buttons.push(nav);
	buttons.push([{ text: t(lang, 'btn_cancel'), callback_data: 'back_chat' }]);
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}
