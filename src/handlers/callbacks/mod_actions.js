// src/handlers/callbacks/mod_actions.js
import { getUser, saveUser } from '../../lib/db.js'; // Relational imports
import { sendMessageHTML, answerCallback } from '../../lib/telegram.js';
import { leaveGroup } from '../../core/groups.js';
import { t } from '../../config/locales.js';

export async function handleModActions({ env, user, data, chatId, token, cb }) {
	const lang = user.profile.botLang || 'en';
	const parts = data.split('_');
	const action = parts[1];
	const targetTID = parts[2];

	if (targetTID === chatId.toString()) {
		return answerCallback(cb.id, token, '❌ You cannot perform this action on yourself.', true);
	}

	let target = await getUser(env, targetTID); // Relational profile lookup
	if (!target) return answerCallback(cb.id, token, t(lang, 'err_resolve_target'), true);

	if (action === 'warn') {
		await sendMessageHTML(targetTID, t(target.profile?.botLang || 'en', 'msg_mod_warn'), token).catch(() => {});
		return answerCallback(cb.id, token, t(lang, 'msg_mod_warn_toast'), true);
	}

	if (action === 'ban') {
		if (target.isAdmin || target.isMod) return answerCallback(cb.id, token, t(lang, 'err_mod_denied_staff'), true);

		const moderatorIdentity = user.botId || chatId;

		// Safely execute ban and disconnect active chat sessions
		const { executeBan } = await import('../../core/user.js');
		await executeBan(env, targetTID, 'MOD_CLICK_BAN', moderatorIdentity, token);

		await sendMessageHTML(targetTID, t(target.profile?.botLang || 'en', 'msg_mod_ban_target'), token).catch(() => {});
		return answerCallback(cb.id, token, t(lang, 'msg_mod_ban_toast'), true);
	}
}
