// src/handlers/api/shoutout_handlers.js
//
// Shoutouts for the web app's own page and Home strip. The same posts, prices
// and review as Telegram's board (src/core/shoutouts.js).
//
//   GET    /api/shoutouts                 live posts you can see, your own, tiers, review queue (staff)
//   POST   /api/shoutouts                 { text, tier, vibe: sfw|nsfw, action: chat|reply|room, reward }
//   POST   /api/shoutouts/<id>/answer     chat request, join the room, or claim the bounty
//   POST   /api/shoutouts/<id>/reply      { text } an anonymous reply to the poster's inbox
//   DELETE /api/shoutouts/<id>            take your own down (or any, for staff)
//   POST   /api/shoutouts/<id>/approve    staff
//   POST   /api/shoutouts/<id>/reject     staff: removes it and refunds the poster

import { getSessionUser } from './permissions.js';

const json = (data, status = 200) => Response.json(data, { status });
const err = (status, error, message) => json({ error, message }, status);

export async function handleShoutoutsApi(request, env, path, method) {
	const user = await getSessionUser(request, env);
	if (!user) return err(401, 'Unauthorized', 'Log in first.');
	const core = await import('../../core/shoutouts.js');
	const lang = user.profile?.botLang || 'en';
	const isStaff = !!(user.isAdmin || user.isMod);

	if (path === '/api/shoutouts' && method === 'GET') {
		const live = (await core.getLiveShoutouts(env, user)).filter((s) => s.tid !== user.id);
		const mine = await core.getShoutoutsOf(env, user.id);
		const pending = isStaff ? await core.getPendingShoutouts(env) : [];
		const view = (s) => core.shoutoutView(env, s, user, lang);
		return json({
			live: await Promise.all(live.filter((s) => !mine.some((m) => m.id === s.id)).map(view)),
			mine: await Promise.all(mine.map(view)),
			pending: await Promise.all(pending.map(async (s) => ({ ...(await view(s)), adult: s.adult }))),
			tiers: core.tierOptions(lang),
			coins: user.wallet?.coins || 0,
			canPostNsfw: await core.canPostNsfw(user),
			room: user.groupId ? { id: user.groupId, name: await core.roomName(env, user.groupId, lang) } : null,
			limits: { textMin: core.TEXT_MIN, textMax: core.TEXT_MAX, bountyMin: core.BOUNTY_MIN_REWARD, maxOpen: core.MAX_OPEN_PER_USER },
			isStaff,
		});
	}

	if (path === '/api/shoutouts' && method === 'POST') {
		const body = await request.json().catch(() => ({}));
		const res = await core.postShoutout(env, user, {
			text: body.text,
			tier: body.tier,
			vibe: body.vibe,
			action: body.action,
			reward: body.reward,
		});
		if (!res.ok) return err(res.error === 'coins' ? 402 : 400, res.error, res.message);
		return json({ status: res.status, shoutout: await core.shoutoutView(env, res.shoutout, user, lang) }, 201);
	}

	const m = path.match(/^\/api\/shoutouts\/(shout_[\w-]+)(?:\/(answer|reply|approve|reject))?$/);
	if (!m) return err(404, 'Not Found');
	const [, id, verb] = m;

	if (!verb && method === 'DELETE') {
		const res = await core.removeShoutout(env, id, user);
		if (!res.ok) return err(res.error === 'forbidden' ? 403 : 404, res.error, res.error === 'forbidden' ? 'Not yours.' : 'It has already ended.');
		return json({ ok: true });
	}
	if (method !== 'POST') return err(405, 'Method Not Allowed');

	if (verb === 'answer') {
		const target = await core.answerTarget(env, user, id);
		if (!target.ok) return err(target.error === 'gone' ? 404 : 400, target.error, target.message);
		if (target.kind === 'reply') return json({ kind: 'reply' }); // the page asks for the text, then calls /reply
		const { noteActiveTransport } = await import('../../platform/recipients.js');
		await noteActiveTransport(env, user, 'web').catch(() => {});
		const { dispatchCallback } = await import('./dispatch.js');
		await dispatchCallback(env, user.id, `shout_go_${id}`);
		const { getUser } = await import('../../lib/db.js');
		const fresh = await getUser(env, user.id);
		const kind = target.data.startsWith('bounty_claim_') ? 'claim' : target.data.startsWith('ping_friend_') ? 'chat' : 'room';
		return json({ kind, joined: kind === 'room' && !!fresh?.groupId && fresh.groupId === target.shoutout.roomId });
	}

	if (verb === 'reply') {
		const body = await request.json().catch(() => ({}));
		const res = await core.replyToShoutout(env, user, id, body.text);
		if (!res.ok) return err(res.error === 'gone' ? 404 : 400, res.error, res.message);
		return json({ ok: true });
	}

	if (!isStaff) return err(403, 'Forbidden', 'Moderators only.');
	if (verb === 'approve') {
		const s = await core.approveShoutout(env, id);
		return s ? json({ ok: true }) : err(404, 'not_found', 'Already reviewed.');
	}
	if (verb === 'reject') {
		const s = await core.rejectShoutout(env, id);
		return s ? json({ ok: true }) : err(404, 'not_found', 'Already reviewed.');
	}
	return err(404, 'Not Found');
}
