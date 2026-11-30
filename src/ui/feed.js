// src/ui/feed.js
import { sendMenuOrEdit } from '../lib/telegram.js';
import { getUser, saveUser, getInboxMessages, getLiveShoutouts } from '../lib/db.js';
import { t } from '../config/locales.js';
import { esc } from '../lib/utils.js';
import { startLink } from '../lib/links.js';

// ============================================================
// 🎯 AGNOSTIC DATA MODELS
// ============================================================

export async function getFeedMenuData(env, user, lang) {
	const feed = await getLiveShoutouts(env, user);
	const compiledFeed = feed.slice(0, 10).map((w, index) => {
		const timeAgo = Math.floor((Date.now() - w.ts) / 60000);
		const timeStr =
			timeAgo < 60 ? t(lang, 'time_mins_ago', { mins: timeAgo }) : t(lang, 'time_hours_ago', { hours: Math.floor(timeAgo / 60) });

		const isMine = w.uid === user.botId;

		return {
			id: w.id,
			uid: w.uid,
			text: w.text,
			timeStr,
			isMine,
			index,
		};
	});

	return {
		feed: compiledFeed,
		isEmpty: feed.length === 0,
	};
}

export async function getInboxMenuData(env, user, lang) {
	// 🎯 FIXED: Generate inbox code based on System UUID instead of Telegram ID
	if (!user.inboxCode) {
		user.inboxCode = `ibx${user.id.slice(-6)}${Math.floor(Math.random() * 100)}`;
		await saveUser(env, user.id, user);
	}

	const botUsername = env.BOT_USERNAME || 'PureTalkBot';
	const link = startLink(`inbox_${user.inboxCode}`);

	// Fetch recent messages using pure System UUID
	const inboxMessages = await getInboxMessages(env, user.id, 10);
	const compiledMessages = inboxMessages.slice(0, 5).map((msg, index) => {
		const timeAgo = Math.floor((Date.now() - msg.ts) / 60000);
		const timeStr =
			timeAgo < 60 ? t(lang, 'time_mins_ago', { mins: timeAgo }) : t(lang, 'time_hours_ago', { hours: Math.floor(timeAgo / 60) });

		return {
			from: msg.from,
			text: msg.text,
			type: msg.type,
			timeStr,
			index,
		};
	});

	return {
		inboxCode: user.inboxCode,
		link,
		messages: compiledMessages,
		isEmpty: inboxMessages.length === 0,
		hasMore: inboxMessages.length > 5,
		moreCount: inboxMessages.length - 5,
	};
}

// ============================================================
// 📢 TELEGRAM ADAPTER RENDERERS
// ============================================================

export async function renderFeedMenuForTelegram(chatId, token, feedData, lang, user, msgId = null) {
	let txt = t(lang, 'feed_title');
	const buttons = [];

	if (feedData.isEmpty) {
		txt += t(lang, 'feed_empty');
	} else {
		const iconWhisper = t(lang, 'icon_whisper');
		const iconYours = t(lang, 'feed_yours');

		feedData.feed.forEach((w) => {
			const icon = w.isMine ? iconYours : iconWhisper;
			txt += `${icon} "${esc(w.text)}"\n<i>${w.timeStr}</i>\n\n`;

			if (w.isMine) {
				buttons.push([{ text: t(lang, 'btn_feed_delete'), callback_data: `delete_whisper` }]);
			} else {
				buttons.push([{ text: t(lang, 'btn_feed_reply', { num: w.index + 1 }), callback_data: `reply_whisper_${w.uid}` }]);
			}
		});
	}

	buttons.push([{ text: t(lang, 'btn_feed_post'), callback_data: 'post_shoutout' }]);
	buttons.push([{ text: t(lang, 'btn_refresh'), callback_data: 'view_feed' }]);
	buttons.push([{ text: t(lang, 'btn_back_main'), callback_data: 'back_main' }]);

	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export async function renderInboxMenuForTelegram(chatId, token, inboxData, lang, msgId = null) {
	let txt = t(lang, 'inbox_title');
	txt += t(lang, 'inbox_link', { link: inboxData.link });

	const buttons = [];

	if (inboxData.isEmpty) {
		txt += t(lang, 'inbox_empty');
	} else {
		txt += t(lang, 'inbox_header');
		const prefixDm = t(lang, 'inbox_prefix_dm');

		inboxData.messages.forEach((msg) => {
			if (msg.type === 'secret_dm') {
				txt += `${prefixDm} "${esc(msg.text)}"\n<i>${msg.timeStr}</i>\n\n`;
			} else {
				txt += `${msg.text}\n<i>${msg.timeStr}</i>\n\n`;
			}

			buttons.push([
				{ text: t(lang, 'btn_inbox_accept', { num: msg.index + 1 }), callback_data: `accept_inbox_${msg.from}` },
				{ text: t(lang, 'btn_inbox_delete'), callback_data: `delete_inbox_${msg.from}` },
			]);
		});

		if (inboxData.hasMore) {
			txt += t(lang, 'inbox_more', { num: inboxData.moreCount });
		}
	}

	const shareText = t(lang, 'inbox_share_text');
	const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(inboxData.link)}&text=${encodeURIComponent(shareText)}`;

	buttons.push([{ text: t(lang, 'btn_share_link'), url: shareUrl }]);
	buttons.push([{ text: t(lang, 'btn_back_main'), callback_data: 'back_main' }]);

	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

// ============================================================
// 📢 PRESERVED ENTRY-APIS (TELEGRAM EXPORTS)
// ============================================================

export async function sendFeedMenu(chatId, env, token, msgId = null) {
	const user = await getUser(env, chatId);
	const lang = user?.profile?.botLang || 'en';

	const data = await getFeedMenuData(env, user, lang);
	return await renderFeedMenuForTelegram(chatId, token, data, lang, user, msgId);
}

export async function sendInboxMenu(chatId, user, env, token, msgId = null) {
	const freshUser = (await getUser(env, chatId)) || user;
	const lang = freshUser.profile.botLang || 'en';

	const data = await getInboxMenuData(env, freshUser, lang);
	return await renderInboxMenuForTelegram(chatId, token, data, lang, msgId);
}
