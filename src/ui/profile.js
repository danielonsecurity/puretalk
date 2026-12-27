// src/ui/profile.js
import { GENDERS, MOODS, ALL_INTERESTS, BOUNDARY_PAIRS, MIN_AGE, MAX_AGE } from '../config/constants.js';
import { ALL_LANGUAGES, getLangId } from '../config/geo.js';
import { sendMenuOrEdit, sendMessage, escapeMd } from '../lib/telegram.js';
import { getKarmaTier, displayName, saveUser, calculateTrustScore } from '../core/user.js';
import { sendListMenu, sendRadioMenu } from './menus.js';
import { t } from '../config/locales.js';
import { nsfwAllowed } from '../config/instance.js';
import { getAccountAge, esc } from '../lib/utils.js';
import { getMeta } from '../core/groups.js';
import { getUser, getRoomRoster } from '../lib/db.js';
import { GIFTS } from '../config/shop.js';

// ============================================================
// 🎯 AGNOSTIC DATA MODELS
// ============================================================

export async function getProfileData(env, user, lang) {
	const trustScore = calculateTrustScore(user);
	const tier = getKarmaTier(user);
	const nameWithBadge = displayName(user, lang);

	const cleanLangs = (user.profile.languages || []).map((l) => {
		const cleanCode = l.length > 2 ? getLangId(l) : l;
		return t(lang, `lang_${cleanCode}`);
	});

	const accountAge = getAccountAge(user.createdAt, lang);

	let session = null;
	if (user.state === 'in_group' && user.groupId) {
		const meta = await getMeta(env, user.groupId);
		const roster = await getRoomRoster(env, user.groupId);
		const topic =
			meta.topic?.startsWith('ib_') || meta.topic?.startsWith('lobby_name_') ? t(lang, meta.topic) : meta.topic || t(lang, 'label_none');
		const typeLabel = meta.type === 'nsfw' ? t(lang, 'label_nsfw') : t(lang, 'label_sfw');

		session = {
			type: 'group',
			typeLabel,
			topic,
			count: roster.length,
			max: user.groupId.includes('global') ? 100 : 5,
		};
	} else if (user.state === 'in_1v1' && user.partnerId) {
		const p = await getUser(env, user.partnerId);
		session = {
			type: '1v1',
			partnerName: p ? displayName(p, lang) : t(lang, 'identity_anon'),
		};
	}

	const now = Date.now();
	const hasGhostAccess = user.wallet?.isPremium || (user.ghostUntil && user.ghostUntil > now);
	let ghostStatus = null;

	if (hasGhostAccess) {
		let timeStr = 'Unlimited 🌟';
		if (!user.wallet?.isPremium && user.ghostUntil) {
			const diffMs = user.ghostUntil - now;
			const hours = Math.floor(diffMs / 3600000);
			const mins = Math.ceil((diffMs % 3600000) / 60000);
			timeStr = hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;
		}
		ghostStatus = {
			enabled: !!user.ghostEnabled,
			timeLeft: timeStr,
		};
	}

	const received = user.receivedGifts || {};
	const giftsList = GIFTS.map((g) => {
		const count = received[g.id] || 0;
		return count > 0 ? { id: g.id, name: t(lang, g.name) || g.id, emoji: t(lang, `icon_gift_${g.id}`) || '🎁', count } : null;
	}).filter(Boolean);

	return {
		user: {
			id: user.id,
			name: nameWithBadge,
			isPremium: !!user.wallet?.isPremium,
			age: user.profile.age,
			genderLabel: t(lang, `gender_${user.profile.gender || 'a'}`),
			gender: user.profile.gender || 'a',
			bio: user.profile.bio,
			moodLabel: t(lang, `mood_${user.profile.mood || 'chill'}`),
			mood: user.profile.mood || 'chill',
			country: user.profile.country,
			interests: user.profile.interests || [],
			languages: cleanLangs,
			nsfwEnabled: !!user.profile.nsfwEnabled,
			friendAlerts: user.friendAlerts !== false,
			hidePresence: !!user.hidePresence,
			trustScore,
			karmaTier: tier,
			accountAge,
			appLang: t(lang, `lang_${user.profile.botLang || 'en'}`),
			prefStr: user.profile.genderPref?.length ? user.profile.genderPref.map((id) => t(lang, `gender_${id}`)).join(', ') : t(lang, 'none'),
			ageMin: user.profile.ageMin,
			ageMax: user.profile.ageMax,
			accountStatus: user.account_status || 'registered', // 🎯 NEW: Collect guest state
		},
		session,
		ghostStatus,
		gifts: giftsList,
	};
}

export function getProfileTitlesData(user, lang) {
	const titles = user.titles || [];
	const items = titles.map((tName) => {
		return {
			key: tName,
			label: t(lang, tName),
			active: user.activeTitle === tName,
		};
	});
	return {
		items,
		hasActiveTitle: !!user.activeTitle,
	};
}

// ============================================================
// 📢 TELEGRAM ADAPTER RENDERERS
// ============================================================

export async function renderProfileMenuForTelegram(chatId, token, profileData, lang, user, msgId = null) {
	let sessionHeader = '';
	if (profileData.session) {
		if (profileData.session.type === 'group') {
			sessionHeader =
				t(lang, 'status_group', {
					type: profileData.session.typeLabel,
					topic: esc(profileData.session.topic),
					count: profileData.session.count,
					max: profileData.session.max,
				}) + '\n\n';
		} else if (profileData.session.type === '1v1') {
			sessionHeader = t(lang, 'status_1v1', { name: esc(profileData.session.partnerName) }) + '\n\n';
		}
	}

	let nameWithBadge = profileData.user.name;
	if (profileData.user.isPremium) {
		nameWithBadge = `<b><u>${nameWithBadge}</u></b>`;
	}

	const ints = profileData.user.interests.length ? profileData.user.interests.map((i) => t(lang, `int_${i}`)).join(', ') : t(lang, 'none');
	const processedLangs = profileData.user.languages.length ? profileData.user.languages.join(', ') : t(lang, 'none');
	const bnds = formatBoundaries(user, lang);

	let ghostStatusLine = '';
	if (profileData.ghostStatus) {
		const statusText = profileData.ghostStatus.enabled ? '🟢 Enabled' : '🔴 Disabled';
		ghostStatusLine = `\n👻 <b>Ghost Mode:</b> ${statusText} (Time left: <b>${profileData.ghostStatus.timeLeft}</b>)\n`;
	}

	let giftShowcase = '';
	if (profileData.gifts.length === 0) {
		giftShowcase = `\n🎁 <b>Received Gifts:</b> None yet\n`;
	} else {
		const lines = profileData.gifts.map((g, i) => {
			const joint = i === profileData.gifts.length - 1 ? '└' : '├';
			return `  ${joint} ${g.emoji} ${g.name}: <b>${g.count}</b>`;
		});
		giftShowcase = `\n🎁 <b>Received Gifts:</b>\n${lines.join('\n')}\n`;
	}

	// 🎯 NEW: Interactive Account Status indicator and clearance warning [3]
	const accountStatusLine =
		profileData.user.accountStatus === 'guest'
			? `\n⚠️ <b>Account Type:</b> <code>Temporary Guest Account 👤</code>\n<i>(Warning: Cookies clearance or device swapping will delete this profile)</i>\n`
			: `\n🛡️ <b>Account Type:</b> <code>Verified Registered Member 🤝</code>\n`;

	const txt =
		sessionHeader +
		t(lang, 'prof_header', {
			v: profileData.user.isPremium ? t(lang, 'icon_premium') : '',
			name: esc(nameWithBadge),
			country: profileData.user.country || t(lang, 'hidden'),
			accountAge: profileData.user.accountAge,
			botLang: profileData.user.appLang,
			langs: processedLangs,
			age: profileData.user.age,
			gender: profileData.user.genderLabel,
			bio: profileData.user.bio ? esc(profileData.user.bio) : t(lang, 'empty_bio'),
			mood: profileData.user.moodLabel,
			ints,
			bnds,
			nsfw: profileData.user.nsfwEnabled ? t(lang, 'prof_nsfw_on') : t(lang, 'prof_nsfw_off'),
			matches: user.stats.matches,
			karma: profileData.user.trustScore ?? t(lang, 'label_none'),
			tier_e: t(lang, profileData.user.karmaTier.e),
			tier_name: t(lang, profileData.user.karmaTier.name),
			prefStr: profileData.user.prefStr,
			ageMin: profileData.user.ageMin,
			ageMax: profileData.user.ageMax,
		}) +
		ghostStatusLine +
		accountStatusLine +
		giftShowcase;

	const buttons = [
		[
			{ text: t(lang, 'btn_prof_nick'), callback_data: 'edit_nickname' },
			{ text: t(lang, 'btn_prof_bio'), callback_data: 'edit_bio' },
		],
		[
			{ text: t(lang, 'btn_prof_country'), callback_data: 'edit_country' },
			{ text: t(lang, 'btn_prof_botlang'), callback_data: 'view_botlang' },
		],
		[
			{ text: t(lang, 'btn_prof_langs'), callback_data: 'view_languages' },
			{ text: t(lang, 'btn_prof_gender'), callback_data: 'edit_gender' },
		],
		[
			{ text: t(lang, 'btn_prof_age'), callback_data: 'edit_age' },
			{ text: t(lang, 'btn_prof_mood'), callback_data: 'view_mood' },
		],
		[
			{ text: t(lang, 'btn_prof_ints'), callback_data: 'view_interests' },
			{ text: t(lang, 'btn_prof_filters'), callback_data: 'view_filters' },
		],
		[
			{ text: t(lang, 'btn_prof_bnds'), callback_data: 'view_boundaries' },
			{ text: t(lang, 'btn_prof_badges'), callback_data: 'view_titles' },
		],
		...(nsfwAllowed() ? [[{ text: profileData.user.nsfwEnabled ? t(lang, 'btn_prof_nsfw_on') : t(lang, 'btn_prof_nsfw_off'), callback_data: 'toggle_nsfw' }]] : []),
		[
			{ text: profileData.user.friendAlerts ? t(lang, 'btn_friend_alerts_on') : t(lang, 'btn_friend_alerts_off'), callback_data: 'toggle_friend_alerts' },
			{ text: profileData.user.hidePresence ? t(lang, 'btn_presence_hidden') : t(lang, 'btn_presence_shown'), callback_data: 'toggle_hide_presence' },
		],
		[{ text: t(lang, 'btn_del_account'), callback_data: 'edit_delete_me' }],
		[{ text: t(lang, 'btn_back_main'), callback_data: 'back_main' }],
	];

	if (profileData.ghostStatus) {
		buttons.splice(6, 0, [
			{ text: profileData.ghostStatus.enabled ? '👻 Disable Ghost Mode' : '👻 Enable Ghost Mode', callback_data: 'toggle_ghost' },
		]);
	}

	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export async function renderTitlesMenuForTelegram(chatId, token, titlesData, lang, msgId = null) {
	const checkIcon = t(lang, 'icon_check');
	let txt = t(lang, 'menu_titles_text');

	if (titlesData.items.length === 0) {
		txt += t(lang, 'menu_titles_empty');
	}

	const buttons = [];

	if (titlesData.hasActiveTitle) {
		buttons.push([{ text: t(lang, 'btn_unequip'), callback_data: 'equip_none' }]);
	}

	titlesData.items.forEach((item, index) => {
		buttons.push([{ text: `${item.active ? checkIcon : ''}${item.label}`, callback_data: `equip_title_${index}` }]);
	});

	buttons.push([{ text: t(lang, 'btn_back_prof'), callback_data: 'view_profile' }]);
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

// ============================================================
// 📢 PRESERVED ENTRY-APIS (TELEGRAM EXPORTS)
// ============================================================

export async function sendProfile(chatId, user, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const env = globalThis.env;
	const data = await getProfileData(env, user, lang);
	return await renderProfileMenuForTelegram(chatId, token, data, lang, user, msgId);
}

export async function sendTitlesMenu(chatId, user, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const data = getProfileTitlesData(user, lang);
	return await renderTitlesMenuForTelegram(chatId, token, data, lang, msgId);
}

// Helpers
function formatBoundaries(user, lang) {
	const list = user.profile.boundaries || [];
	const cleanList = list.filter((b) => typeof b === 'string' && b.includes('_'));

	if (cleanList.length === 0) return t(lang, 'bnd_standard_sfw');

	return '• ' + cleanList.map((id) => t(lang, `bnd_${id}`)).join('\n• ');
}

export function formatReceivedGifts(user, lang) {
	const received = user.receivedGifts || {};
	const lines = [];

	for (const g of GIFTS) {
		const count = received[g.id] || 0;
		if (count > 0) {
			const emoji = t(lang, `icon_gift_${g.id}`) || '🎁';
			const name = t(lang, g.name) || g.id;
			lines.push(`  ├ ${emoji} ${name}: <b>${count}</b>`);
		}
	}

	if (lines.length === 0) {
		return `\n🎁 <b>Received Gifts:</b> None yet\n`;
	}

	lines[lines.length - 1] = lines[lines.length - 1].replace('├', '└');
	return `\n🎁 <b>Received Gifts:</b>\n${lines.join('\n')}\n`;
}

// Legacy menus routing fallback
export async function sendBoundariesMenu(chatId, user, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const isNsfw = user.profile.nsfwEnabled;
	const checkIcon = t(lang, 'icon_check');
	const buttons = [];

	BOUNDARY_PAIRS.forEach((pairObj) => {
		if (!pairObj.nsfw || isNsfw) {
			const row = [0, 1].map((idx) => {
				const id = `${pairObj.id}_${idx}`;
				const isSel = (user.profile.boundaries || []).includes(id);
				return {
					text: `${isSel ? checkIcon : ''}${t(lang, `bnd_${id}`)}`,
					callback_data: `bnd_${pairObj.id}_${idx}`,
				};
			});
			buttons.push(row);
		}
	});

	buttons.push([{ text: t(lang, 'btn_back_prof'), callback_data: 'view_profile' }]);
	const nsfw_hidden = isNsfw ? '' : t(lang, 'menu_bnds_nsfw_hidden');
	const txt = t(lang, 'menu_bnds_text', { nsfw_hidden });
	await sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export async function sendBotLangMenu(chatId, user, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const labels = ALL_LANGUAGES.map((l) => t(lang, `lang_${l.id}`));
	const ids = ALL_LANGUAGES.map((l) => l.id);
	await sendRadioMenu(chatId, t(lang, 'menu_botlang_text'), ids, user.profile.botLang, 'blang', token, msgId, 2, lang, labels);
}

export async function sendLanguageMenu(chatId, user, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const labels = ALL_LANGUAGES.map((l) => t(lang, `lang_${l.id}`));
	const ids = ALL_LANGUAGES.map((l) => l.id);
	await sendListMenu(chatId, t(lang, 'menu_langs_text'), ids, user.profile.languages || [], 'lang', token, msgId, 2, lang, labels);
}

export async function sendInterestsMenu(chatId, user, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const labels = ALL_INTERESTS.map((id) => t(lang, `int_${id}`));
	await sendListMenu(chatId, t(lang, 'menu_ints_text'), ALL_INTERESTS, user.profile.interests || [], 'int', token, msgId, 2, lang, labels);
}

export async function sendMoodMenu(chatId, user, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const labels = MOODS.map((id) => t(lang, `mood_${id}`));
	await sendRadioMenu(chatId, t(lang, 'menu_mood_text'), MOODS, user.profile.mood, 'moodset', token, msgId, 2, lang, labels);
}

export async function sendFiltersMenu(chatId, user, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const prefStr = user.profile.genderPref?.length
		? user.profile.genderPref.map((id) => t(lang, `gender_${id}`)).join(', ')
		: t(lang, 'none');

	const txt = t(lang, 'menu_filters_text', { prefStr, ageMin: user.profile.ageMin, ageMax: user.profile.ageMax });

	const buttons = [
		[{ text: t(lang, 'btn_filter_gender'), callback_data: 'edit_pref' }],
		[
			{ text: t(lang, 'btn_filter_min'), callback_data: 'edit_age_min' },
			{ text: t(lang, 'btn_filter_max'), callback_data: 'edit_age_max' },
		],
		[{ text: t(lang, 'btn_back_prof'), callback_data: 'view_profile' }],
	];
	await sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export async function sendGenderMenu(chatId, user, token, msgId = null) {
	const lang = user?.profile?.botLang || 'en';
	const buttons = GENDERS.map((id) => [{ text: t(lang, `gender_${id}`), callback_data: `setg_${id}` }]);
	buttons.push([{ text: t(lang, 'btn_back_prof'), callback_data: 'view_profile' }]);
	await sendMenuOrEdit(chatId, t(lang, 'menu_gender_text'), buttons, token, msgId, 'HTML');
}

export async function sendPrefMenu(chatId, user, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const pref = user.profile.genderPref || [];
	const checkIcon = t(lang, 'icon_check');

	const buttons = GENDERS.map((id) => [
		{ text: `${pref.includes(id) ? checkIcon : ''}${t(lang, `gender_${id}`)}`, callback_data: `setp_${id}` },
	]);
	buttons.push([{ text: t(lang, 'btn_back_filters'), callback_data: 'view_filters' }]);

	const txt = t(lang, 'menu_pref_text');
	await sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export async function sendOnboardingPrefMenu(chatId, user, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const pref = user.profile.genderPref || ['m', 'w', 'd', 'a'];
	const checkIcon = t(lang, 'icon_check');

	const buttons = GENDERS.map((id) => {
		const isSel = pref.includes(id);
		const label = t(lang, `gender_${id}`);
		return [
			{
				text: `${isSel ? checkIcon : ''}${label}`,
				callback_data: `ob_pref_toggle_${id}`,
			},
		];
	});

	buttons.push([{ text: t(lang, 'btn_done'), callback_data: 'ob_pref_done' }]);

	const txt = t(lang, 'menu_ob_pref_text');
	await sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

// ============================================================
// PROMPTS
// ============================================================
export async function promptForNickname(chatId, user, env, token) {
	const lang = user.profile.botLang || 'en';
	user.awaitingInput = 'nickname';
	user.awaitingInputTs = Date.now();
	await saveUser(env, chatId, user);
	await sendMessage(chatId, t(lang, 'prompt_nick'), token);
}
export async function promptForBio(chatId, user, env, token) {
	const lang = user.profile.botLang || 'en';
	user.awaitingInput = 'bio';
	user.awaitingInputTs = Date.now();
	await saveUser(env, chatId, user);
	await sendMessage(chatId, t(lang, 'prompt_bio'), token);
}
export async function promptForCountry(chatId, user, env, token) {
	const lang = user.profile.botLang || 'en';
	user.awaitingInput = 'country';
	user.awaitingInputTs = Date.now();
	await saveUser(env, chatId, user);
	await sendMessage(chatId, t(lang, 'prompt_country'), token);
}
export async function promptForAgeMin(chatId, user, env, token) {
	const lang = user.profile.botLang || 'en';
	user.awaitingInput = 'age_min';
	user.awaitingInputTs = Date.now();
	await saveUser(env, chatId, user);
	await sendMessage(chatId, t(lang, 'prompt_age_min'), token);
}
export async function promptForAgeMax(chatId, user, env, token) {
	const lang = user.profile.botLang || 'en';
	user.awaitingInput = 'age_max';
	user.awaitingInputTs = Date.now();
	await saveUser(env, chatId, user);
	await sendMessage(chatId, t(lang, 'prompt_age_max'), token);
}
export async function promptForAge(chatId, user, env, token) {
	const lang = user.profile.botLang || 'en';
	user.awaitingInput = 'age';
	user.awaitingInputTs = Date.now();
	await saveUser(env, chatId, user);
	await sendMessage(chatId, t(lang, 'prompt_age', { min: MIN_AGE, max: MAX_AGE }), token);
}
