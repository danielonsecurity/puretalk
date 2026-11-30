// src/ui/shoutouts.js
//
// The shoutout board and posting menus for Telegram (and the web app's bot
// chat, which renders the same messages). The rules are in core/shoutouts.js.

import { t } from '../config/locales.js';
import { esc } from '../lib/utils.js';
import { sendMenuOrEdit } from '../lib/telegram.js';
import { SHOUTOUT_TIERS } from '../config/constants.js';

const PAGE_SIZE = 4;
const NUM = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣'];

function line(v, i) {
	const vibe = v.type === 'nsfw' ? '🔞 ' : '';
	const extra = v.action === 'bounty' ? ` · 💰 <b>${v.reward} 🪙</b>` : v.room ? ` · 🚪 ${esc(v.room)}` : '';
	return `${NUM[i]} ${vibe}<b>${esc(v.name)}</b>${extra}\n<i>"${esc(v.text)}"</i>\n<code>${v.timeLeft}</code>`;
}

export async function sendShoutoutBoard(chatId, user, env, token, msgId = null, pageIdx = 0) {
	const lang = user.profile?.botLang || 'en';
	const core = await import('../core/shoutouts.js');
	const all = (await core.getLiveShoutouts(env, user)).filter((s) => s.tid !== user.id);
	const isStaff = !!(user.isAdmin || user.isMod);
	const pendingCount = isStaff ? (await core.getPendingShoutouts(env)).length : 0;
	const mineCount = (await core.getShoutoutsOf(env, user.id)).length;

	const pages = Math.max(1, Math.ceil(all.length / PAGE_SIZE));
	const page = Math.max(0, Math.min(pageIdx, pages - 1));
	const slice = all.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE);
	const views = await Promise.all(slice.map((s) => core.shoutoutView(env, s, user, lang)));

	let txt = t(lang, 'shout_board_title');
	if (!views.length) txt += `\n\n${t(lang, 'shout_board_empty_v2')}`;
	else {
		txt += `\n${t(lang, 'shout_board_intro')}`;
		if (pages > 1) txt += ` <i>(${page + 1}/${pages})</i>`;
		txt += `\n\n${views.map((v, i) => line(v, i)).join('\n\n')}`;
	}

	const buttons = views.map((v, i) => [{ text: `${NUM[i]} ${v.actionLabel}`, callback_data: `shout_go_${v.id}` }]);
	const nav = [];
	if (page > 0) nav.push({ text: '⬅️', callback_data: `shout_board_${page - 1}` });
	if (page < pages - 1) nav.push({ text: '➡️', callback_data: `shout_board_${page + 1}` });
	if (nav.length) buttons.push(nav);
	buttons.push([
		{ text: t(lang, 'btn_post_shoutout'), callback_data: 'post_shoutout' },
		{ text: `${t(lang, 'btn_my_shoutouts')}${mineCount ? ` (${mineCount})` : ''}`, callback_data: 'shout_mine' },
	]);
	if (isStaff) buttons.push([{ text: `🗳 Review queue (${pendingCount})`, callback_data: 'shout_view_queue' }]);
	buttons.push([{ text: t(lang, 'btn_back_main'), callback_data: 'back_main' }]);
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

/** Your own shoutouts: waiting or live, with how far they reached. */
export async function sendMyShoutouts(chatId, user, env, token, msgId = null) {
	const lang = user.profile?.botLang || 'en';
	const core = await import('../core/shoutouts.js');
	const mine = await core.getShoutoutsOf(env, user.id);
	const views = await Promise.all(mine.map((s) => core.shoutoutView(env, s, user, lang)));

	let txt = t(lang, 'shout_mine_title');
	if (!views.length) txt += `\n\n${t(lang, 'shout_mine_empty')}`;
	views.forEach((v, i) => {
		const state =
			v.status === 'pending'
				? t(lang, 'shout_status_pending')
				: t(lang, 'shout_status_live', { left: v.timeLeft, views: v.views, replies: v.replies });
		txt += `\n\n${NUM[i]} <b>${esc(v.tierLabel)}</b>${v.action === 'bounty' ? ` · 💰 ${v.reward} 🪙` : ''}\n<i>"${esc(v.text)}"</i>\n${state}`;
	});
	const buttons = views.map((v, i) => [{ text: `🗑 ${t(lang, 'btn_remove')} ${NUM[i]}`, callback_data: `shout_rm_${v.id}` }]);
	buttons.push([{ text: t(lang, 'btn_post_shoutout'), callback_data: 'post_shoutout' }]);
	buttons.push([{ text: t(lang, 'btn_back_shoutouts'), callback_data: 'shout_board_0' }]);
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

/** Step 1: how long (and what it costs). */
export async function sendShoutoutTierMenu(chatId, user, token, msgId = null) {
	const lang = user.profile?.botLang || 'en';
	const buttons = Object.entries(SHOUTOUT_TIERS).map(([key, tier]) => [
		{ text: t(lang, 'shoutout_tier_btn', { label: t(lang, tier.label), price: tier.price }), callback_data: `shout_select_tier_${key}` },
	]);
	buttons.push([{ text: t(lang, 'btn_cancel'), callback_data: 'shout_board_0' }]);
	return sendMenuOrEdit(chatId, t(lang, 'shout_create_intro'), buttons, token, msgId, 'HTML');
}

/** Step 2 (adults with NSFW on): SFW or 18+. */
export async function sendShoutoutVibeMenu(chatId, user, token, tierKey, msgId = null) {
	const lang = user.profile?.botLang || 'en';
	const buttons = [
		[
			{ text: t(lang, 'btn_shout_vibe_sfw'), callback_data: `shout_vibe_${tierKey}_sfw` },
			{ text: t(lang, 'btn_shout_vibe_nsfw'), callback_data: `shout_vibe_${tierKey}_nsfw` },
		],
		[{ text: t(lang, 'btn_cancel'), callback_data: 'shout_board_0' }],
	];
	return sendMenuOrEdit(chatId, t(lang, 'shout_vibe_prompt'), buttons, token, msgId, 'HTML');
}

/** Step 3: what people can do with it. */
export async function sendShoutoutActionMenu(chatId, user, env, token, tierKey, vibe, msgId = null) {
	const lang = user.profile?.botLang || 'en';
	const core = await import('../core/shoutouts.js');
	const room = user.groupId ? await core.roomName(env, user.groupId, lang) : null;
	const buttons = [
		[{ text: t(lang, 'btn_shout_action_chat'), callback_data: `shout_act_${tierKey}_${vibe}_chat` }],
		[{ text: t(lang, 'btn_shout_action_reply'), callback_data: `shout_act_${tierKey}_${vibe}_reply` }],
	];
	if (room) buttons.push([{ text: t(lang, 'btn_shout_action_room', { room }), callback_data: `shout_act_${tierKey}_${vibe}_room` }]);
	buttons.push([{ text: t(lang, 'btn_cancel'), callback_data: 'shout_board_0' }]);
	return sendMenuOrEdit(chatId, t(lang, 'shout_action_prompt'), buttons, token, msgId, 'HTML');
}

/** The moderator's queue: the oldest waiting shoutout. */
export async function sendShoutoutQueue(chatId, user, env, token, msgId = null) {
	const core = await import('../core/shoutouts.js');
	const queue = await core.getPendingShoutouts(env);
	if (!queue.length) return sendShoutoutBoard(chatId, user, env, token, msgId, 0);
	const { txt, buttons } = core.reviewCard(queue[0], queue.length);
	buttons.push([{ text: t(user.profile?.botLang || 'en', 'btn_back'), callback_data: 'shout_board_0' }]);
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

// Older messages' buttons still call this.
export async function sendShoutoutDetail(chatId, adId, user, env, token, msgId = null, pageIdx = 0) {
	return sendShoutoutBoard(chatId, user, env, token, msgId, pageIdx);
}
