// src/handlers/callbacks/chat/polls.js
import { saveUser } from '../../../core/user.js';
import { castCustomPollVote } from '../../../core/polls.js';
import { sendMessageHTML, sendMenu, answerCallback } from '../../../lib/telegram.js';
import { t } from '../../../config/locales.js';
import { tg } from '../../../lib/telegram.js';

export async function handlePollCallbacks(context) {
	const { env, user, data, chatId, token, msgId, cb } = context;
	const lang = user.profile.botLang || 'en';

	if (data === 'poll_init') {
		if (!user.groupId) {
			return answerCallback(cb.id, token, t(lang, 'poll_err_not_in_room', { default: '❌ You must be inside a group room.' }), true);
		}

		user.awaitingInput = 'poll_title';
		user.awaitingInputTs = Date.now();
		await saveUser(env, chatId, user);

		await answerCallback(cb.id, token);
		return sendMessageHTML(
			chatId,
			t(lang, 'poll_prompt_title', {
				default: '📊 <b>Step 1/4: Poll Title/Question</b>\n\nEnter the title or question for your poll: ',
			}),
			token,
		);
	}

	if (data === 'poll_set_anon' || data === 'poll_set_public') {
		if (!user.pendingPoll) {
			return answerCallback(cb.id, token, t(lang, 'poll_err_session_expired', { default: '❌ Session expired.' }), true);
		}

		user.pendingPoll.isAnonymous = data === 'poll_set_anon';
		user.awaitingInput = 'poll_num_options';
		user.awaitingInputTs = Date.now();
		await saveUser(env, chatId, user);

		await answerCallback(cb.id, token);
		await tg('editMessageReplyMarkup', { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } }, token).catch(
			() => {},
		);

		return sendMessageHTML(
			chatId,
			t(lang, 'poll_prompt_num_options', {
				default: '📊 <b>Step 3/4: Options</b>\n\nHow many choices? (Enter 2 to 6):',
			}),
			token,
		);
	}

	if (data.startsWith('poll_vote_')) {
		const suffix = data.replace('poll_vote_', '');
		const lastUnderscore = suffix.lastIndexOf('_');
		const groupId = suffix.substring(0, lastUnderscore);
		const optionIdx = parseInt(suffix.substring(lastUnderscore + 1), 10);

		const res = await castCustomPollVote(env, groupId, chatId, optionIdx, token);

		if (res.success) {
			const toastMsg = res.changed
				? t(lang, 'poll_vote_changed_toast', { default: '🔄 Vote updated!' })
				: t(lang, 'poll_vote_registered_toast', { default: '✅ Vote registered!' });
			return answerCallback(cb.id, token, toastMsg);
		} else {
			return answerCallback(cb.id, token, t(lang, 'poll_err_not_found_toast', { default: '❌ Poll not found.' }), true);
		}
	}
}
