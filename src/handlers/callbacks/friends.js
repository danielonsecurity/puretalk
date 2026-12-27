// src/handlers/callbacks/friends.js
//
// Answering a friend's live chat request (core/friends.js):
//   fchat_ok_<request>   accept: the 1-on-1 starts, both go back to their rooms afterwards
//   fchat_no_<request>   not now
// And the two friend settings in the profile:
//   toggle_friend_alerts, toggle_hide_presence

import { answerCallback, sendMessageHTML } from '../../lib/telegram.js';
import { saveUser } from '../../lib/db.js';
import { t } from '../../config/locales.js';

export async function handleFriendCallbacks(context) {
	try {
		return await route(context);
	} finally {
		await answerCallback(context.cb.id, context.token).catch(() => {});
	}
}

async function route(context) {
	const { env, user, data, chatId, token, msgId, cb } = context;
	const lang = user.profile?.botLang || 'en';
	const friends = await import('../../core/friends.js');
	const toast = (text, alert = true) => answerCallback(cb.id, token, text, alert);

	if (data.startsWith('fchat_ok_')) {
		const res = await friends.takeChatRequest(env, user, data.slice('fchat_ok_'.length));
		if (!res.ok) return toast(res.message);
		await toast(t(lang, 'msg_greet_connecting'), false);
		const { maybeStandIn } = await import('../../platform/federation/match.js');
		if (maybeStandIn(res.from.id)) {
			const { acceptChat } = await import('../../platform/federation/friends.js');
			const started = await acceptChat(env, user, res.from.id, res.request.id);
			if (!started.ok) return sendMessageHTML(chatId, started.message, token);
			return friends.afterChatAccepted(env, user, res.request, token);
		}
		await friends.afterChatAccepted(env, user, res.request, token);
		const { performConnection } = await import('./chat/join.js');
		return performConnection(chatId, user, res.from.id, res.from, env, token, cb, { via: 'friend' });
	}

	if (data.startsWith('fchat_no_')) {
		const res = await friends.declineChatRequest(env, user, data.slice('fchat_no_'.length), token);
		if (!res.ok) return toast(res.message);
		return toast(t(lang, 'msg_friend_chat_declined_toast'), false);
	}

	if (data === 'toggle_friend_alerts' || data === 'toggle_hide_presence') {
		if (data === 'toggle_friend_alerts') user.friendAlerts = user.friendAlerts === false;
		else user.hidePresence = !user.hidePresence;
		await saveUser(env, chatId, user);
		await toast(t(lang, 'msg_setting_saved'), false);
		const { sendProfile } = await import('../../ui/profile.js');
		return sendProfile(chatId, user, token, msgId);
	}
}
