// src/ui/social.js
import { sendMenuOrEdit, escapeMd, sendMessageHTML } from '../lib/telegram.js';
import { getUser, getRoom, resolveIdentity } from '../lib/db.js';
import { displayName, migrateUser, karmaOf, getKarmaTier, saveUser, getBadge } from '../core/user.js';
import { t } from '../config/locales.js';
import { esc } from '../lib/utils.js';
import { startLink } from '../lib/links.js';
import { coinRule } from '../core/coin-rules.js';

// ============================================================
// 🎯 AGNOSTIC DATA MODELS
// ============================================================

export async function getFriendsMenuData(env, user, lang, page = 1) {
	// Who's online and where (core/friends.js): online first, then by last seen.
	const { listFriends } = await import('../core/friends.js');
	const all = await listFriends(env, user, lang);
	const pageSize = 8;
	const totalPages = Math.ceil(all.length / pageSize) || 1;
	const currPage = Math.max(1, Math.min(page, totalPages));
	return {
		friends: all.slice((currPage - 1) * pageSize, currPage * pageSize),
		total: all.length,
		online: all.filter((f) => f.online).length,
		currPage,
		totalPages,
	};
}

export async function getFriendCardData(env, me, targetId, lang) {
	const targetUuid = await resolveIdentity(env, targetId);
	if (!targetUuid) return null;

	let f = await getUser(env, targetUuid);
	if (!f) return null;

	f = migrateUser(f, targetUuid, env.ADMIN_ID?.toString());
	const k = karmaOf(f);
	const tier = getKarmaTier(f);
	const name = displayName(f, lang);

	const twelveHoursAgo = Date.now() - 12 * 60 * 60 * 1000;
	const activeInviteRow = await env.DB.prepare(
		"SELECT 1 FROM inbox_messages WHERE user_id = ? AND from_id = ? AND type = 'chat_invite' AND created_at > ? LIMIT 1",
	)
		.bind(targetUuid, me.id, twelveHoursAgo)
		.first();

	const hasSentInvite = !!activeInviteRow;

	const { isUserBlockedBy, hasBlockConflict } = await import('../lib/db.js');
	const blocked = await isUserBlockedBy(env, me.id, targetUuid);
	const blockedConflict = await hasBlockConflict(env, me.id, targetUuid);

	const { presenceOf } = await import('../core/friends.js');
	if (String(f.id).startsWith('fedfed')) await (await import('../platform/federation/friends.js')).refreshStatuses(env, me).catch(() => {});
	const presence = await presenceOf(env, me, f, lang);
	return {
		presence,
		friend: {
			id: targetUuid,
			name,
			karma: k ?? t(lang, 'label_none'),
			tier,
			matches: f.stats.matches,
			accountStatus: f.account_status || 'registered', // 🎯 NEW: Collect guest state
		},
		hasSentInvite,
		blocked,
		blockedConflict,
	};
}

export async function getBlockListData(env, user, lang) {
	const blockedUuids = user.blocked || [];
	const blockedList = await Promise.all(
		blockedUuids.map(async (bid) => {
			const blockedUser = await getUser(env, bid);
			if (!blockedUser) return null;

			const hasRealNick =
				blockedUser.profile?.nickname && blockedUser.profile.nickname !== 'identity_anon' && blockedUser.profile.nickname !== 'Anon';
			const name = hasRealNick ? blockedUser.profile.nickname : blockedUser.tempName || t(lang, 'label_blocked_user');
			const alias = blockedUser.botId || bid;

			return { id: bid, name, alias };
		}),
	);

	return { blocked: blockedList.filter(Boolean) };
}

export async function getReferralMenuData(env, user) {
	if (!user.referralCode) {
		user.referralCode = `r${user.id.slice(-6)}${Math.floor(Math.random() * 100)}`;
		await saveUser(env, user.id, user);
	}

	const botUsername = env.BOT_USERNAME || 'PureTalkChatBot';
	const link = startLink(`ref_${user.referralCode}`);

	const isFemale = user.profile?.gender === 'w';
	const dynamicReward = isFemale ? 'up to 500' : '100';

	return {
		referralCode: user.referralCode,
		link,
		isFemale,
		dynamicReward,
		totalReferrals: user.referrals || 0,
	};
}

export async function getAchievementsData(user, lang) {
	const got = new Set(user.achievements || []);
	const { ACHIEVEMENTS } = await import('../config/shop.js');

	const list = Object.entries(ACHIEVEMENTS).map(([k, a]) => {
		return {
			key: k,
			name: t(lang, a.name),
			desc: t(lang, a.desc),
			reward: a.reward,
			unlocked: got.has(k),
		};
	});

	return {
		achievements: list,
		unlockedCount: got.size,
		totalCount: list.length,
	};
}

export async function getPartyInviteMenuData(env, user, lang) {
	const friends = (user.friends || []).filter((id) => !String(id).startsWith('fedfed')); // rooms aren't shared between servers
	const meta = (await getRoom(env, user.groupId)) || {};
	const isNsfwParty = meta.type === 'nsfw';

	const eligibleFriends = [];
	for (const fid of friends) {
		const f = await getUser(env, fid);
		if (!f) continue;
		if (isNsfwParty && !f.profile?.nsfwEnabled) continue;

		const hasRealNick = f.profile?.nickname && f.profile.nickname !== 'identity_anon' && f.profile.nickname !== 'Anon';
		const name = hasRealNick ? f.profile.nickname : f.tempName || t(lang, 'identity_anon');
		eligibleFriends.push({ id: fid, name });
	}

	return {
		isNsfwParty,
		eligibleFriends,
	};
}

export async function getGroupInviteMenuData(env, user, lang, page = 1) {
	const { getRoster, getMeta } = await import('../core/groups.js');
	const { getLobbyIds } = await import('../config/lobbies.js');

	const roster = await getRoster(env, user.groupId);
	const meta = await getMeta(env, user.groupId);

	const isLobby = getLobbyIds().includes(user.groupId);
	const limit = meta.limitOverride || (isLobby ? 100 : meta.isParty ? 10 : 5);

	if (roster.length >= limit) {
		return { error: 'room_full', limit };
	}

	const friends = (user.friends || []).filter((id) => !String(id).startsWith('fedfed')); // rooms aren't shared between servers
	if (friends.length === 0) {
		return { error: 'no_friends' };
	}

	const isNsfwRoom = meta.type === 'nsfw';
	const currentMemberIds = roster.map((entry) => entry.split('|')[0]);

	const twelveHoursAgo = Date.now() - 12 * 60 * 60 * 1000;
	const { results } = await env.DB.prepare(
		"SELECT user_id FROM inbox_messages WHERE from_id = ? AND bounty_id = ? AND type = 'chat_invite' AND created_at > ?",
	)
		.bind(user.id, user.groupId, twelveHoursAgo)
		.all();

	const invitedIds = results.map((r) => r.user_id);
	const eligibleFriends = [];

	for (const fid of friends) {
		const isActuallyInRoom = currentMemberIds.includes(fid.toString());
		let f = null;
		let skipUser = false;

		if (isActuallyInRoom) {
			f = await getUser(env, fid);
			if (f) {
				f = migrateUser(f, fid, env.ADMIN_ID?.toString());
				const isFriendGhost = f.ghostEnabled && (f.ghostUntil || 0) > Date.now();
				if (!isFriendGhost) {
					skipUser = true;
				}
			} else {
				skipUser = true;
			}
		}

		if (skipUser) continue;

		if (!f) f = await getUser(env, fid);
		if (!f) continue;

		f = migrateUser(f, fid, env.ADMIN_ID?.toString());

		if (isNsfwRoom && !f.profile?.nsfwEnabled) continue;

		const hasRealNick = f.profile?.nickname && f.profile.nickname !== 'identity_anon' && f.profile.nickname !== 'Anon';
		const name = hasRealNick ? f.profile.nickname : f.tempName || t(lang, 'identity_anon');

		const hasBeenInvited = invitedIds.includes(fid.toString());

		eligibleFriends.push({
			id: fid,
			botId: f.botId,
			name,
			hasBeenInvited,
		});
	}

	if (eligibleFriends.length === 0) {
		return { error: 'no_eligible_friends', rosterCount: roster.length };
	}

	// Pagination
	const pageSize = 8;
	const totalPages = Math.ceil(eligibleFriends.length / pageSize) || 1;
	const currPage = Math.max(1, Math.min(page, totalPages));
	const startIdx = (currPage - 1) * pageSize;
	const friendSlice = eligibleFriends.slice(startIdx, startIdx + pageSize);

	return {
		isNsfwRoom,
		friends: friendSlice,
		currPage,
		totalPages,
	};
}

// ============================================================
// 📢 TELEGRAM ADAPTER RENDERERS
// ============================================================

export async function renderFriendsMenuForTelegram(chatId, token, menuData, lang, msgId = null) {
	if (menuData.friends.length === 0) {
		let txt = t(lang, 'social_title') + t(lang, 'social_no_friends');
		const buttons = [
			[{ text: t(lang, 'btn_refer_friends'), callback_data: 'view_referral' }],
			[{ text: t(lang, 'btn_back_main'), callback_data: 'back_main' }],
		];
		return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
	}

	const { presenceLine } = await import('../core/friends.js');
	let txt = t(lang, 'friends_header', { online: menuData.online, total: menuData.total });
	if (menuData.totalPages > 1) txt += ` <i>(${menuData.currPage}/${menuData.totalPages})</i>`;
	txt += '\n\n';
	const buttons = [];
	const offline = [];

	for (const f of menuData.friends) {
		const dot = f.online ? '🟢' : '⚪';
		const line = presenceLine(f, lang);
		txt += `${dot} <b>${esc(f.name)}</b>${line ? `: ${line}` : ''}\n`;
		if (f.online) {
			const row = [];
			if (f.canJoin) {
				const join = f.roomId.startsWith('party_') ? `party_join_direct_${f.roomId}` : `join_lobby_${f.roomId}`;
				row.push({ text: `🚪 ${t(lang, 'btn_friend_join', { name: f.name })}`, callback_data: join });
			}
			if (f.status !== 'chat') row.push({ text: `💬 ${t(lang, 'btn_friend_chat', { name: f.name })}`, callback_data: `friend_chat_${f.id}` });
			row.push({ text: '⋯', callback_data: `social_manage_friend_${f.id}` });
			buttons.push(row);
		} else {
			offline.push({ text: `⚪ ${f.name}`, callback_data: `social_manage_friend_${f.id}` });
		}
	}
	for (let i = 0; i < offline.length; i += 3) buttons.push(offline.slice(i, i + 3));

	const navRow = [];
	if (menuData.currPage > 1) navRow.push({ text: t(lang, 'icon_prev'), callback_data: `view_friends_page_${menuData.currPage - 1}` });
	navRow.push({ text: t(lang, 'btn_refresh'), callback_data: `view_friends_page_${menuData.currPage}` });
	if (menuData.currPage < menuData.totalPages)
		navRow.push({ text: t(lang, 'icon_next'), callback_data: `view_friends_page_${menuData.currPage + 1}` });
	buttons.push(navRow);

	buttons.push([
		{ text: t(lang, 'btn_refer_friends'), callback_data: 'view_referral' },
		{ text: t(lang, 'btn_achievements'), callback_data: 'view_achievements' },
	]);
	buttons.push([
		{
			text: t(lang, 'btn_view_blocked_users') === 'btn_view_blocked_users' ? '🚫 Blocked Users' : t(lang, 'btn_view_blocked_users'),
			callback_data: 'social_view_blocks',
		},
	]);
	buttons.push([{ text: t(lang, 'btn_back_main'), callback_data: 'back_main' }]);

	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export async function renderFriendCardForTelegram(chatId, token, cardData, lang, msgId = null) {
	const f = cardData.friend;
	const inviteLabel = cardData.hasSentInvite ? t(lang, 'btn_invite_sent') : t(lang, 'btn_invite_chat');

	// 🎯 NEW: Account status line
	const accountStatusLine =
		f.accountStatus === 'guest'
			? `\n\n⚠️ <b>Account Type:</b> <code>Temporary Guest 👤</code>`
			: `\n\n🛡️ <b>Account Type:</b> <code>Verified Member 🤝</code>`;

	const { presenceLine } = await import('../core/friends.js');
	const where = cardData.presence ? `${cardData.presence.online ? '🟢' : '⚪'} ${presenceLine(cardData.presence, lang) || t(lang, 'friend_status_hidden')}\n\n` : '';
	const txt =
		where +
		t(lang, 'friend_card', {
			name: esc(f.name),
			karma: f.karma,
			tier_e: t(lang, f.tier.e),
			tier_name: t(lang, f.tier.name),
			matches: f.matches,
		}) + accountStatusLine;

	const buttons = [];

	if (!cardData.blockedConflict) {
		const label = cardData.presence?.online ? `💬 ${t(lang, 'btn_friend_chat', { name: f.name })}` : inviteLabel;
		buttons.push([{ text: label, callback_data: cardData.hasSentInvite && !cardData.presence?.online ? 'noop' : `friend_chat_${f.id}` }]);
	}
	buttons.push([{ text: t(lang, 'btn_view_profile'), callback_data: `social_view_profile_${f.id}` }]);

	const actionRow = [];
	actionRow.push({ text: t(lang, 'btn_remove_friend'), callback_data: `friend_rm_${f.id}` });
	actionRow.push({
		text: cardData.blocked ? '🔊 Unblock' : '🚫 Block',
		callback_data: cardData.blocked ? `unblock_${f.id}` : `block_${f.id}`,
	});
	buttons.push(actionRow);

	buttons.push([
		{ text: t(lang, 'btn_back_shoutouts'), callback_data: 'shout_board_0' },
		{ text: t(lang, 'btn_back_list'), callback_data: 'view_friends' },
	]);

	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export async function renderBlockListForTelegram(chatId, token, listData, lang, msgId = null) {
	let txt = t(lang, 'blocks_title');
	const buttons = [];

	listData.blocked.forEach((b) => {
		buttons.push([
			{
				text: t(lang, 'btn_unblock_user', { name: b.name }),
				callback_data: `unblock_${b.alias}`,
			},
		]);
	});

	buttons.push([{ text: t(lang, 'btn_back_list'), callback_data: 'view_friends' }]);
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export async function renderReferralMenuForTelegram(chatId, token, refData, lang, msgId = null) {
	let txt = t(lang, 'referral_title', {
		reward: refData.dynamicReward,
		code: refData.referralCode,
		link: refData.link,
		total: refData.totalReferrals,
	});

	if (refData.isFemale) {
		const campaignNote =
			t(lang, 'msg_ref_campaign_female_note') === 'msg_ref_campaign_female_note'
				? `\n\n🌸 <b>Special Campaign:</b> You earn <b>${coinRule('referral_women')} 🪙</b> for inviting another woman, and <b>${coinRule('referral')} 🪙</b> for inviting a man!`
				: t(lang, 'msg_ref_campaign_female_note');
		txt += campaignNote;
	} else {
		const campaignNote =
			t(lang, 'msg_ref_campaign_normal_note') === 'msg_ref_campaign_normal_note'
				? `\n\n🎁 <b>Campaign Bonus:</b> Earn <b>${coinRule('referral')} 🪙</b> for every friend you invite!`
				: t(lang, 'msg_ref_campaign_normal_note');
		txt += campaignNote;
	}

	const shareText = t(lang, 'referral_share_text');
	const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(refData.link)}&text=${encodeURIComponent(shareText)}`;

	const buttons = [
		[{ text: t(lang, 'btn_share_friends'), url: shareUrl }],
		[{ text: t(lang, 'btn_back_main'), callback_data: 'back_main' }],
	];

	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export async function renderAchievementsForTelegram(chatId, token, achData, lang, msgId = null) {
	let txt = t(lang, 'achievements_title');
	const checkIcon = t(lang, 'icon_check');
	const lockIcon = t(lang, 'icon_lock');

	achData.achievements.forEach((a) => {
		const statusIcon = a.unlocked ? checkIcon : lockIcon;
		const rewardTxt = !a.unlocked ? t(lang, 'achievements_reward', { reward: a.reward }) : '';
		const achIcon = t(lang, `icon_ach_${a.key}`);

		txt += `${statusIcon} ${achIcon} <b>${a.name}</b> — <i>${a.desc}</i>${rewardTxt}\n`;
	});

	txt += t(lang, 'achievements_stat', { got: achData.unlockedCount, total: achData.totalCount });

	const buttons = [[{ text: t(lang, 'btn_back_main'), callback_data: 'back_main' }]];
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export async function renderPartyInviteMenuForTelegram(chatId, token, inviteData, lang, msgId = null) {
	if (inviteData.eligibleFriends.length === 0) {
		const txtNone = inviteData.isNsfwParty ? t(lang, 'err_no_nsfw_friends_eligible') : t(lang, 'err_no_friends_to_invite');
		return sendMenuOrEdit(
			chatId,
			`${t(lang, 'icon_cross')} ${txtNone}`,
			[[{ text: t(lang, 'btn_back_chat'), callback_data: 'group_who' }]],
			token,
			msgId,
			'HTML',
		);
	}

	let txt = inviteData.isNsfwParty ? t(lang, 'party_invite_title_nsfw') : t(lang, 'party_invite_title_sfw');
	const buttons = [];

	const inviteAllLabel = inviteData.isNsfwParty ? t(lang, 'btn_invite_all_nsfw_eligible') : t(lang, 'btn_invite_all_friends');
	buttons.push([{ text: inviteAllLabel, callback_data: 'party_invite_all' }]);

	const userIcon = t(lang, 'icon_user');
	inviteData.eligibleFriends.forEach((fObj) => {
		buttons.push([{ text: `${userIcon} ${fObj.name}`, callback_data: `party_invite_one_${fObj.id}` }]);
	});

	buttons.push([{ text: t(lang, 'btn_back_chat'), callback_data: 'group_who' }]);
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export async function renderGroupInviteMenuForTelegram(chatId, token, inviteData, lang, msgId = null) {
	const { sendMenuOrEdit, sendMessageHTML } = await import('../lib/telegram.js');

	if (inviteData.error === 'room_full') {
		const text = `❌ <b>${t(lang, 'err_room_full_cannot_invite', { default: 'This room is already full! You cannot invite any more friends.' })}</b>`;
		const buttons = [[{ text: t(lang, 'btn_back_chat'), callback_data: 'group_who' }]];
		return sendMenuOrEdit(chatId, text, buttons, token, msgId, 'HTML');
	}

	if (inviteData.error === 'no_friends') {
		return sendMessageHTML(chatId, t(lang, 'err_no_friends_to_invite'), token);
	}

	if (inviteData.error === 'no_eligible_friends') {
		const errorKey = inviteData.rosterCount > 1 ? 'err_all_friends_already_here' : 'err_no_eligible_friends';
		return sendMessageHTML(chatId, t(lang, errorKey), token);
	}

	let txt = inviteData.isNsfwRoom ? t(lang, 'group_invite_title_nsfw') : t(lang, 'group_invite_title_sfw');
	const buttons = [];
	const checkIcon = t(lang, 'icon_check') + ' ';
	const userIcon = t(lang, 'icon_user') + ' ';

	inviteData.friends.forEach((item, index) => {
		const statusIcon = item.hasBeenInvited ? checkIcon : userIcon;
		const callbackData = item.hasBeenInvited ? 'noop' : `group_summon_one_${item.botId}`;

		buttons.push([
			{
				text: `${statusIcon}${item.name}`,
				callback_data: callbackData,
			},
		]);
	});

	// NAVIGATION
	const navRow = [];
	if (inviteData.currPage > 1) {
		navRow.push({ text: t(lang, 'icon_prev'), callback_data: `group_invite_friends_page_${inviteData.currPage - 1}` });
	}
	if (inviteData.currPage < inviteData.totalPages) {
		navRow.push({ text: t(lang, 'icon_next'), callback_data: `group_invite_friends_page_${inviteData.currPage + 1}` });
	}
	if (navRow.length > 0) buttons.push(navRow);

	buttons.push([{ text: t(lang, 'btn_back_chat'), callback_data: 'group_who' }]);
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

// ============================================================
// 📢 PRESERVED ENTRY-APIS (TELEGRAM EXPORTS)
// ============================================================

export async function sendFriendsMenu(chatId, user, env, token, msgId = null, page = 1) {
	const lang = user.profile.botLang || 'en';
	const data = await getFriendsMenuData(env, user, lang, page);
	return await renderFriendsMenuForTelegram(chatId, token, data, lang, msgId);
}

export async function sendFriendCard(chatId, targetId, env, token, msgId = null) {
	const me = await getUser(env, chatId);
	const lang = me?.profile?.botLang || 'en';
	const data = await getFriendCardData(env, me, targetId, lang);

	if (!data) return sendFriendsMenu(chatId, me, env, token, msgId);
	return await renderFriendCardForTelegram(chatId, token, data, lang, msgId);
}

export async function sendBlockList(chatId, user, env, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const data = await getBlockListData(env, user, lang);
	return await renderBlockListForTelegram(chatId, token, data, lang, msgId);
}

export async function sendReferralMenu(chatId, user, env, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const data = await getReferralMenuData(env, user);
	return await renderReferralMenuForTelegram(chatId, token, data, lang, msgId);
}

export async function sendAchievements(chatId, user, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const data = await getAchievementsData(user, lang);
	return await renderAchievementsForTelegram(chatId, token, data, lang, msgId);
}

export async function sendHelp(chatId, user, token, msgId = null) {
	const lang = user?.profile?.botLang || 'en';
	const { brand } = await import('../config/brand.js');
	const { inNetwork } = await import('../platform/federation/network.js');
	const link = (text) => `\n\n🌐 <i>${text}</i>`;
	const network = !brand().custom ? '' : inNetwork(globalThis.env) ? link('Part of the <a href="https://puretalk.chat">PureTalk network</a>') : link('Made with <a href="https://puretalk.chat">PureTalk</a>');
	const data = { text: t(lang, 'help_text') + network };
	return await renderHelpForTelegram(chatId, token, data, lang, msgId);
}

export async function renderHelpForTelegram(chatId, token, helpData, lang, msgId = null) {
	const buttons = [
		[
			{ text: t(lang, 'btn_back_main'), callback_data: 'back_main' },
			{ text: t(lang, 'btn_contact_admin'), callback_data: 'contact_admin' },
		],
	];
	return sendMenuOrEdit(chatId, helpData.text, buttons, token, msgId, 'HTML');
}

export async function sendPartyInviteMenu(chatId, user, env, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const data = await getPartyInviteMenuData(env, user, lang);
	return await renderPartyInviteMenuForTelegram(chatId, token, data, lang, msgId);
}

export async function sendGroupInviteMenu(chatId, user, env, token, msgId = null, page = 1) {
	const lang = user.profile.botLang || 'en';
	const data = await getGroupInviteMenuData(env, user, lang, page);
	return await renderGroupInviteMenuForTelegram(chatId, token, data, lang, msgId);
}
