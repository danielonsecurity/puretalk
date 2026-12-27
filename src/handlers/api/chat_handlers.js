// src/handlers/api/chat_handlers.js
import { saveUser, getUser, resolveIdentity } from '../../lib/db.js';
import { esc } from '../../lib/utils.js';
import { t } from '../../config/locales.js';
import { getCorsHeaders, getSessionUser } from './permissions.js';
import { dispatchCallback } from './dispatch.js';

export async function handleSendInboxMessage(request, env) {
	const user = await getSessionUser(request, env);
	if (!user) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: getCorsHeaders(request) });

	const body = await request.json().catch(() => ({}));
	const targetId = body.targetId;
	const text = body.text;

	if (!targetId || !text) {
		return new Response(JSON.stringify({ error: 'Bad Request: Missing targetId or text' }), {
			status: 400,
			headers: getCorsHeaders(request),
		});
	}

	const targetUuid = await resolveIdentity(env, targetId);
	if (!targetUuid) {
		return new Response(JSON.stringify({ error: 'Target user not found' }), { status: 404, headers: getCorsHeaders(request) });
	}

	if (targetUuid === user.id) {
		return new Response(JSON.stringify({ error: 'You cannot send messages to yourself' }), {
			status: 400,
			headers: getCorsHeaders(request),
		});
	}

	const { addInboxMessage } = await import('../../lib/db.js');
	await addInboxMessage(env, targetUuid, user.id, text.substring(0, 255), 'secret_dm');

	{
		const { sendMessageHTML } = await import('../../lib/telegram.js');
		const targetData = await getUser(env, targetUuid);
		const tLang = targetData?.profile?.botLang || 'en';

		await sendMessageHTML(targetUuid, t(tLang, 'msg_secretdm_received'), env.BOT_TOKEN, {
			reply_markup: { inline_keyboard: [[{ text: t(tLang, 'btn_view_inbox'), callback_data: 'view_inbox' }]] },
		}).catch(() => {});
	}

	return new Response(JSON.stringify({ success: true, message: 'Message delivered successfully' }), {
		status: 200,
		headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
	});
}

export async function handleSendInboxInvitation(request, env) {
	const user = await getSessionUser(request, env);
	if (!user) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: getCorsHeaders(request) });

	const body = await request.json().catch(() => ({}));
	const targetId = body.targetId;

	if (!targetId) {
		return new Response(JSON.stringify({ error: 'Bad Request: Missing targetId' }), { status: 400, headers: getCorsHeaders(request) });
	}

	const targetUuid = await resolveIdentity(env, targetId);
	if (!targetUuid) {
		return new Response(JSON.stringify({ error: 'Target user not found' }), { status: 404, headers: getCorsHeaders(request) });
	}

	if (targetUuid === user.id) {
		return new Response(JSON.stringify({ error: 'You cannot invite yourself' }), { status: 400, headers: getCorsHeaders(request) });
	}

	if (String(targetUuid).startsWith('fedfed')) {
		// A friend on another server: their server asks them.
		const { requestChat } = await import('../../core/friends.js');
		const res = await requestChat(env, user, targetUuid);
		const message = (res.message || 'Invitation delivered successfully').replace(/<[^>]+>/g, '');
		return new Response(JSON.stringify(res.ok ? { success: true, message } : { error: message }), { status: res.ok ? 200 : 400, headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) } });
	}

	const { deleteInboxMessage, addInboxMessage } = await import('../../lib/db.js');
	await deleteInboxMessage(env, targetUuid, user.id, 'chat_invite', null);

	const myName = user.profile.nickname !== 'identity_anon' ? user.profile.nickname : user.tempName;
	const inviteTxt = `🔔 <b>Chat Invitation!</b>\n\n<b>${esc(myName)}</b> has invited you to a private 1-on-1 chat!`;

	await addInboxMessage(env, targetUuid, user.id, inviteTxt, 'chat_invite');

	{
		const { sendMenuHTML } = await import('../../lib/telegram.js');
		const targetData = await getUser(env, targetUuid);
		const tLang = targetData?.profile?.botLang || 'en';

		const pushTxt = t(tLang, 'msg_direct_invite_received_alert', { name: myName }) || inviteTxt;
		const buttons = [
			[{ text: t(tLang, 'btn_accept'), callback_data: `accept_inbox_${user.id}` }],
			[{ text: t(tLang, 'btn_ignore'), callback_data: 'noop' }],
		];

		await sendMenuHTML(targetUuid, pushTxt, buttons, env.BOT_TOKEN).catch(() => {});
	}

	return new Response(JSON.stringify({ success: true, message: 'Invitation delivered successfully' }), {
		status: 200,
		headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
	});
}

export async function handleGetInbox(request, env) {
	const user = await getSessionUser(request, env);
	if (!user) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: getCorsHeaders(request) });

	const { getInboxMessages, deleteInboxMessage } = await import('../../lib/db.js');
	const messages = await getInboxMessages(env, user.id, 20);

	for (const msg of messages) {
		await deleteInboxMessage(env, user.id, msg.from, msg.type, msg.bountyId);
	}

	return new Response(JSON.stringify({ messages }), {
		status: 200,
		headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
	});
}

const json = (request, body, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) } });

// Matching endpoints run the same callbacks as the Telegram buttons.

export async function handleEnqueue(request, env) {
	const user = await getSessionUser(request, env);
	if (!user) return json(request, { error: 'Unauthorized' }, 401);
	await dispatchCallback(env, user.id, 'search_global');
	const fresh = await getUser(env, user.id);
	return json(request, { success: true, state: fresh?.state, matched: fresh?.state === 'in_1v1', searching: fresh?.state === 'searching' });
}

export async function handleDequeue(request, env) {
	const user = await getSessionUser(request, env);
	if (!user) return json(request, { error: 'Unauthorized' }, 401);
	const { dequeue } = await import('../../core/matching.js');
	await dequeue(env, user.id);
	return json(request, { success: true });
}

export async function handleStop(request, env) {
	const user = await getSessionUser(request, env);
	if (!user) return json(request, { error: 'Unauthorized' }, 401);
	await dispatchCallback(env, user.id, user.state === 'in_1v1' ? 'confirm_stop_yes' : 'force_stop');
	return json(request, { success: true });
}

export async function handleNext(request, env) {
	const user = await getSessionUser(request, env);
	if (!user) return json(request, { error: 'Unauthorized' }, 401);
	await dispatchCallback(env, user.id, user.state === 'in_1v1' ? 'confirm_skip_yes' : 'search_global');
	const fresh = await getUser(env, user.id);
	return json(request, { success: true, state: fresh?.state, matched: fresh?.state === 'in_1v1', searching: fresh?.state === 'searching' });
}

export async function handleReport(request, env) {
	const user = await getSessionUser(request, env);
	if (!user) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: getCorsHeaders(request) });

	const partnerId = user.partnerId;
	if (partnerId) {
		const body = await request.json().catch(() => ({}));
		const reason = body.reason || 'other';

		await env.DB.prepare('INSERT OR IGNORE INTO user_reports (target_id, reporter_id, reason, created_at) VALUES (?, ?, ?, ?)')
			.bind(partnerId.toString(), user.id, reason, Date.now())
			.run();

		await env.DB.prepare('UPDATE users SET reports_count = reports_count + 1 WHERE id = ?').bind(partnerId.toString()).run();
	}

	return new Response(JSON.stringify({ success: true }), {
		status: 200,
		headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
	});
}
