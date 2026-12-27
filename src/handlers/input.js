// src/handlers/input.js
import { sendMessageHTML, sendMenu } from '../lib/telegram.js';
import { getUser, saveUser, addInboxMessage, trackEconomy, getRoom, getRoomRoster, saveRoom, resolveIdentity } from '../lib/db.js'; // Relational D1 imports
import { showMainMenu } from '../ui/chat.js';
import { t } from '../config/locales.js';
import { MAX_NICKNAME_LEN, MAX_BIO_LEN, MIN_AGE, MAX_AGE } from '../config/constants.js';
import { esc, safeSlice } from '../lib/utils.js';

export async function triggerNsfwAsk(chatId, user, env, token, msgId = null) {
	const lang = user.profile.botLang || 'en';
	const { nsfwAllowed } = await import('../config/instance.js');
	if (!nsfwAllowed()) {
		// SFW-only instance: nothing to choose, straight to the rules.
		user.profile.nsfwEnabled = false;
		user.state = 'onboarding_rules';
		user.awaitingInput = null;
		await saveUser(env, chatId, user);
		const { sendMenuOrEdit } = await import('../lib/telegram.js');
		return sendMenuOrEdit(chatId, t(lang, 'ob_rules_text'), [[{ text: t(lang, 'btn_agree_rules'), callback_data: 'ob_rules_agree' }]], token, msgId, 'HTML');
	}
	user.state = 'onboarding_nsfw';
	user.awaitingInput = null;
	await saveUser(env, chatId, user);

	let promptText = t(lang, 'ob_nsfw_ask');

	// 🎯 SAFETY FALLBACK: Use a detailed, warning-heavy prompt if local translations are basic or missing
	if (promptText === 'ob_nsfw_ask' || promptText.length < 40) {
		promptText =
			`⚠️ <b>SAFETY FILTER PREFERENCE</b>\n` +
			`──────────────────────\n` +
			`Since you are over 18, you have the option to enable or disable the adult safety filter.\n\n` +
			`🔞 <b>NSFW Mode (Adults Only):</b>\n` +
			`• You will be matched with other adults for explicit, unmoderated adult conversations.\n` +
			`• You will have access to adult group rooms, lobbies, and parties.\n` +
			`• ⚠️ <b>Warning:</b> You are highly likely to encounter adult themes, explicit language, and sexual content.\n\n` +
			`🟢 <b>SFW Mode (Clean Chat):</b>\n` +
			`• Standard, family-friendly matches.\n` +
			`• Strictly moderated room directory with zero tolerance for adult content or explicit language.\n` +
			`• A safe, clean, and relaxed socializing experience.\n\n` +
			`<i>Please select your safety filter preference:</i>`;
	}

	const yesLabel = t(lang, 'btn_enable_nsfw') === 'btn_enable_nsfw' ? '🔞 Enable NSFW (Adult Content)' : t(lang, 'btn_enable_nsfw');
	const noLabel = t(lang, 'btn_stay_sfw') === 'btn_stay_sfw' ? '🟢 Stay SFW (Clean Chat Only)' : t(lang, 'btn_stay_sfw');

	const buttons = [[{ text: yesLabel, callback_data: 'ob_nsfw_yes' }], [{ text: noLabel, callback_data: 'ob_nsfw_no' }]];

	const { sendMenuOrEdit } = await import('../lib/telegram.js');
	return sendMenuOrEdit(chatId, promptText, buttons, token, msgId, 'HTML');
}

export async function handleInputCaptures(msg, user, env, ctx) {
	const chatId = msg.chat.id.toString();
	const text = msg.text || '';
	const token = env.BOT_TOKEN;
	const lang = user.profile.botLang || 'en';
	const key = user.awaitingInput;

	// An event's name (handlers/callbacks/events.js).
	if (key === 'ev_title') {
		const { handleEventTitleInput } = await import('./callbacks/events.js');
		return handleEventTitleInput(env, chatId, user, text, token);
	}

	// --- 1. ONBOARDING: STEP 1 - AGE (MANDATORY) ---
	if (key === 'ob_age') {
		const n = parseInt(text, 10);
		if (isNaN(n) || n < 13 || n > 99) {
			return sendMessageHTML(chatId, t(lang, 'err_valid_age_range'), token);
		}

		user.profile.age = String(n);
		user.profile.nickname = 'identity_anon'; // 🎯 Auto-set to anonymous default

		const { ensureTempName, checkProfileBonus } = await import('../core/user.js');
		ensureTempName(user); // 🎯 Generates a high-entropy unique pseudonym in the background

		user.awaitingInput = null;
		await saveUser(env, chatId, user);

		// Automatically unlock profile completion bonus if eligible
		await checkProfileBonus(env, chatId, user, token);

		if (n >= 18) {
			// 🔞 Adult: Instantly trigger SFW / NSFW safety filter selection
			return triggerNsfwAsk(chatId, user, env, token);
		} else {
			// 🎒 Minor: Bypass NSFW prompt completely and go straight to Rules
			user.state = 'onboarding_rules';
			await saveUser(env, chatId, user);

			const { sendMenu } = await import('../lib/telegram.js');
			const buttons = [[{ text: t(lang, 'btn_agree_rules'), callback_data: 'ob_rules_agree' }]];
			return sendMenu(chatId, t(lang, 'ob_rules_text'), buttons, token, 'HTML');
		}
	}

	// --- 2. ONBOARDING: STEP 2 - NICKNAME (OPTIONAL) ---
	if (key === 'ob_nickname') {
		// Strip all HTML/XML tags to prevent injection exploits [4]
		const cleanNick = text
			.replace(/<[^>]*>?/gm, '')
			.trim()
			.substring(0, MAX_NICKNAME_LEN);
		if (cleanNick.length < 2) {
			return sendMessageHTML(chatId, t(lang, 'err_nickname_short'), token);
		}

		user.profile.nickname = cleanNick;
		user.awaitingInput = null;
		await saveUser(env, chatId, user);

		const age = parseInt(user.profile.age, 10);
		if (age >= 18) {
			return triggerNsfwAsk(chatId, user, env, token);
		} else {
			user.state = 'onboarding_rules';
			await saveUser(env, chatId, user);
			const buttons = [[{ text: t(lang, 'btn_agree_rules'), callback_data: 'ob_rules_agree' }]];
			return sendMenu(chatId, t(lang, 'ob_rules_text'), buttons, token, 'HTML');
		}
	}

	// --- 3. PARTY TOPIC ---
	if (key.startsWith('create_party_topic:')) {
		const type = key.split(':')[1];
		const cleanTopic = text
			.replace(/<[^>]*>?/gm, '')
			.trim()
			.substring(0, 50);

		// Store input directly inside the relational column
		user.pendingParty = {
			topic: cleanTopic,
			type: type,
			isPrivate: false,
		};

		user.awaitingInput = null;
		await saveUser(env, chatId, user);

		const buttons = [
			[{ text: t(lang, 'btn_party_public'), callback_data: 'host_vis_public' }],
			[{ text: t(lang, 'btn_party_private'), callback_data: 'host_vis_private' }],
			[{ text: t(lang, 'btn_cancel'), callback_data: 'start_group' }],
		];

		return sendMenu(chatId, t(lang, 'prompt_party_visibility', { topic: cleanTopic }), buttons, token, 'HTML');
	}

	// --- 4. SECRET DMs ---
	if (key.startsWith('secretdm_text:')) {
		const targetTID = key.split(':')[1];
		const cost = user.wallet?.isPremium ? 10 : 25;
		if (user.wallet.coins < cost) return sendMessageHTML(chatId, t(lang, 'err_low_coins', { amount: cost }), token);

		let target = await getUser(env, targetTID); // Relational lookup
		if (!target) return sendMessageHTML(chatId, t(lang, 'err_user_not_found'), token);

		user.wallet.coins -= cost;
		user.awaitingInput = null;

		// 🎯 RELATIONAL LEDGER: Record the secret DM delivery charge
		const { logTransaction } = await import('../lib/db.js');
		await logTransaction(env, chatId, -cost, 'secretdm_fee');

		await trackEconomy(env, 1, 'econ_spend_secretdm');
		await trackEconomy(env, cost, 'sink');

		// Relational Save: Insert message cleanly into SQL inbox_messages table
		await addInboxMessage(env, targetTID, chatId, text.substring(0, 255), 'secret_dm');

		await saveUser(env, chatId, user); // Saves the sender's deducted coin balance

		const tLang = target.profile?.botLang || 'en';
		await sendMessageHTML(targetTID, t(tLang, 'msg_secretdm_received'), token, {
			reply_markup: { inline_keyboard: [[{ text: t(tLang, 'btn_view_inbox'), callback_data: 'view_inbox' }]] },
		});
		await sendMessageHTML(chatId, t(lang, 'msg_secretdm_sent_feedback', { cost }), token);
		return user.groupId || user.partnerId ? null : showMainMenu(chatId, token, user);
	}

	// --- 4.5. ANONYMOUS INBOX MESSAGES (FREE) ---
	if (key && key.startsWith('inbox_text:')) {
		const targetTID = key.split(':')[1];

		let target = await getUser(env, targetTID); // Relational lookup
		if (!target) return sendMessageHTML(chatId, t(lang, 'err_user_not_found'), token);

		user.awaitingInput = null;
		await saveUser(env, chatId, user);

		// Save into target's inbox as type 'secret_dm'
		await addInboxMessage(env, targetTID, chatId, text.substring(0, 255), 'secret_dm');

		const tLang = target.profile?.botLang || 'en';
		await sendMessageHTML(targetTID, t(tLang, 'msg_secretdm_received'), token, {
			reply_markup: { inline_keyboard: [[{ text: t(tLang, 'btn_view_inbox'), callback_data: 'view_inbox' }]] },
		});

		const successMsg = t(lang, 'msg_anon_message_sent', {
			default: '✅ <b>Message Sent!</b> Your anonymous message has been delivered to their inbox. 🤫',
		});
		await sendMessageHTML(chatId, successMsg, token);

		if (user.groupId || user.partnerId) return;
		const { showMainMenu } = await import('../ui/chat.js');
		return showMainMenu(chatId, token, user);
	}

	// --- 5. SHOUTOUTS & BOUNTIES (rules in core/shoutouts.js) ---
	if (key && key.startsWith('shoutout_text:')) {
		const [, tierKey, vibe = 'sfw', action = 'chat'] = key.split(':');
		const core = await import('../core/shoutouts.js');
		const body = core.cleanText(text);
		if (body.length < core.TEXT_MIN) return sendMessageHTML(chatId, t(lang, 'err_shoutout_too_short'), token);

		if (tierKey === 'bounty') {
			user.pendingShoutoutText = body;
			user.awaitingInput = `shoutout_bounty_reward:${vibe}`;
			await saveUser(env, chatId, user);
			return sendMessageHTML(chatId, t(lang, 'prompt_bounty_reward'), token);
		}
		return finishShoutout(env, user, chatId, token, lang, { text: body, tier: tierKey, vibe, action });
	}

	if (key && key.startsWith('shoutout_bounty_reward:')) {
		const vibe = key.split(':')[1] || 'sfw';
		const reward = parseInt(text, 10);
		const core = await import('../core/shoutouts.js');
		if (isNaN(reward) || reward < core.BOUNTY_MIN_REWARD) return sendMessageHTML(chatId, t(lang, 'err_bounty_reward_min'), token);
		const body = user.pendingShoutoutText || '';
		user.pendingShoutoutText = null;
		return finishShoutout(env, user, chatId, token, lang, { text: body, tier: 'bounty', vibe, reward });
	}

	if (key && key.startsWith('shout_reply:')) {
		const id = key.slice('shout_reply:'.length);
		user.awaitingInput = null;
		await saveUser(env, chatId, user);
		const { replyToShoutout } = await import('../core/shoutouts.js');
		const res = await replyToShoutout(env, user, id, text, token);
		await sendMessageHTML(chatId, res.ok ? t(lang, 'msg_shout_reply_sent') : res.message, token);
		return user.groupId || user.partnerId ? null : showMainMenu(chatId, token, user);
	}

	// --- 6. GROUP TOPIC CHANGE ---
	if (key === 'group_topic_change') {
		const meta = (await getRoom(env, user.groupId)) || {};
		meta.topic = text
			.replace(/<[^>]*>?/gm, '')
			.trim()
			.substring(0, 50);

		await saveRoom(env, user.groupId, meta);

		user.awaitingInput = null;
		await saveUser(env, chatId, user);

		const { getRoster } = await import('../core/groups.js');
		const { announceJoin } = await import('../ui/chat.js');
		return announceJoin(chatId, user, await getRoster(env, user.groupId), meta, token);
	}

	// --- 7. CONTACT ADMIN ---
	if (key === 'contact_admin_text') {
		const adminId = env.ADMIN_ID?.toString();
		if (!adminId) {
			user.awaitingInput = null;
			await saveUser(env, chatId, user);
			return sendMessageHTML(chatId, t(lang, 'err_admin_system_offline'), token);
		}

		user.awaitingInput = null;
		await saveUser(env, chatId, user);

		const hasRealNick = user.profile.nickname && user.profile.nickname !== 'identity_anon' && user.profile.nickname !== 'Anon';
		const name = hasRealNick ? user.profile.nickname : user.tempName || t('en', 'identity_anon');

		const report = t('en', 'admin_alert_new_feedback', { name: esc(name), botId: user.botId, chatId, text: esc(text) });

		await sendMessageHTML(adminId, report, token).catch((e) => console.error('Admin Hotline Fail:', e));
		await sendMessageHTML(chatId, t(lang, 'msg_contact_admin_sent'), token);
		return showMainMenu(chatId, token, user);
	}

	// --- 7.5. CUSTOM POLL CREATOR WIZARD (Step 1, 3, and 4) ---
	if (key === 'poll_title') {
		const cleanTitle = text.trim().substring(0, 100);
		user.pendingPoll = {
			title: cleanTitle,
			isAnonymous: true,
			numOptions: 0,
			options: [],
		};
		user.awaitingInput = null;
		await saveUser(env, chatId, user);

		const buttons = [
			[{ text: t(lang, 'poll_btn_anon', { default: '🔒 Anonymous (Only counts)' }), callback_data: 'poll_set_anon' }],
			[{ text: t(lang, 'poll_btn_public', { default: '👥 Public (Shows who voted)' }), callback_data: 'poll_set_public' }],
			[{ text: t(lang, 'btn_cancel'), callback_data: 'back_chat' }],
		];
		return sendMenu(
			chatId,
			t(lang, 'poll_prompt_type', { default: '📊 <b>Step 2/4: Poll Type</b>\n\nShould the results be anonymous or public?' }),
			buttons,
			token,
			'HTML',
		);
	}

	// --- 7.6. SPORTS BETTING POOL CREATOR WIZARD ---
	if (key === 'bet_title') {
		const cleanTitle = text.trim().substring(0, 100);
		user.pendingPoll = { title: cleanTitle }; // Re-use pendingPoll container temporarily
		user.awaitingInput = 'bet_options';
		await saveUser(env, chatId, user);

		return sendMessageHTML(
			chatId,
			`📊 <b>Step 2/2: Betting Choices</b>\n\nEnter the choices or teams separated by commas (e.g. <code>Real Madrid, Barcelona, Draw</code>):`,
			token,
		);
	}

	if (key === 'bet_options') {
		const choices = text
			.split(',')
			.map((o) => o.trim())
			.filter(Boolean)
			.slice(0, 6);
		if (choices.length < 2) {
			return sendMessageHTML(chatId, '❌ Please enter at least 2 distinct options separated by commas.', token);
		}

		const eventTitle = user.pendingPoll?.title || 'Sports Event';
		user.awaitingInput = null;
		user.pendingPoll = null;
		await saveUser(env, chatId, user);

		const { createBetEvent, getRoomRoster } = await import('../lib/db.js');
		const eventId = `bet_${Date.now()}_${chatId.slice(-4)}`;

		await createBetEvent(env.DB, {
			id: eventId,
			roomId: user.groupId,
			creatorId: chatId,
			title: eventTitle,
			options: choices,
			status: 'open',
			totalPool: 0,
			createdAt: Date.now(),
		});

		const roster = await getRoomRoster(env, user.groupId);
		const hostName = user.profile?.nickname !== 'identity_anon' ? user.profile?.nickname : user.tempName;

		for (const item of roster) {
			const mId = item.split('|')[0];
			const mData = await getUser(env, mId);
			const mLang = mData?.profile?.botLang || 'en';

			const startAlert =
				`📊 <b>NEW BETTING POOL OPENED!</b>\n\n` +
				`<b>${esc(hostName)}</b> has opened a secure coin vault for: <b>${esc(eventTitle)}</b>!\n\n` +
				`Tap below (or send <code>/bet</code>) to place your wager!`;
			await sendMessageHTML(mId, startAlert, token, {
				reply_markup: { inline_keyboard: [[{ text: '🎰 Place a bet', callback_data: `bet_init_${user.groupId}` }]] },
			}).catch(() => {});
		}
		return;
	}

	if (key && key.startsWith('bet_wager_amount:')) {
		const parts = key.split(':');
		const eventId = parts[1];
		const optionIdx = parseInt(parts[2], 10);
		const amount = parseInt(text, 10);

		if (isNaN(amount) || amount <= 0) {
			return sendMessageHTML(chatId, '❌ Please enter a valid positive number of coins.', token);
		}

		const userCoins = user.wallet?.coins || 0;
		if (userCoins < 100 + amount) {
			return sendMessageHTML(
				chatId,
				`❌ You must maintain at least 100 🪙 in your wallet to bet (Current Balance: ${userCoins} 🪙).`,
				token,
			);
		}

		const { getActiveBetEvent, recordUserBet, trackEconomy, getRoomRoster } = await import('../lib/db.js');
		const { pay } = await import('../core/wallet.js');
		const event = await getActiveBetEvent(env.DB, user.groupId);

		if (!event || event.id !== eventId || event.status !== 'open') {
			user.awaitingInput = null;
			await saveUser(env, chatId, user);
			return sendMessageHTML(chatId, '❌ Error: The betting window is currently closed or resolved.', token);
		}

		if (!(await pay(env, user, amount, `bet_wager_${eventId}`, user.groupId))) return sendMessageHTML(chatId, t(lang, 'err_low_coins', { amount }), token);
		user.awaitingInput = null;
		await saveUser(env, chatId, user);

		await recordUserBet(env.DB, eventId, chatId, optionIdx, amount);
		await trackEconomy(env, amount, 'sink');

		const optionName = event.options[optionIdx] || 'Option';
		await sendMessageHTML(
			chatId,
			`✅ <b>Bet Placed!</b>\n\nYou successfully wagered <b>${amount} 🪙</b> on <b>${esc(optionName)}</b>.`,
			token,
		);

		// Broadcast update to the group room
		const roster = await getRoomRoster(env, user.groupId);
		const voterName = user.profile?.nickname !== 'identity_anon' ? user.profile?.nickname : user.tempName;

		for (const item of roster) {
			const mId = item.split('|')[0];
			if (mId === chatId) continue;

			const mData = await getUser(env, mId);
			const mLang = mData?.profile?.botLang || 'en';

			const betAlert = `📊 <b>Wager Added:</b> <b>${esc(voterName)}</b> has added <b>${amount} 🪙</b> to the vault for <b>${esc(optionName)}</b>!`;
			await sendMessageHTML(mId, betAlert, token).catch(() => {});
		}
		return;
	}

	if (key === 'poll_num_options') {
		const num = parseInt(text, 10);
		if (isNaN(num) || num < 2 || num > 6) {
			return sendMessageHTML(chatId, t(lang, 'poll_err_num_range', { default: '❌ Please enter a valid number between 2 and 6.' }), token);
		}

		user.pendingPoll.numOptions = num;
		user.awaitingInput = 'poll_option_0';
		await saveUser(env, chatId, user);

		return sendMessageHTML(chatId, t(lang, 'poll_prompt_option_n', { n: 1 }), token);
	}

	if (key && key.startsWith('poll_option_')) {
		const idx = parseInt(key.replace('poll_option_', ''), 10);
		const cleanOpt = text
			.replace(/<[^>]*>?/gm, '')
			.trim()
			.substring(0, 50);

		if (!user.pendingPoll) return;

		user.pendingPoll.options.push(cleanOpt);

		if (user.pendingPoll.options.length < user.pendingPoll.numOptions) {
			const nextIdx = idx + 1;
			user.awaitingInput = `poll_option_${nextIdx}`;
			await saveUser(env, chatId, user);

			return sendMessageHTML(chatId, t(lang, 'poll_prompt_option_n', { n: nextIdx + 1 }), token);
		} else {
			const p = user.pendingPoll;
			user.awaitingInput = null;
			user.pendingPoll = null;
			await saveUser(env, chatId, user);

			await sendMessageHTML(
				chatId,
				t(lang, 'poll_msg_created_feedback', {
					default: '✅ <b>Poll Created:</b> Your custom poll has been successfully published to the group!',
				}),
				token,
			);

			const { createCustomPoll } = await import('../core/polls.js');
			await createCustomPoll(env, user.groupId, chatId, p.title, p.isAnonymous, p.options, token);
			return;
		}
	}

	// --- 7.7. CLUBS & CORPORATIONS WIZARDS ---
	// Club settings are for the owner (core/clubs.js), whatever button started them.
	const clubKey = key && /^club_(hire_salary|set_price|set_salary_val|set_name|set_intro|set_rules|withdraw_amount):([^:]+)/.exec(key);
	if (clubKey) {
		const { getClub } = await import('../lib/db.js');
		const { isClubOwner } = await import('../core/clubs.js');
		const club = await getClub(env.DB, clubKey[2]);
		if (!club || !(isClubOwner(club, user, chatId) || user.isAdmin)) {
			user.awaitingInput = null;
			await saveUser(env, chatId, user);
			return sendMessageHTML(chatId, '❌ Only the club owner can do that.', token);
		}
	}
	if (key && key.startsWith('club_withdraw_amount:')) {
		const clubId = key.split(':')[1];
		user.awaitingInput = null;
		await saveUser(env, chatId, user);
		const { withdraw } = await import('../core/clubs.js');
		const r = await withdraw(env, user, clubId, parseInt(text, 10), chatId);
		if (!r.ok) return sendMessageHTML(chatId, r.message, token);
		await sendMessageHTML(chatId, `💸 <b>+${r.amount} 🪙</b> moved to your wallet. The treasury has ${r.balance} 🪙 left.`, token);
		const { sendClubManagePanel } = await import('../ui/clubs.js');
		return sendClubManagePanel(chatId, clubId, env, token);
	}

	if (key === 'club_create_title') {
		const { canCreateClub, createCost } = await import('../core/clubs.js');
		const can = canCreateClub(user);
		if (!can.ok) {
			user.awaitingInput = null;
			await saveUser(env, chatId, user);
			return sendMessageHTML(chatId, can.message, token);
		}
		const cleanTitle = text
			.replace(/<[^>]*>?/gm, '')
			.trim()
			.substring(0, 30);
		if (cleanTitle.length < 3) {
			return sendMessageHTML(chatId, '❌ Company name must be at least 3 characters.', token);
		}

		const cost = createCost();
		user.wallet.coins -= cost;
		user.awaitingInput = null;
		await saveUser(env, chatId, user);

		const { logTransaction, trackEconomy, saveRoom } = await import('../lib/db.js');
		const clubId = `club_${Date.now()}_${String(user.id).replace(/[^a-z0-9]/gi, '').slice(-4)}`;

		await logTransaction(env, user.id, -cost, `club_establishment_${clubId}`);
		await trackEconomy(env, cost, 'sink');

		// Create club specialized metadata
		const { saveClub } = await import('../lib/db/clubs.js');
		await saveClub(env.DB, {
			id: clubId,
			ownerId: user.id,
			title: cleanTitle,
			balance: 0,
			priceDay: 5,
			priceWeek: 25,
			priceMonth: 75,
			priceLifetime: 500,
			createdAt: Date.now(),
		});

		// Create room general metadata
		await saveRoom(env, clubId, {
			createdAt: Date.now(),
			hostId: user.id,
			type: user.profile.nsfwEnabled ? 'nsfw' : 'sfw',
			topic: `🏢 Welcome to ${cleanTitle}!`,
			status: 'live',
			limitOverride: 100,
			lastActivityTs: Date.now(),
		});

		const { performDirectJoin } = await import('./callbacks/chat/join.js');
		await sendMessageHTML(
			chatId,
			`🏢 <b>${esc(cleanTitle)}</b> is open!\n\nNext: set ticket prices and plan your first event (club panel → 📅 Plan an event). Everyone gets one free 30-minute visit, so make it worth coming back to.`,
			token,
		);
		return performDirectJoin(clubId, { env, user, chatId, token, cb: { id: '0' }, msgId: null, ctx });
	}

	// --- 7.8. CLUBS & CORPORATIONS INPUT CAPTURES ---
	if (key && key.startsWith('club_hire_salary:')) {
		const parts = key.split(':');
		const clubId = parts[1];
		const employeeBotId = parts[2];
		const salary = parseInt(text, 10);

		if (isNaN(salary) || salary <= 0) {
			return sendMessageHTML(chatId, '❌ Please enter a valid positive number for the weekly salary rate.', token);
		}

		const { resolveTID } = await import('../lib/db.js');

		const targetId = await resolveTID(env, employeeBotId);
		if (!targetId) return sendMessageHTML(chatId, '❌ Employee not found.', token);

		// Insert or update employee contract
		await env.DB.prepare(
			`INSERT INTO club_employees (club_id, user_id, salary, last_paid_at)
			 VALUES (?, ?, ?, 0)
			 ON CONFLICT(club_id, user_id) DO UPDATE SET salary = excluded.salary`,
		)
			.bind(clubId, targetId.toString(), salary)
			.run();

		user.awaitingInput = null;
		await saveUser(env, chatId, user);

		const empUser = await getUser(env, targetId);
		const empName = empUser ? empUser.profile?.nickname || empUser.tempName : 'Employee';

		await sendMessageHTML(
			chatId,
			`✅ <b>Hired Successfully!</b>\n\nYou have hired <b>${esc(empName)}</b> with a weekly salary of <b>${salary} 🪙</b>.`,
			token,
		);

		// Notify Employee [1]
		const notifyMsg = `💼 <b>New Job Contract!</b>\n\nYou have been hired as an employee by <b>${esc(user.pendingParty?.topic || 'the company')}</b> with a weekly salary of <b>${salary} 🪙</b>!\n\nStay active in their club room (send at least 15 messages weekly) to qualify for your salary!`;
		await sendMessageHTML(targetId, notifyMsg, token).catch(() => {});

		const { sendGroupMemberCard } = await import('../ui/chat.js');
		return sendGroupMemberCard(chatId, targetId, env, token);
	}

	if (key && key.startsWith('club_deposit_amount:')) {
		const clubId = key.split(':')[1];
		const amount = parseInt(text, 10);

		if (isNaN(amount) || amount <= 0) {
			return sendMessageHTML(chatId, '❌ Please enter a valid positive number.', token);
		}

		if (user.wallet.coins < amount) {
			return sendMessageHTML(chatId, '❌ Insufficient personal balance to complete deposit.', token);
		}

		const { getClub, trackEconomy } = await import('../lib/db.js');
		const club = await getClub(env.DB, clubId);

		if (!club) return sendMessageHTML(chatId, '❌ Company not found.', token);

		// Perform transfer
		const { pay } = await import('../core/wallet.js');
		if (!(await pay(env, user, amount, `club_deposit_${clubId}`, user.groupId))) return sendMessageHTML(chatId, t(lang, 'err_low_coins', { amount }), token);
		await env.DB.prepare('UPDATE clubs SET balance = balance + ? WHERE id = ?').bind(amount, clubId).run();
		club.balance += amount;

		user.awaitingInput = null;
		await saveUser(env, chatId, user);

		await trackEconomy(env, amount, 'sink');

		await sendMessageHTML(
			chatId,
			`✅ <b>Deposit Successful!</b>\n\nTransferred <b>${amount} 🪙</b> to your company's vault.\nNew Company Balance: <b>${club.balance} 🪙</b>`,
			token,
		);

		const { sendClubManagePanel } = await import('../ui/clubs.js');
		return sendClubManagePanel(chatId, clubId, env, token);
	}

	if (key && key.startsWith('club_set_price:')) {
		const parts = key.split(':');
		const clubId = parts[1];
		const tier = parts[2];
		const price = parseInt(text, 10);

		if (isNaN(price) || price < 0) {
			return sendMessageHTML(chatId, '❌ Please enter a valid non-negative number.', token);
		}

		const { getClub, saveClub } = await import('../lib/db.js');
		const club = await getClub(env.DB, clubId);
		if (!club) return sendMessageHTML(chatId, '❌ Company not found.', token);

		if (tier === 'day') club.priceDay = price;
		else if (tier === 'week') club.priceWeek = price;
		else if (tier === 'month') club.priceMonth = price;
		else if (tier === 'life') club.priceLifetime = price;

		user.awaitingInput = null;
		await saveUser(env, chatId, user);
		await saveClub(env.DB, club);

		await sendMessageHTML(
			chatId,
			`✅ <b>Pricing Updated!</b>\n\nSuccessfully changed the ${tier.toUpperCase()} ticket rate to <b>${price} 🪙</b>.`,
			token,
		);

		const { sendClubManagePanel } = await import('../ui/clubs.js');
		return sendClubManagePanel(chatId, clubId, env, token);
	}

	if (key && key.startsWith('club_set_salary_val:')) {
		const parts = key.split(':');
		const clubId = parts[1];
		const employeeId = parts[2];
		const salary = parseInt(text, 10);

		if (isNaN(salary) || salary <= 0) {
			return sendMessageHTML(chatId, '❌ Please enter a valid positive number for the weekly salary rate.', token);
		}

		await env.DB.prepare('UPDATE club_employees SET salary = ? WHERE club_id = ? AND user_id = ?')
			.bind(salary, clubId, employeeId.toString())
			.run();

		user.awaitingInput = null;
		await saveUser(env, chatId, user);

		const empUser = await getUser(env, employeeId);
		const empName = empUser ? empUser.profile?.nickname || empUser.tempName : 'Employee';

		await sendMessageHTML(
			chatId,
			`✅ <b>Salary Updated!</b>\n\nSuccessfully changed the weekly salary of <b>${esc(empName)}</b> to <b>${salary} 🪙</b>.`,
			token,
		);

		// Notify Employee
		const notifyMsg = `💼 <b>Salary Rate Updated!</b>\n\nYour weekly salary rate has been changed to <b>${salary} 🪙</b> by the company owner.`;
		await sendMessageHTML(employeeId, notifyMsg, token).catch(() => {});

		const { sendClubEmployeesPanel } = await import('../ui/clubs.js');
		return sendClubEmployeesPanel(chatId, clubId, env, token);
	}

	if (key && key.startsWith('club_set_name:')) {
		const clubId = key.split(':')[1];
		const cleanTitle = text
			.replace(/<[^>]*>?/gm, '')
			.trim()
			.substring(0, 30);
		if (cleanTitle.length < 3) {
			return sendMessageHTML(chatId, '❌ Company name must be at least 3 characters.', token);
		}

		const { getClub, saveClub } = await import('../lib/db.js');
		const club = await getClub(env.DB, clubId);
		if (!club) return sendMessageHTML(chatId, '❌ Company not found.', token);

		club.title = cleanTitle;
		await saveClub(env.DB, club);

		// Update rooms table name/topic as well
		await env.DB.prepare('UPDATE rooms SET topic = ? WHERE id = ?').bind(`🏢 Welcome to ${cleanTitle}!`, clubId).run();

		user.awaitingInput = null;
		await saveUser(env, chatId, user);

		await sendMessageHTML(chatId, `✅ <b>Company Name Updated!</b>\nNew name: <b>${esc(cleanTitle)}</b>`, token);

		const { sendClubManagePanel } = await import('../ui/clubs.js');
		return sendClubManagePanel(chatId, clubId, env, token);
	}

	if (key && key.startsWith('club_set_intro:')) {
		const clubId = key.split(':')[1];
		const cleanIntro = text.trim();

		const { putKV } = await import('../lib/db.js');
		await putKV(env, `club_intro:${clubId}`, cleanIntro);

		user.awaitingInput = null;
		await saveUser(env, chatId, user);

		await sendMessageHTML(chatId, `✅ <b>Company Intro Updated!</b>`, token);

		const { sendClubManagePanel } = await import('../ui/clubs.js');
		return sendClubManagePanel(chatId, clubId, env, token);
	}

	if (key && key.startsWith('club_set_rules:')) {
		const clubId = key.split(':')[1];
		const cleanRules = text.trim();

		const { putKV } = await import('../lib/db.js');
		await putKV(env, `room_rules:${clubId}`, cleanRules); // 🎯 Unified Key: Overrides default global rules

		user.awaitingInput = null;
		await saveUser(env, chatId, user);

		await sendMessageHTML(chatId, `✅ <b>Company Rules Updated!</b>`, token);

		const { sendClubManagePanel } = await import('../ui/clubs.js');
		return sendClubManagePanel(chatId, clubId, env, token);
	}

	// --- 8. GENERIC FALLBACKS ---
	if (key === 'nickname') {
		user.profile.nickname = text
			.replace(/<[^>]*>?/gm, '')
			.trim()
			.substring(0, MAX_NICKNAME_LEN);
	}
	if (key === 'bio') {
		user.profile.bio = text
			.replace(/<[^>]*>?/gm, '')
			.trim()
			.substring(0, MAX_BIO_LEN);
	}
	if (key === 'age') {
		const n = parseInt(text, 10);
		if (!isNaN(n) && n >= MIN_AGE && n <= MAX_AGE) user.profile.age = String(n);
	}
	if (key === 'country') {
		user.awaitingInput = null;
		await saveUser(env, chatId, user);

		let waitMsg = t(lang, 'msg_location_parsing_wait');
		if (waitMsg === 'msg_location_parsing_wait') {
			waitMsg = '⏳ <i>Analyzing and verifying your location...</i>';
		}
		await sendMessageHTML(chatId, waitMsg, token);

		const { parseLocationWithAI } = await import('../core/location.js');
		const locData = await parseLocationWithAI(env, text);

		const { getCountryEmoji } = await import('../lib/utils.js');

		if (locData && locData.country) {
			user.profile.location = locData;

			const flag = getCountryEmoji(locData.countryCode);
			user.profile.country = `${locData.country} ${flag}`;
			await saveUser(env, chatId, user);

			let successMsg = t(lang, 'msg_location_success', {
				country: locData.country,
				flag: flag,
				continent: locData.continent,
			});

			if (successMsg === 'msg_location_success') {
				successMsg = `📍 <b>Location Verified!</b>\n\nYour location has been set to: <b>${locData.country} ${flag}</b> (${locData.continent}).`;
			}
			return sendMessageHTML(chatId, successMsg, token);
		} else {
			user.profile.country = text.substring(0, 30);
			await saveUser(env, chatId, user);

			let fallbackMsg = t(lang, 'msg_location_unresolved_fallback', {
				text: text.substring(0, 20),
			});

			if (fallbackMsg === 'msg_location_unresolved_fallback') {
				fallbackMsg = `⚠️ <b>Could not geocode "${text.substring(0, 20)}":</b> We saved your input raw, but some location-based features may be limited.`;
			}
			return sendMessageHTML(chatId, fallbackMsg, token);
		}
	}

	// --- 9. DIRECT COIN GIFTING ---
	if (key && key.startsWith('gift_coins_amount:')) {
		const targetTID = key.split(':')[1];
		const amount = parseInt(text, 10);

		const senderUuid = await resolveIdentity(env, chatId);
		const targetUuid = await resolveIdentity(env, targetTID);

		if (senderUuid === targetUuid) {
			user.awaitingInput = null;
			await saveUser(env, chatId, user);
			return sendMessageHTML(chatId, t(lang, 'err_gift_self'), token);
		}

		if (isNaN(amount) || amount <= 0) {
			return sendMessageHTML(chatId, t(lang, 'err_invalid_gift_amount'), token);
		}

		if (chatId.toString() === targetTID.toString()) {
			user.awaitingInput = null;
			await saveUser(env, chatId, user);
			return sendMessageHTML(chatId, t(lang, 'err_gift_self'), token);
		}

		if (user.wallet.coins < amount) {
			return sendMessageHTML(chatId, t(lang, 'err_insufficient_balance', { coins: user.wallet.coins }), token);
		}

		if (user.wallet?.isPremium && user.wallet.coins - amount < 100) {
			const blockMsg =
				`❌ <b>Transfer Blocked:</b>\n\n` +
				`To prevent system abuse, Premium users cannot send coin gifts if it would cause their wallet to drop below the <b>100 🪙 floor</b>.`;
			return sendMessageHTML(chatId, blockMsg, token);
		}

		let target = await getUser(env, targetTID);
		if (!target) return sendMessageHTML(chatId, t(lang, 'err_user_not_found'), token);

		const { pay, credit } = await import('../core/wallet.js');
		if (!(await pay(env, user, amount, 'gift_coins_sent', targetUuid))) return sendMessageHTML(chatId, t(lang, 'err_low_coins', { amount }), token);
		await credit(env, target.id, amount, 'gift_coins_received', senderUuid);

		user.stats.coinsGifted = (user.stats.coinsGifted || 0) + amount;
		const repPoints = Math.floor(amount / 50);
		if (repPoints > 0) target.stats.repPoints = (target.stats.repPoints || 0) + repPoints;

		user.awaitingInput = null;

		await saveUser(env, chatId, user);
		await saveUser(env, targetTID, target);

		const targetHasNick = target.profile?.nickname && target.profile.nickname !== 'identity_anon' && target.profile.nickname !== 'Anon';
		const targetName = targetHasNick ? target.profile.nickname : target.tempName || t(lang, 'identity_anon');

		await sendMessageHTML(chatId, t(lang, 'msg_gift_coins_sent_feedback', { amount, name: esc(targetName) }), token);

		const tLang = target.profile?.botLang || 'en';
		const senderHasNick = user.profile.nickname && user.profile.nickname !== 'identity_anon' && user.profile.nickname !== 'Anon';
		const senderName = senderHasNick ? user.profile.nickname : user.tempName || t(tLang, 'identity_anon');

		await sendMessageHTML(targetTID, t(tLang, 'msg_gift_coins_received_notif', { name: esc(senderName), amount }), token);

		if (user.partnerId || user.groupId) return;
		const { showMainMenu } = await import('../ui/chat.js');
		return showMainMenu(chatId, token, user);
	}

	// src/handlers/input.js -> inside handleInputCaptures()

	if (key && key.startsWith('tag_message_text:')) {
		const targetBotId = key.split(':')[1];

		const { resolveTID, getRoomRoster, addInboxMessage } = await import('../lib/db.js');
		const targetId = await resolveTID(env, targetBotId);

		if (!targetId || !user.groupId) {
			user.awaitingInput = null;
			await saveUser(env, chatId, user);
			return sendMessageHTML(chatId, t(lang, 'err_user_not_found'), token);
		}

		let targetUser = await getUser(env, targetId);
		if (!targetUser || targetUser.groupId !== user.groupId) {
			user.awaitingInput = null;
			await saveUser(env, chatId, user);
			return sendMessageHTML(chatId, '❌ That user is no longer in this room.', token);
		}

		user.awaitingInput = null;
		await saveUser(env, chatId, user);

		const { compactDisplayName } = await import('../core/user.js');
		const targetName =
			targetUser.profile?.nickname !== 'identity_anon' && targetUser.profile?.nickname !== 'Anon'
				? targetUser.profile.nickname
				: targetUser.tempName;

		// 🛡️ Pre-calculate ghost statuses
		const isSenderGhost = user.ghostEnabled && (user.ghostUntil || 0) > Date.now();
		const isTargetGhost = targetUser.ghostEnabled && (targetUser.ghostUntil || 0) > Date.now();

		const roster = await getRoomRoster(env, user.groupId);
		const gMsgId = `gmsg_${Date.now()}_${chatId.slice(-4)}`;

		const { saveMsgMap, saveMsgLink } = await import('../lib/db.js');
		await saveMsgMap(env, user.groupId, chatId, msg.message_id, gMsgId);
		await saveMsgLink(env, user.groupId, gMsgId, chatId, msg.message_id);

		const { chunkArray, sleep } = await import('../lib/utils.js');
		const idChunks = chunkArray(roster, 15);

		for (const chunk of idChunks) {
			for (const item of chunk) {
				const mId = item.split('|')[0];
				if (mId === chatId) continue;

				const mData = await getUser(env, mId);
				const mLang = mData?.profile?.botLang || 'en';

				const isRecipient = mId === targetId.toString();

				// 🎯 Personalize RECIPIENT (tagged) label relative to this observer (mId)
				let finalTargetLabel = '';
				if (isTargetGhost) {
					const { getObserverGhostIndex } = await import('../lib/db.js');
					const gIdx = getObserverGhostIndex(user.groupId, targetId, mId);
					finalTargetLabel = `Ghost_${gIdx}`;
				} else {
					finalTargetLabel = targetName;
				}

				const mentionHeader = isRecipient ? `🔔 <b>Mention Alert for You:</b>\n` : `🏷️ <b>Mention @${esc(finalTargetLabel)}:</b>\n`;

				// 🎯 Personalize SENDER (tagger) label relative to this observer (mId)
				let finalSenderLabel = '';
				if (isSenderGhost) {
					const { getObserverGhostIndex } = await import('../lib/db.js');
					const gIdx = getObserverGhostIndex(user.groupId, chatId, mId);
					finalSenderLabel = `👻 <b>Ghost_${gIdx}</b>`;
				} else {
					finalSenderLabel = compactDisplayName(user, mLang);
				}

				const res = await sendMessageHTML(mId, `${mentionHeader}${finalSenderLabel}: ${esc(text)}`, token);

				if (res?.result?.message_id) {
					await saveMsgLink(env, user.groupId, gMsgId, mId, res.result.message_id);
					await saveMsgMap(env, user.groupId, mId, res.result.message_id, gMsgId);
				}
			}
			await sleep(100);
		}

		// AFK CHECK
		const now = Date.now();
		const lastAction = targetUser.lastActionTs || targetUser.createdAt || 0;
		const isAFK = targetUser.state === 'idle' || now - lastAction > 15 * 60 * 1000;

		if (isAFK) {
			const { getRoom } = await import('../lib/db.js');
			const meta = await getRoom(env, user.groupId);
			const { PERMANENT_LOBBIES } = await import('../config/lobbies.js');

			const lobbyDef = PERMANENT_LOBBIES.find((l) => l.id === user.groupId);
			const roomName = lobbyDef ? t(lang, lobbyDef.name_key) : meta?.topic || 'Group Room';

			// 🎯 Personalize offline inbox sender name relative to the recipient
			let finalSenderNameLabel = '';
			if (isSenderGhost) {
				const { getObserverGhostIndex } = await import('../lib/db.js');
				const gIdx = getObserverGhostIndex(user.groupId, chatId, targetId);
				finalSenderNameLabel = `Ghost_${gIdx}`;
			} else {
				finalSenderNameLabel = compactDisplayName(user, lang).replace(/<[^>]*>?/gm, '');
			}

			const inboxNotice = `🏷️ <b>${esc(finalSenderNameLabel)}</b> mentioned you in <b>${esc(roomName)}</b>: <i>"${esc(safeSlice(text, 50))}..."</i>`;

			await addInboxMessage(env, targetId, chatId, inboxNotice, 'group_mention', gMsgId);
		}

		await sendMessageHTML(chatId, '✅ <b>Mention sent successfully.</b>', token);
		return;
	}

	user.awaitingInput = null;
	await saveUser(env, chatId, user);
	await sendMessageHTML(chatId, t(lang, 'msg_updated'), token);

	if (user.groupId || user.partnerId) return;
	return showMainMenu(chatId, token, user);
}

async function finishShoutout(env, user, chatId, token, lang, fields) {
	const { postShoutout } = await import('../core/shoutouts.js');
	user.awaitingInput = null;
	const res = await postShoutout(env, user, fields, token);
	if (!res.ok) {
		await saveUser(env, chatId, user);
		return sendMessageHTML(chatId, res.message, token);
	}
	await saveUser(env, chatId, user);
	const txt =
		res.status === 'live'
			? t(lang, 'msg_shoutout_live_success')
			: fields.tier === 'bounty'
				? t(lang, 'msg_bounty_posted_feedback', { total: res.total, fee: res.fee, reward: fields.reward })
				: t(lang, 'msg_shoutout_moderation_success');
	await sendMessageHTML(chatId, txt, token, {
		reply_markup: { inline_keyboard: [[{ text: t(lang, 'btn_my_shoutouts'), callback_data: 'shout_mine' }]] },
	});
	return user.groupId || user.partnerId ? null : showMainMenu(chatId, token, user);
}
