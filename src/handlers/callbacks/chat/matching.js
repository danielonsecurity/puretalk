// src/handlers/callbacks/chat/matching.js
import { findMatch, enqueue, dequeue, notifyBestCandidate } from '../../../core/matching.js';
import { leaveGroup } from '../../../core/groups.js';
import { saveUser, getUser, migrateUser } from '../../../core/user.js';
import { logTransaction, trackEconomy } from '../../../lib/db.js';
import { showMainMenu, sendMatchedCard, sendChatConfirmation, pickIcebreaker } from '../../../ui/chat.js';
import { sendMessageHTML, sendMenuOrEdit, answerCallback } from '../../../lib/telegram.js';
import { t } from '../../../config/locales.js';

export async function handleMatchingCallbacks(context) {
	const { env, user, data, chatId, token, msgId, cb, ctx } = context;
	const lang = user.profile.botLang || 'en';

	if (data.startsWith('connect_campaign_')) {
		const targetId = data.replace('connect_campaign_', '');
		let target = await getUser(env, targetId);

		if (!target || target.state !== 'searching') {
			await answerCallback(cb.id, token);

			const busyText = t(lang, 'msg_campaign_partner_busy', {
				default: "⚠️ <b>Partner is busy:</b> That user is already in a chat or went offline. Let's find someone else!",
			});
			await sendMessageHTML(chatId, busyText, token);

			return handleMatchingCallbacks({ ...context, data: 'start_1v1' });
		}

		// The alert's own rules (alertCandidates): no programs, adults with adults and teens with teens.
		const [mine, theirs] = [user, target].map((u) => parseInt(u.profile.age, 10));
		const program = await env.DB.prepare('SELECT 1 FROM bots WHERE user_id IN (?, ?)').bind(user.id, target.id).first();
		if (program || isNaN(mine) || isNaN(theirs) || mine >= 18 !== theirs >= 18) {
			return answerCallback(cb.id, token, t(lang, 'err_user_not_found'), true);
		}
		if (user.profile.nsfwEnabled !== target.profile.nsfwEnabled) {
			return answerCallback(cb.id, token, t(lang, 'err_party_nsfw_gate'), true);
		}
		// (targetId is their public alias; blocks and chats go by account id)
		if (target.id === user.id || (user.blocked || []).includes(target.id) || (target.blocked || []).includes(user.id)) {
			return answerCallback(cb.id, token, t(lang, 'err_user_not_found'), true);
		}

		await answerCallback(cb.id, token, t(lang, 'msg_connecting_now_toast', { default: 'Connecting...' }));

		const { performConnection } = await import('./join.js');
		return performConnection(chatId, user, target.id, target, env, token, cb);
	}

	if (data === 'start_1v1') {
		const { TARGETED_MATCH_COST } = await import('../../../config/constants.js');

		const isPremium = user.wallet?.isPremium || false;
		const cost = isPremium ? Math.floor(TARGETED_MATCH_COST / 2) : TARGETED_MATCH_COST;
		const filterCost = `${cost} 🪙` + (isPremium ? ' (50% Off! 🌟)' : '');

		const gendersStr = user.profile.genderPref?.length
			? user.profile.genderPref.map((id) => t(lang, `gender_${id}`)).join(', ')
			: t(lang, 'none');
		const ageRangeStr = `${user.profile.ageMin} – ${user.profile.ageMax}`;

		let txt = `🤝 <b>1-ON-1 MATCHMAKING MENU</b>\n`;
		txt += `──────────────────────\n\n`;
		txt += `⚙️ <b>Your Active Filters:</b>\n`;
		txt += `├ Genders: <b>${gendersStr}</b>\n`;
		txt += `└ Age Range: <b>${ageRangeStr} yrs old</b>\n\n`;
		txt += `📖 <b>How Search Modes Work:</b>\n`;
		txt += `• 🌐 <b>Global Search (Free):</b> Pairs you instantly with the next available active chatter. <i>Bypasses your age and gender filters for maximum speed!</i>\n\n`;
		txt += `• 🎯 <b>Targeted Search (${filterCost}):</b> Strictly enforces your custom gender and age filters to find the matching partner.\n\n`;
		txt += `<i>Choose your search mode below:</i>`;

		const buttons = [
			[{ text: t(lang, 'btn_search_global'), callback_data: 'search_global' }],
			[{ text: t(lang, 'btn_search_filtered', { cost: filterCost }), callback_data: 'search_filtered' }],
			[{ text: '⚙️ Configure Filters & Preferences', callback_data: 'view_filters' }],
			[{ text: t(lang, 'btn_cancel'), callback_data: 'back_main' }],
		];
		return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
	}

	if (data === 'search_global' || data === 'search_filtered') {
		const greeters = await import('../../../core/greeters.js');
		if (user.groupId) {
			greeters.rememberRoom(user); // back to it after the chat
			await leaveGroup(env, chatId, user, token);
			user.groupId = null;
		}
		if (user.partnerId) {
			const pId = user.partnerId;
			const pData = await getUser(env, pId);
			if (pData && pData.partnerId === user.id) {
				const pLang = pData.profile?.botLang || 'en';
				await sendMessageHTML(pId, t(pLang, 'msg_partner_left_queue'), token).catch(() => {});
				pData.state = 'idle';
				pData.partnerId = null;
				await saveUser(env, pId, pData);
				ctx.waitUntil(greeters.returnToRoom(env, pId, token).catch(() => {}));
			}
			user.partnerId = null;
		}

		if (data === 'search_filtered') {
			const { TARGETED_MATCH_COST } = await import('../../../config/constants.js');

			const isPremium = user.wallet?.isPremium || false;
			const cost = isPremium ? Math.floor(TARGETED_MATCH_COST / 2) : TARGETED_MATCH_COST;

			if (user.wallet.coins < cost) {
				return answerCallback(cb.id, token, t(lang, 'err_low_coins', { amount: cost }), true);
			}

			user.wallet.coins -= cost;
			await trackEconomy(env, cost, 'econ_spend_targeted_match');
			await trackEconomy(env, cost, 'sink');
			await logTransaction(env, chatId, -cost, isPremium ? 'premium_targeted_match_fee' : 'targeted_match_fee');

			user.wallet.oneShotFilter = true;
		} else {
			user.wallet.oneShotFilter = false;
		}

		await answerCallback(cb.id, token, t(lang, 'msg_searching_toast'));
		user.state = 'searching';
		await greeters.startLooking(env, user);
		await saveUser(env, chatId, user);

		const partnerId = await findMatch(env, chatId, user);

		if (partnerId) {
			let pData = await getUser(env, partnerId);

			// They're waiting in a room: take them out of it (and back afterwards) like any connection.
			if (pData && pData.state === 'in_group' && pData.lookingSince > 0) {
				const { performConnection } = await import('./join.js');
				return performConnection(chatId, user, partnerId, pData, env, token, cb, { via: 'queue' });
			}

			if (pData && pData.state === 'searching') {
				await greeters.stopLooking(env, user, 'matched', 'queue', token);
				await greeters.stopLooking(env, pData, 'matched', 'queue', token);
				await (await import('../../../core/friends.js')).noteFriendChat(env, user, pData).catch(() => {});
				pData = migrateUser(pData, partnerId, env.ADMIN_ID?.toString());

				// 🎯 GHOST SHIELD: Set partnerId to User A's system UUID instead of Telegram ID
				pData.state = 'in_1v1';
				pData.partnerId = user.id;
				pData.lastMatchTs = Date.now();
				await saveUser(env, partnerId, pData);

				user.state = 'in_1v1';
				user.partnerId = partnerId;
				user.lastMatchTs = Date.now();
				await saveUser(env, chatId, user);

				const { sleep } = await import('../../../lib/utils.js');
				await sleep(350);

				const freshPartner = await getUser(env, partnerId);

				// 🎯 GHOST SHIELD: Verify using UUID instead of raw Telegram ID
				if (freshPartner && freshPartner.state === 'in_1v1' && freshPartner.partnerId === user.id) {
					const ice = pickIcebreaker('1v1');
					await sendMatchedCard(chatId, user, pData, token, ice);
					await sendMatchedCard(partnerId, pData, user, token, ice);
					return;
				} else {
					console.log(`[RACE DETECTED] Match between ${chatId} and ${partnerId} failed verification.`);

					user.state = 'searching';
					user.partnerId = null;
					await saveUser(env, chatId, user);

					await enqueue(env, chatId, user);
					return showMainMenu(chatId, token, user, null);
				}
			}
		}

		await enqueue(env, chatId, user);
		ctx.waitUntil(notifyBestCandidate(env, chatId, user, token));
		// Still nobody after 20 s: show them in the room with the most people who could say hi.
		ctx.waitUntil(greeters.greetCardLater(env, user.id, token).catch((e) => console.error('[GREET-CARD]', e?.message || e)));
		// While they wait: people on the shoutout board who asked to talk.
		ctx.waitUntil(
			import('../../../core/shoutouts.js')
				.then((m) => m.sendQueueTeaser(env, user, token))
				.catch((e) => console.error('[SHOUT-TEASER]', e?.message || e)),
		);
		// Nobody here fits: someone waiting on another server may (federation/match.js).
		ctx.waitUntil(
			import('../../../platform/federation/match.js')
				.then((m) => m.offerToPeers(env, user.id))
				.catch((e) => console.error('[FED-MATCH] offer:', e?.message || e)),
		);
		return showMainMenu(chatId, token, user, null);
	}

	if (data === 'do_stop' || data === 'force_stop' || data === 'do_next') {
		if (user.state === 'in_1v1' && data !== 'force_stop') {
			return sendChatConfirmation(chatId, user, token, data === 'do_next' ? 'skip' : 'stop', msgId);
		}

		if (user.groupId) {
			await leaveGroup(env, chatId, user, token);
		}

		const { stopLooking } = await import('../../../core/greeters.js');
		await stopLooking(env, user, 'cancelled', null, token);
		user.returnRoom = null; // leaving on purpose
		user.state = 'idle';
		user.groupId = null;
		user.partnerId = null;
		await saveUser(env, chatId, user);
		await dequeue(env, chatId);

		return showMainMenu(chatId, token, user);
	}

	if (data.startsWith('confirm_')) {
		const isNext = data === 'confirm_skip_yes';
		const partnerId = user.partnerId;

		if (partnerId) {
			if (isNext) {
				await env.DB.prepare('INSERT OR IGNORE INTO match_skips (user_id, skipped_id, created_at) VALUES (?, ?, ?)')
					.bind(user.id, partnerId.toString(), Date.now())
					.run();
			}
			let pData = await getUser(env, partnerId);
			if (pData) {
				pData = migrateUser(pData, partnerId, env.ADMIN_ID?.toString());
				const pLang = pData.profile?.botLang || 'en';
				await sendMessageHTML(
					partnerId,
					t(pLang, 'chat_partner_left', {
						action: t(pLang, isNext ? 'chat_skipped' : 'chat_left'),
					}),
					token,
				).catch(() => {});
				const { sendRateMenu } = await import('../../../ui/shop.js');
				await sendRateMenu(partnerId, chatId, token, pData);
				pData.state = 'idle';
				pData.partnerId = null;
				pData.lastPartner = user.id;
				await saveUser(env, partnerId, pData);
				// A 1-on-1 doesn't cost your room: back to the one they stepped out of.
				const { returnToRoom } = await import('../../../core/greeters.js');
				await returnToRoom(env, partnerId, token).catch((e) => console.error('[RETURN-ROOM]', e?.message || e));
			}
		}

		user.state = 'idle';
		user.partnerId = null;
		user.activeBountyId = null;
		user.lastPartner = partnerId;
		await saveUser(env, chatId, user);

		if (isNext) return handleMatchingCallbacks({ ...context, data: 'search_global' });
		if (partnerId) await (await import('../../../ui/shop.js')).sendRateMenu(chatId, partnerId, token, user);
		const { returnToRoom } = await import('../../../core/greeters.js');
		if (await returnToRoom(env, user.id, token).catch(() => false)) return;
		if (partnerId) return;
		return showMainMenu(chatId, token, user);
	}
}
