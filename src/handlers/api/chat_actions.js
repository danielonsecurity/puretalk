// src/handlers/api/chat_actions.js
//
// Native buttons of the web app, run through the same flows as Telegram's:
//
//   POST /api/chat/action  { action: report|block|friend, reason?, target? }
//        target: a member id of your room, or omitted for your 1-on-1 partner.
//   GET  /api/live         how busy it is right now (for the home screen)

import { getSessionUser } from './permissions.js';
import { getRoomRoster } from '../../lib/db.js';

const json = (data, status = 200) => Response.json(data, { status });

async function resolveTarget(env, user, target) {
	if (!target) return user.state === 'in_1v1' && user.partnerId ? String(user.partnerId) : null;
	// Only someone in your current room (their id is in the roster the app already shows).
	if (!user.groupId) return null;
	const roster = await getRoomRoster(env, user.groupId);
	return roster.some((r) => String(r).split('|')[0] === String(target)) ? String(target) : null;
}

export async function handleChatAction(request, env) {
	const user = await getSessionUser(request, env);
	if (!user) return json({ error: 'Unauthorized' }, 401);
	const body = await request.json().catch(() => ({}));
	const targetId = await resolveTarget(env, user, body.target);
	if (!targetId) return json({ error: 'no_target', message: 'There is nobody to do that with right now.' }, 400);
	if (targetId === user.id) return json({ error: 'self', message: "That's you." }, 400);

	const { dispatchCallback } = await import('./dispatch.js');
	if (body.action === 'report') {
		const { REPORT_REASONS } = await import('../../config/constants.js');
		const idx = REPORT_REASONS.indexOf(String(body.reason || ''));
		if (idx < 0) return json({ error: 'bad_reason', reasons: REPORT_REASONS }, 400);
		const before = await env.DB.prepare('SELECT COUNT(*) AS n FROM user_reports WHERE target_id = ? AND reporter_id = ?').bind(targetId, user.id).first();
		await dispatchCallback(env, user.id, `report_reason_${targetId}_${idx}`);
		const after = await env.DB.prepare('SELECT COUNT(*) AS n FROM user_reports WHERE target_id = ? AND reporter_id = ?').bind(targetId, user.id).first();
		return json({ ok: true, alreadyReported: after.n === before.n && before.n > 0 });
	}
	if (body.action === 'block') {
		await dispatchCallback(env, user.id, `block_${targetId}`);
		return json({ ok: true });
	}
	if (body.action === 'friend') {
		await dispatchCallback(env, user.id, `friend_add_${targetId}`);
		return json({ ok: true });
	}
	return json({ error: 'bad_action' }, 400);
}

export async function handleLive(request, env) {
	const user = await getSessionUser(request, env);
	if (!user) return json({ error: 'Unauthorized' }, 401);
	const row = await env.DB.prepare(
		`SELECT
			SUM(CASE WHEN state = 'searching' THEN 1 ELSE 0 END) AS searching,
			SUM(CASE WHEN state = 'in_1v1' THEN 1 ELSE 0 END) AS chatting,
			SUM(CASE WHEN state = 'in_group' THEN 1 ELSE 0 END) AS in_rooms
		 FROM users WHERE id NOT LIKE 'fedfed%'`,
	).first();
	return json({ searching: row?.searching || 0, chatting: row?.chatting || 0, inRooms: row?.in_rooms || 0 });
}
