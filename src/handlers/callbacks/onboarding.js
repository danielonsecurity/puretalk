// src/handlers/callbacks/onboarding.js

import { GENDERS, DEFAULT_BOUNDARIES, BOUNDARY_PAIRS } from '../../config/constants.js';
import { saveUser } from '../../core/user.js';
import { sendOnboardingPrefMenu } from '../../ui/profile.js';
import { sendMessageHTML, sendMenuOrEdit, answerCallback } from '../../lib/telegram.js';
import { t } from '../../config/locales.js';
import { SUPPORTED_LANGUAGES } from '../../config/geo.js';
import { esc } from '../../lib/utils.js';

import { coinRule } from '../../core/coin-rules.js';
import { logTransaction } from '../../lib/db.js';

export async function handleOnboardingCallbacks({ env, user, data, chatId, token, msgId, cb }) {
	const lang = user.profile.botLang || 'en';

	// 🎁 WELCOME STARTER CHEST RESOLUTION (Step 1)
	if (data === 'ob_claim_chest') {
		const { trackEconomy } = await import('../../lib/db.js');

		// Only once, however often the button is pressed.
		if (user.wallet.welcomeClaimed || user.profile.setupCompleted) return answerCallback(cb?.id, token);
		const gift = coinRule('welcome');
		user.wallet.coins = (user.wallet.coins || 0) + gift;
		user.wallet.welcomeClaimed = true;
		user.state = 'onboarding_age';
		user.awaitingInput = 'ob_age';
		await saveUser(env, chatId, user);

		await trackEconomy(env, gift, 'faucet');
		await logTransaction(env, chatId, gift, 'welcome_bonus');

		await answerCallback(cb?.id, token, `🎉 Welcome Chest Opened! +${gift} 🪙 credited!`, true);

		return sendMenuOrEdit(chatId, t(user.profile.botLang, 'ob_age_prompt'), [], token, msgId, 'HTML');
	}

	if (data.startsWith('ob_lang_')) {
		const langId = data.split('_')[2];
		const langObj = SUPPORTED_LANGUAGES.find((l) => l.id === langId);
		if (langObj) {
			user.profile.botLang = langObj.id; // Save ID instead of label
			user.state = 'onboarding_age';
			user.awaitingInput = 'ob_age';
			await saveUser(env, chatId, user);
			return sendMenuOrEdit(chatId, t(user.profile.botLang, 'ob_age_prompt'), [], token, msgId, 'HTML');
		}
	}

	if (data === 'ob_nick_skip') {
		user.profile.nickname = 'identity_anon';
		await saveUser(env, chatId, user);

		const age = parseInt(user.profile.age, 10);
		if (age >= 18) {
			return (await import('../input.js')).triggerNsfwAsk(chatId, user, env, token, msgId);
		} else {
			const buttons = [[{ text: t(lang, 'btn_agree_rules'), callback_data: 'ob_rules_agree' }]];
			return sendMenuOrEdit(chatId, t(lang, 'ob_rules_text'), buttons, token, msgId, 'HTML');
		}
	}

	if (data === 'ob_nsfw_yes' || data === 'ob_nsfw_no') {
		const isNsfw = data === 'ob_nsfw_yes';
		user.profile.nsfwEnabled = isNsfw;

		// Set age range defaults based on NSFW state
		user.profile.ageMin = isNsfw ? 18 : 13;
		user.profile.ageMax = 99;

		// Align default boundaries with their SFW/NSFW selection
		user.profile.boundaries = BOUNDARY_PAIRS.map((p) => {
			if (p.nsfw) {
				return isNsfw ? `${p.id}_1` : `${p.id}_0`;
			}
			return `${p.id}_0`;
		});

		user.state = 'onboarding_rules';
		await saveUser(env, chatId, user);
		const buttons = [[{ text: t(lang, 'btn_agree_rules'), callback_data: 'ob_rules_agree' }]];
		return sendMenuOrEdit(chatId, t(lang, 'ob_rules_text'), buttons, token, msgId, 'HTML');
	}

	if (data === 'ob_rules_agree') {
		user.state = 'onboarding_gender';
		await saveUser(env, chatId, user);
		const buttons = GENDERS.map((g) => [{ text: t(lang, `gender_${g}`), callback_data: `ob_gender_${g}` }]);
		return sendMenuOrEdit(chatId, t(lang, 'ob_gender_warn'), buttons, token, msgId, 'HTML');
	}

	// 🏆 GENDER SELECTION & IMMEDIATE ONBOARDING COMPLETION (Step 3)
	if (data.startsWith('ob_gender_')) {
		const chosenGender = data.split('_')[2];
		user.profile.gender = chosenGender;
		user.profile.genderPref = ['m', 'w', 'd', 'a']; // Default to match all for fast matchmaking
		user.profile.setupCompleted = true;
		user.state = 'idle';

		// Query total registered users count dynamically from SQL
		const totalRow = await env.DB.prepare('SELECT COUNT(*) as count FROM users').first();
		const total = totalRow ? totalRow.count : 0;

		user.titles = [total <= 100 ? 'title_pioneer' : total <= 200 ? 'title_explorer' : total <= 500 ? 'title_voyager' : 'title_member'];
		user.activeTitle = user.titles[0];

		if (!user.wallet.welcomeClaimed) {
			user.wallet.coins = (user.wallet.coins || 0) + coinRule('welcome');
			await logTransaction(env, user.id || chatId, coinRule('welcome'), 'welcome_bonus');
			user.wallet.welcomeClaimed = true;
		}

		const payload = user.pendingPayload;
		user.pendingPayload = null;

		// Reward the inviter
		const { rewardInviter } = await import('../../core/user.js');
		await rewardInviter(env, user, token);

		await saveUser(env, chatId, user);

		// Admin Notification
		const adminId = env.ADMIN_ID?.toString();
		if (adminId) {
			const hasRealNick = user.profile?.nickname && user.profile.nickname !== 'identity_anon' && user.profile.nickname !== 'Anon';
			const name = hasRealNick ? user.profile.nickname : user.tempName || 'Anon';
			const genderLabel = (chosenGender || 'a').toUpperCase();
			const ageLabel = user.profile.age || '?';
			const nsfwLabel = user.profile.nsfwEnabled ? '🔞 NSFW' : '🟢 SFW';
			const langLabel = (user.profile.botLang || 'en').toUpperCase();

			const alertMsg =
				`🎉 <b>New User Onboarded!</b>\n` +
				`• Name: <b>${esc(name)}</b> (<code>${user.botId}</code>)\n` +
				`• TG ID: <code>${chatId}</code>\n` +
				`• Profile: [${nsfwLabel} | ${genderLabel} | ${ageLabel} | ${langLabel}]\n` +
				`• Command: <code>/admin user ${user.botId}</code>`;
			await sendMessageHTML(adminId, alertMsg, token).catch(() => {});
		}

		if (payload) {
			const { handleGroupPayload } = await import('../message.js');
			return handleGroupPayload(payload, chatId, user, env, token);
		}

		// Dispatch the Quick-Start Onboarding Guide
		return sendOnboardingIntro(chatId, user, token, msgId);
	}

	if (data.startsWith('ob_pref_toggle_')) {
		const gId = data.split('_')[3];
		user.profile.genderPref = (user.profile.genderPref || []).includes(gId)
			? user.profile.genderPref.filter((x) => x !== gId)
			: [...(user.profile.genderPref || []), gId];
		await saveUser(env, chatId, user);
		return sendOnboardingPrefMenu(chatId, user, token, msgId);
	}

	if (data === 'ob_pref_done') {
		user.profile.setupCompleted = true;
		user.state = 'idle';

		const totalRow = await env.DB.prepare('SELECT COUNT(*) as count FROM users').first();
		const total = totalRow ? totalRow.count : 0;

		user.titles = [total <= 100 ? 'title_pioneer' : total <= 200 ? 'title_explorer' : total <= 500 ? 'title_voyager' : 'title_member'];
		user.activeTitle = user.titles[0];

		if (!user.wallet.welcomeClaimed) {
			user.wallet.coins = (user.wallet.coins || 0) + coinRule('welcome');
			await logTransaction(env, user.id || chatId, coinRule('welcome'), 'welcome_bonus');
			user.wallet.welcomeClaimed = true;
		}

		const payload = user.pendingPayload;
		user.pendingPayload = null;

		const { rewardInviter } = await import('../../core/user.js');
		await rewardInviter(env, user, token);

		await saveUser(env, chatId, user);

		const adminId = env.ADMIN_ID?.toString();
		if (adminId) {
			const hasRealNick = user.profile?.nickname && user.profile.nickname !== 'identity_anon' && user.profile.nickname !== 'Anon';
			const name = hasRealNick ? user.profile.nickname : user.tempName || 'Anon';
			const genderLabel = (user.profile.gender || 'a').toUpperCase();
			const ageLabel = user.profile.age || '?';
			const nsfwLabel = user.profile.nsfwEnabled ? '🔞 NSFW' : '🟢 SFW';
			const langLabel = (user.profile.botLang || 'en').toUpperCase();

			const alertMsg =
				`🎉 <b>New User Onboarded!</b>\n` +
				`• Name: <b>${esc(name)}</b> (<code>${user.botId}</code>)\n` +
				`• TG ID: <code>${chatId}</code>\n` +
				`• Profile: [${nsfwLabel} | ${genderLabel} | ${ageLabel} | ${langLabel}]\n` +
				`• Command: <code>/admin user ${user.botId}</code>`;
			await sendMessageHTML(adminId, alertMsg, token).catch(() => {});
		}

		if (payload) {
			const { handleGroupPayload } = await import('../message.js');
			return handleGroupPayload(payload, chatId, user, env, token);
		}

		return sendOnboardingIntro(chatId, user, token, msgId);
	}

	if (data === 'skip_onboarding') {
		user.state = 'idle';
		user.profile.setupCompleted = true;
		user.profile.boundaries = [...DEFAULT_BOUNDARIES];
		user.profile.gender = 'a';
		user.profile.age = '?';
		user.profile.nsfwEnabled = false;
		user.profile.genderPref = ['m', 'w', 'd', 'a'];

		if (!user.wallet.welcomeClaimed) {
			user.wallet.coins = (user.wallet.coins || 0) + coinRule('welcome');
			await logTransaction(env, user.id || chatId, coinRule('welcome'), 'welcome_bonus');
			user.wallet.welcomeClaimed = true;
		}

		const { rewardInviter } = await import('../../core/user.js');
		await rewardInviter(env, user, token);

		await saveUser(env, chatId, user);

		const adminId = env.ADMIN_ID?.toString();
		if (adminId) {
			const alertMsg =
				`🎉 <b>New User Onboarded (Skipped)!</b>\n` +
				`• Name: <b>${esc(user.tempName || 'Anon')}</b> (<code>${user.botId}</code>)\n` +
				`• TG ID: <code>${chatId}</code>\n` +
				`• Profile: [🟢 SFW | A | ? | ${(user.profile.botLang || 'en').toUpperCase()}]\n` +
				`• Command: <code>/admin user ${user.botId}</code>`;
			await sendMessageHTML(adminId, alertMsg, token).catch(() => {});
		}

		return sendOnboardingIntro(chatId, user, token, msgId);
	}
}

/**
 * Renders the beautiful, context-aware onboarding quick-start guide.
 * Dynamically compiles active lobbies, parties, and clubs to show as instant shortcuts.
 */
async function sendOnboardingIntro(chatId, user, token, msgId = null) {
	const lang = user.profile?.botLang || 'en';
	const env = globalThis.env;

	const { getFilteredRoomCount } = await import('../../lib/db.js');
	const { PERMANENT_LOBBIES } = await import('../../config/lobbies.js');

	// Compile only active, accessible permanent lobbies (excluding jail)
	const visibleLobbies = PERMANENT_LOBBIES.filter((l) => {
		if (l.type === 'nsfw' && !user.profile.nsfwEnabled) return false;
		if (l.id === 'sfw_jail' || l.id === 'nsfw_jail') return false;
		return !l.canAccess || l.canAccess(user);
	});

	const lobbyData = [];
	for (const l of visibleLobbies) {
		const count = await getFilteredRoomCount(env, l.id);
		if (count > 0) {
			const shortName = t(lang, `${l.name_key}_short`);
			const displayName = shortName === `${l.name_key}_short` ? t(lang, l.name_key) : shortName;
			const lobbyKey = l.id.startsWith('lobby_') ? l.id : `lobby_${l.id}`;
			const emoji = t(lang, `icon_${lobbyKey}`) || '🛋️';
			lobbyData.push({ id: l.id, count, name: displayName, emoji });
		}
	}
	lobbyData.sort((a, b) => b.count - a.count);

	let activeLobbiesText = '';
	const lobbyButtons = [];

	if (lobbyData.length > 0) {
		activeLobbiesText += `🔥 <b>ACTIVE LOBBIES RIGHT NOW:</b>\n`;
		activeLobbiesText += `🏘️ <b>Lobbies:</b> ` + lobbyData.map((x) => `${x.emoji} ${x.name} (👥 ${x.count})`).join(', ') + `\n\n`;

		lobbyData.slice(0, 4).forEach((x) => {
			lobbyButtons.push({ text: `Join ${x.name} (${x.count})`, callback_data: `join_lobby_${x.id}` });
		});
	} else {
		const globalLoungeCount = await getFilteredRoomCount(env, 'global_sfw_lounge');
		activeLobbiesText += `🏘️ <b>Active Lounge:</b> Global Lounge (👥 ${globalLoungeCount} online)\n\n`;
		lobbyButtons.push({ text: `Join Global Lounge (${globalLoungeCount})`, callback_data: 'join_lobby_global_sfw_lounge' });
	}

	let txt =
		`🎉 <b>WELCOME TO PURETALK!</b> 🏆\n` +
		`You successfully opened your Welcome Chest and received <b>+${coinRule('welcome')} 🪙 PureCoins!</b>\n\n` +
		`To ensure you have the best possible experience, we highly recommend reading this quick-start guide:\n\n` +
		`👤 <b>1. Configure Your Profile (Highly Recommended)</b>\n` +
		`• Type <code>/profile</code> right now to customize your experience. We highly recommend <b>setting a unique nickname</b>, <b>verifying your country</b>, and <b>selecting your interests</b> (like <code>Gaming</code>, <code>Coding</code>, or <code>Music</code>) to unlock specialized matching lounges!\n\n` +
		`🔒 <b>2. Zero History Privacy</b>\n` +
		`• Conversations are private and ephemeral. When joining any group, you won't see messages sent before you entered. Simply say hello to start!\n\n` +
		`🎰 <b>3. The Arcade Casino & Games</b>\n` +
		`• Want to earn more coins? Access the **Arcade Casino** inside the Hub to play **multiple active standalone games** including <code>Blackjack</code>, <code>Slots</code>, <code>Dice</code>, <code>Darts</code>, and <code>Bowling</code>!\n\n` +
		`🛰️ <b>4. Critical Commands</b>\n` +
		`• <code>/who</code> — Inspects the profile cards, countries, and interests of the people currently in your chat.\n` +
		`• <code>/where</code> — Shows your active room, its topic, and rules.\n\n` +
		`──────────────────────\n` +
		activeLobbiesText +
		`<i>Choose where to jump in first:</i>`;

	const { chunkArray } = await import('../../lib/utils.js');
	const activeRows = chunkArray(lobbyButtons, 2);

	const label1v1 = t(lang, 'btn_start_1v1') === 'btn_start_1v1' ? 'Start 1-on-1 Chat' : t(lang, 'btn_start_1v1');
	const labelHub = t(lang, 'btn_hub') === 'btn_hub' ? 'Community Hub' : t(lang, 'btn_hub');

	const buttons = [
		[
			{ text: label1v1, callback_data: 'search_global' },
			{ text: labelHub, callback_data: 'start_group' },
		],
		...activeRows, // Dynamic live shortcut rows
		[
			{ text: '🌍 Configure Profile', callback_data: 'view_profile' },
			{ text: '📱 Open Main Menu', callback_data: 'back_main' },
		],
	];

	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}
