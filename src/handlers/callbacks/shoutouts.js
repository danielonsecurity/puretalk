// src/handlers/callbacks/shoutouts.js
//
// Shoutout buttons (Telegram, and the web app's bot chat). The rules live in
// src/core/shoutouts.js; this turns button presses into those calls.
//
//   shout_board_<page>                 the board
//   shout_go_<id>                      answer a shoutout (chat / reply / join / claim)
//   shout_mine, shout_rm_<id>          your own shoutouts, take one down
//   post_shoutout, shout_select_tier_<tier>, shout_vibe_<tier>_<vibe>,
//   shout_act_<tier>_<vibe>_<action>   posting, then the text is typed (input.js)
//   shout_view_queue, shout_mod_ok_<id>, shout_mod_del_<id>   moderators
//   bounty_claim_<id>, bounty_release:<id>:<winner>            bounties

import { getUser, saveUser, getInboxMessages, addInboxMessage } from '../../lib/db.js';
import { answerCallback, sendMessageHTML } from '../../lib/telegram.js';
import { esc, safeSlice } from '../../lib/utils.js';
import { t } from '../../config/locales.js';
import { SHOUTOUT_TIERS } from '../../config/constants.js';

export async function handleShoutoutCallbacks(context) {
	try {
		return await route(context);
	} finally {
		await answerCallback(context.cb.id, context.token).catch(() => {}); // no-op if already answered
	}
}

async function route(context) {
	const { env, user, data, chatId, token, msgId, cb } = context;
	const lang = user.profile?.botLang || 'en';
	const core = await import('../../core/shoutouts.js');
	const ui = await import('../../ui/shoutouts.js');
	const isStaff = !!(user.isAdmin || user.isMod);
	const toast = (text, alert = true) => answerCallback(cb.id, token, text, alert);

	// --- The board ---
	if (data.startsWith('shout_board_')) {
		return ui.sendShoutoutBoard(chatId, user, env, token, msgId, parseInt(data.slice('shout_board_'.length), 10) || 0);
	}
	if (data.startsWith('shout_inspect_')) return ui.sendShoutoutBoard(chatId, user, env, token, msgId, 0); // older messages
	if (data === 'shout_mine') return ui.sendMyShoutouts(chatId, user, env, token, msgId);

	// --- Answering one ---
	if (data.startsWith('shout_go_') || data.startsWith('shout_chat_')) {
		const id = data.startsWith('shout_go_') ? data.slice('shout_go_'.length) : null;
		if (!id) return ui.sendShoutoutBoard(chatId, user, env, token, msgId, 0);
		const target = await core.answerTarget(env, user, id);
		if (!target.ok) return toast(target.message);
		if (target.kind === 'reply') {
			user.awaitingInput = `shout_reply:${id}`;
			user.awaitingInputTs = Date.now();
			await saveUser(env, chatId, user);
			await toast('', false);
			return sendMessageHTML(chatId, t(lang, 'prompt_shout_reply', { name: esc(core.shownName(target.shoutout, lang)), text: esc(target.shoutout.text) }), token, {
				reply_markup: { inline_keyboard: [[{ text: t(lang, 'btn_cancel'), callback_data: 'shout_board_0' }]] },
			});
		}
		if (!target.data.startsWith('bounty_claim_')) await core.countAnswer(env, target.shoutout);
		if (target.data.startsWith('ping_friend_')) {
			const { handleSocialCallbacks } = await import('./social.js');
			return handleSocialCallbacks({ ...context, data: target.data });
		}
		if (target.data.startsWith('bounty_claim_')) return route({ ...context, data: target.data });
		// Joining a room or party: the regular join flow, with its own checks and popups.
		const { handleCallback } = await import('../callback.js');
		return handleCallback({ ...cb, id: cb.id, data: target.data }, env, context.ctx);
	}

	// --- Your own ---
	if (data.startsWith('shout_rm_') || data.startsWith('shout_del_') || data.startsWith('shout_admin_del_')) {
		const raw = data.replace(/^shout_(rm|del|admin_del)_/, '');
		// shout_del_<id>_<page> from older messages
		const id = data.startsWith('shout_del_') ? raw.slice(0, raw.lastIndexOf('_')) : raw;
		const res = await core.removeShoutout(env, id, user, token);
		if (!res.ok) return toast(res.error === 'forbidden' ? t(lang, 'err_access_denied') : t(lang, 'err_shout_gone'));
		await toast(t(lang, 'msg_shout_removed_toast'), false);
		return res.shoutout && (await core.isOwner(env, res.shoutout, user))
			? ui.sendMyShoutouts(chatId, user, env, token, msgId)
			: ui.sendShoutoutBoard(chatId, user, env, token, msgId, 0);
	}

	// --- Posting ---
	if (data === 'post_shoutout') return ui.sendShoutoutTierMenu(chatId, user, token, msgId);

	if (data.startsWith('shout_select_tier_')) {
		const tierKey = data.slice('shout_select_tier_'.length);
		const tier = SHOUTOUT_TIERS[tierKey];
		if (!tier) return toast('❌');
		const need = tier.price + (tier.isBounty ? core.BOUNTY_MIN_REWARD : 0);
		if (!isStaff && (user.wallet?.coins || 0) < need) return toast(t(lang, 'err_low_coins', { amount: need }).replace(/<[^>]+>/g, ''));
		if (await core.canPostNsfw(user)) return ui.sendShoutoutVibeMenu(chatId, user, token, tierKey, msgId);
		return route({ ...context, data: `shout_vibe_${tierKey}_sfw` });
	}

	if (data.startsWith('shout_vibe_')) {
		const [, , tierKey, vibe = 'sfw'] = data.split('_');
		if (!SHOUTOUT_TIERS[tierKey]) return toast('❌');
		if (SHOUTOUT_TIERS[tierKey].isBounty) return askForText(context, tierKey, vibe, 'chat');
		return ui.sendShoutoutActionMenu(chatId, user, env, token, tierKey, vibe, msgId);
	}

	if (data.startsWith('shout_act_')) {
		const [, , tierKey, vibe = 'sfw', action = 'chat'] = data.split('_');
		if (!SHOUTOUT_TIERS[tierKey] || !core.ACTIONS.includes(action)) return toast('❌');
		return askForText(context, tierKey, vibe, action);
	}

	// --- Moderators ---
	if (data === 'shout_view_queue' || data.startsWith('shout_mod_')) {
		if (!isStaff) return toast(t(lang, 'err_access_denied'));
		if (data.startsWith('shout_mod_ok_')) {
			const s = await core.approveShoutout(env, data.slice('shout_mod_ok_'.length), token);
			await toast(s ? t(lang, 'msg_shout_approved_toast') : t(lang, 'err_shout_gone'), false);
		} else if (data.startsWith('shout_mod_del_')) {
			const s = await core.rejectShoutout(env, data.slice('shout_mod_del_'.length), token);
			await toast(s ? t(lang, 'msg_shout_rejected_toast') : t(lang, 'err_shout_gone'), false);
		}
		return ui.sendShoutoutQueue(chatId, user, env, token, msgId);
	}

	// --- Bounties ---
	if (data.startsWith('bounty_claim_')) {
		const id = data.slice('bounty_claim_'.length);
		const target = await core.answerTarget(env, user, id);
		if (!target.ok) return toast(target.message);
		const ad = target.shoutout;
		const poster = await getUser(env, ad.tid);
		if (!poster) return toast(t(lang, 'err_shout_gone'));

		const claims = await getInboxMessages(env, poster.id);
		if (claims.some((m) => m.from === user.id && m.bountyId === ad.id)) {
			return toast(t(lang, 'err_bounty_already_claimed'));
		}
		const { displayName } = await import('../../core/user.js');
		const pLang = poster.profile?.botLang || 'en';
		const myName = displayName(user, pLang);
		await addInboxMessage(env, poster.id, user.id, t(pLang, 'inbox_bounty_claim', { name: myName, text: safeSlice(ad.text, 25) }), 'bounty_claim', ad.id);
		await core.countAnswer(env, ad);
		await sendMessageHTML(poster.id, t(pLang, 'msg_bounty_claimed_alert', { name: esc(myName) }), token, {
			reply_markup: { inline_keyboard: [[{ text: t(pLang, 'btn_view_inbox'), callback_data: 'view_inbox' }]] },
		}).catch(() => {});
		await toast('', false);
		return sendMessageHTML(chatId, t(lang, 'msg_bounty_claim_sent'), token);
	}

	if (data.startsWith('bounty_release:')) {
		const [, adId, winnerArg] = data.split(':');
		const winnerId = winnerArg || user.partnerId;
		const ad = await core.getShoutoutById(env, adId);
		if (!ad || ad.status !== 'active') {
			await toast('', false);
			return sendMessageHTML(chatId, t(lang, 'err_bounty_gone'), token);
		}
		if (!(await core.isOwner(env, ad, user)) && !user.isAdmin) return toast(t(lang, 'err_access_denied'));
		const winner = winnerId ? await getUser(env, winnerId) : null;
		if (!winner) return toast(t(lang, 'err_user_not_found'));

		const amount = ad.bountyReward || 0;
		const { deleteShoutout, logTransaction } = await import('../../lib/db.js');
		await deleteShoutout(env, ad.id); // first, so a double tap can't pay twice
		winner.wallet.coins = (winner.wallet.coins || 0) + amount;
		await logTransaction(env, winner.id, amount, 'bounty_completed', user.id);
		await logTransaction(env, user.id, -amount, 'bounty_released', winner.id);
		user.activeBountyId = null;
		await saveUser(env, chatId, user);
		await saveUser(env, winner.id, winner);

		await toast(t(lang, 'msg_bounty_released_toast', { amount }), true);
		await sendMessageHTML(winner.id, t(winner.profile?.botLang || 'en', 'msg_bounty_awarded', { amount }), token).catch(() => {});
		const { sendMatchedCard } = await import('../../ui/chat.js');
		return sendMatchedCard(chatId, user, winner, token, 'Bounty Completed! 🏆');
	}
}

async function askForText(context, tierKey, vibe, action) {
	const { env, user, chatId, token } = context;
	const lang = user.profile?.botLang || 'en';
	user.awaitingInput = `shoutout_text:${tierKey}:${vibe === 'nsfw' ? 'nsfw' : 'sfw'}:${action}`;
	user.awaitingInputTs = Date.now();
	await saveUser(env, chatId, user);
	const key = tierKey === 'bounty' ? 'prompt_shout_text_bounty' : `prompt_shout_text_${action}`;
	// A new message (like the app's other prompts), so the choices above stay on screen.
	return sendMessageHTML(chatId, t(lang, key), token, { reply_markup: { inline_keyboard: [[{ text: t(lang, 'btn_cancel'), callback_data: 'shout_board_0' }]] } });
}
