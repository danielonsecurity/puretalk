// src/handlers/callbacks/profile.js
import { BOUNDARY_PAIRS } from '../../config/constants.js';
import { saveUser } from '../../core/user.js';
import { getUser } from '../../lib/db.js';
import {
	sendProfile,
	sendFiltersMenu,
	sendLanguageMenu,
	sendBotLangMenu,
	sendMoodMenu,
	sendInterestsMenu,
	sendBoundariesMenu,
	sendGenderMenu,
	sendPrefMenu,
	promptForCountry,
	promptForBio,
	promptForAge,
	promptForNickname,
	promptForAgeMin,
	promptForAgeMax,
	sendTitlesMenu,
} from '../../ui/profile.js';
import { answerCallback } from '../../lib/telegram.js';
import { t } from '../../config/locales.js';

export async function handleProfileCallbacks({ env, user, data, chatId, token, msgId, cb, ctx }) {
	const lang = user.profile.botLang || 'English 🇬🇧';

	// --- 1. NSFW TOGGLE ---
	if (data === 'toggle_nsfw') {
		const { nsfwAllowed } = await import('../../config/instance.js');
		if (!nsfwAllowed()) return answerCallback(cb.id, token, '🟢 This server is SFW only.', true);
		const age = parseInt(user.profile.age, 10);
		if (isNaN(age) || age < 18) {
			return answerCallback(cb.id, token, t(lang, 'msg_nsfw_err_age'), true);
		}

		user.profile.nsfwEnabled = !user.profile.nsfwEnabled;

		const newBoundaries = [];
		BOUNDARY_PAIRS.forEach((pair) => {
			if (user.profile.nsfwEnabled) {
				newBoundaries.push(`${pair.id}_1`);
			} else {
				newBoundaries.push(`${pair.id}_0`);
			}
		});
		user.profile.boundaries = newBoundaries;

		await saveUser(env, chatId, user);

		const toastKey = user.profile.nsfwEnabled ? 'msg_nsfw_enabled_toast' : 'msg_nsfw_disabled_toast';
		await answerCallback(cb.id, token, t(lang, toastKey));

		return sendProfile(chatId, user, token, msgId);
	}

	// --- DELETE MY ACCOUNT ---
	if (data === 'edit_delete_me' || data === 'edit_delete_me_yes') {
		const { sendMenu, sendMessageHTML } = await import('../../lib/telegram.js');
		const { deletionProblem, deleteAccount } = await import('../../core/delete-account.js');
		await answerCallback(cb.id, token).catch(() => {});
		const problem = await deletionProblem(env, user.id);
		if (problem) return sendMessageHTML(chatId, t(lang, `del_err_${problem}`), token);
		// On the web, an account with a password is deleted from the settings, which ask for it.
		const row = await env.DB.prepare('SELECT password_hash FROM users WHERE id = ?').bind(user.id).first();
		if (row.password_hash && cb._transport === 'web') return sendMessageHTML(chatId, t(lang, 'del_use_settings'), token);
		if (data === 'edit_delete_me') {
			return sendMenu(chatId, t(lang, 'del_ask'), [[{ text: t(lang, 'btn_del_yes'), callback_data: 'edit_delete_me_yes' }], [{ text: t(lang, 'btn_del_no'), callback_data: 'view_profile' }]], token, 'HTML');
		}
		await sendMessageHTML(chatId, t(lang, 'del_done'), token).catch(() => {});
		return deleteAccount(env, user.id);
	}

	// --- 2. LIST/RADIO SELECTIONS (ID-based) ---

	// App Language
	if (data.startsWith('blang_')) {
		const langName = data.split('_')[1];
		user.profile.botLang = langName;
		await saveUser(env, chatId, user);
		return sendBotLangMenu(chatId, user, token, msgId);
	}

	// Spoken Languages
	if (data.startsWith('lang_')) {
		const langName = data.split('_')[1];
		user.profile.languages = (user.profile.languages || []).includes(langName)
			? user.profile.languages.filter((l) => l !== langName)
			: [...(user.profile.languages || []), langName];
		await saveUser(env, chatId, user);
		return sendLanguageMenu(chatId, user, token, msgId);
	}

	// Interests
	if (data.startsWith('int_')) {
		const intId = data.split('_')[1];
		user.profile.interests = (user.profile.interests || []).includes(intId)
			? user.profile.interests.filter((i) => i !== intId)
			: [...(user.profile.interests || []), intId];
		await saveUser(env, chatId, user);
		return sendInterestsMenu(chatId, user, token, msgId);
	}

	// Moods
	if (data.startsWith('moodset_')) {
		const moodId = data.split('_')[1];
		user.profile.mood = moodId;
		await saveUser(env, chatId, user);
		return sendMoodMenu(chatId, user, token, msgId);
	}

	// Boundaries
	if (data.startsWith('bnd_')) {
		const parts = data.split('_');
		const groupId = parts[1];
		const index = parts[2];
		const selId = `${groupId}_${index}`;
		const oppId = `${groupId}_${index === '0' ? '1' : '0'}`;

		let current = (user.profile.boundaries || []).filter((b) => b !== oppId && b !== selId);
		current.push(selId);

		user.profile.boundaries = current;
		await saveUser(env, chatId, user);
		return sendBoundariesMenu(chatId, user, token, msgId);
	}

	// --- 3. DIRECT SETS (Gender & Preferences) ---
	if (data.startsWith('setg_')) {
		user.profile.gender = data.split('_')[1];
		await saveUser(env, chatId, user);
		const { checkProfileBonus } = await import('../../core/user.js');
		await checkProfileBonus(env, chatId, user, token);

		await answerCallback(cb.id, token, t(lang, 'msg_gender_updated_toast'));
		return sendProfile(chatId, user, token, msgId);
	}

	if (data.startsWith('setp_')) {
		const prefId = data.split('_')[1];
		user.profile.genderPref = (user.profile.genderPref || []).includes(prefId)
			? user.profile.genderPref.filter((p) => p !== prefId)
			: [...(user.profile.genderPref || []), prefId];
		await saveUser(env, chatId, user);
		return sendPrefMenu(chatId, user, token, msgId);
	}

	// --- 4. TRANSLATION & UTILITIES ---
	if (data.startsWith('ignore_lang_')) {
		const langToIgnore = data.replace('ignore_lang_', '');
		if (!user.profile.languages.includes(langToIgnore)) {
			user.profile.languages.push(langToIgnore);
		}
		await saveUser(env, chatId, user);
		await answerCallback(cb.id, token, t(lang, 'msg_lang_ignored', { lang: langToIgnore }));

		const { handleChatCallbacks } = await import('./chat.js');
		return handleChatCallbacks({ env, user, data: 'back_chat', chatId, token, msgId, cb, ctx });
	}

	if (data.startsWith('toggle_trans_')) {
		const targetBotId = data.replace('toggle_trans_', '');

		// 🎯 RESOLVE ALIAS: Translate the public alias (u_xxx) into the numeric Telegram ID first
		const { resolveTID } = await import('../../lib/db.js');
		const targetUserId = await resolveTID(env, targetBotId);

		if (!targetUserId) {
			return answerCallback(cb.id, token, t(lang, 'err_user_not_found'), true);
		}

		if (!user.noTransUsers) user.noTransUsers = [];

		let toastKey = '';
		if (user.noTransUsers.includes(targetUserId.toString())) {
			user.noTransUsers = user.noTransUsers.filter((id) => id.toString() !== targetUserId.toString());
			toastKey = 'msg_trans_enabled_toast';
		} else {
			user.noTransUsers.push(targetUserId.toString());
			toastKey = 'msg_trans_disabled_toast';
		}

		await saveUser(env, chatId, user);
		await answerCallback(cb.id, token, t(lang, toastKey));

		// FIXED: Context-aware rendering to update the correct interface in-place
		if (user.state === 'in_1v1') {
			const { sendMatchedCard } = await import('../../ui/chat.js');
			const partnerData = await getUser(env, targetUserId);
			return sendMatchedCard(chatId, user, partnerData, token, 'partner_info_title');
		} else {
			const { sendGroupMemberCard } = await import('../../ui/chat.js');
			return sendGroupMemberCard(chatId, targetUserId, env, token, msgId);
		}
	}

	if (data === 'toggle_ghost') {
		const now = Date.now();
		// 🎯 Validation Update: Allow free toggling for Premium users
		const hasAccess = user.wallet?.isPremium || (user.ghostUntil || 0) > now;
		if (!hasAccess) {
			return answerCallback(cb.id, token, '❌ You do not have an active Ghost Pass. Buy one in the shop!', true);
		}
		user.ghostEnabled = !user.ghostEnabled;
		await saveUser(env, chatId, user);

		const toast = user.ghostEnabled ? '👻 Ghost Mode enabled!' : '🔊 Ghost Mode disabled!';
		await answerCallback(cb.id, token, toast);
		return sendProfile(chatId, user, token, msgId);
	}

	// --- 5. NAVIGATION & PROMPTS ---
	if (data === 'view_profile') return sendProfile(chatId, user, token, msgId);
	if (data === 'view_botlang') return sendBotLangMenu(chatId, user, token, msgId);
	if (data === 'view_filters') return sendFiltersMenu(chatId, user, token, msgId);
	if (data === 'view_languages') return sendLanguageMenu(chatId, user, token, msgId);
	if (data === 'view_mood') return sendMoodMenu(chatId, user, token, msgId);
	if (data === 'view_interests') return sendInterestsMenu(chatId, user, token, msgId);
	if (data === 'view_boundaries') return sendBoundariesMenu(chatId, user, token, msgId);
	if (data === 'view_titles') return sendTitlesMenu(chatId, user, token, msgId);

	if (data === 'edit_country') return promptForCountry(chatId, user, env, token);
	if (data === 'edit_bio') return promptForBio(chatId, user, env, token);
	if (data === 'edit_age') return promptForAge(chatId, user, env, token);
	if (data === 'edit_nickname') return promptForNickname(chatId, user, env, token);
	if (data === 'edit_gender') return sendGenderMenu(chatId, user, token, msgId);
	if (data === 'edit_pref') return sendPrefMenu(chatId, user, token, msgId);
	if (data === 'edit_age_min') return promptForAgeMin(chatId, user, env, token);
	if (data === 'edit_age_max') return promptForAgeMax(chatId, user, env, token);
}
