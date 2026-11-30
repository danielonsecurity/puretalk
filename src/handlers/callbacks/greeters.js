// src/handlers/callbacks/greeters.js
//
// Buttons for newcomers meeting the community (rules in src/core/greeters.js):
//   greet_<request>     "Say hi" on a room card: the first to tap gets the 1-on-1
//   wait_room_<room>    wait in that room while staying in line for a 1-on-1
//   wait_keep           keep waiting in the queue
//   looking_stop        stop looking for a 1-on-1 (while waiting in a room)

import { answerCallback, sendMessageHTML } from '../../lib/telegram.js';
import { getUser, saveUser } from '../../lib/db.js';
import { t } from '../../config/locales.js';

export async function handleGreeterCallbacks(context) {
	try {
		return await route(context);
	} finally {
		await answerCallback(context.cb.id, context.token).catch(() => {}); // no-op if already answered
	}
}

async function route(context) {
	const { env, user, data, chatId, token, cb } = context;
	const lang = user.profile?.botLang || 'en';
	const g = await import('../../core/greeters.js');
	const toast = (text, alert = true) => answerCallback(cb.id, token, text, alert);

	if (data.startsWith('greet_')) {
		const claim = await g.claimGreet(env, user, data.slice('greet_'.length));
		if (!claim.ok) return toast(claim.message);
		await toast(t(lang, 'msg_greet_connecting'), false);
		const { performConnection } = await import('./chat/join.js');
		await performConnection(chatId, user, claim.searcherId, claim.searcher, env, token, cb, { via: 'greet' });
		const greeter = await getUser(env, user.id);
		if (greeter?.partnerId === claim.searcherId) {
			await g.afterGreet(env, greeter, claim.searcher, claim.request.id, token);
		}
		return;
	}

	if (data.startsWith('wait_room_')) {
		const res = await g.waitInRoom(env, user, data.slice('wait_room_'.length), context);
		if (!res.ok) return toast(res.message);
		return;
	}

	if (data === 'wait_keep') return toast(t(lang, 'msg_keep_waiting'), false);

	if (data === 'looking_stop') {
		const fresh = (await getUser(env, user.id)) || user;
		if (!fresh.lookingSince) return toast(t(lang, 'err_wait_not_looking'));
		await g.stopLooking(env, fresh, 'cancelled', null, token);
		await saveUser(env, fresh.id, fresh);
		await toast(t(lang, 'msg_stopped_looking'), false);
		return sendMessageHTML(chatId, t(lang, 'msg_stopped_looking'), token);
	}
}
