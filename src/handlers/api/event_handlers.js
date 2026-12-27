// src/handlers/api/event_handlers.js
//
// Events for the web app's Events page and Home strip. The same schedule, rules
// and review as Telegram's "📅 What's on" (src/core/events.js).
//
//   GET    /api/events?tz=<minutes ahead of UTC>   the schedule you can see, your own plans,
//                                                 where you can plan, the review queue (staff)
//   POST   /api/events                  { title, activity, place, startsAt, repeat, isPrivate }
//   POST   /api/events/<id>/rsvp        { going: true|false }
//   POST   /api/events/<id>/join        into the room (and the game's lobby) once it's on
//   DELETE /api/events/<id>[?series=1]  the host (or staff) cancels it
//   POST   /api/events/<id>/approve     staff
//   POST   /api/events/<id>/reject      staff

import { getSessionUser } from './permissions.js';
import { t } from '../../config/locales.js';

const json = (data, status = 200) => Response.json(data, { status });
const err = (status, error, message) => json({ error, message }, status);

export async function handleEventsApi(request, env, path, method) {
	const user = await getSessionUser(request, env);
	if (!user) return err(401, 'Unauthorized', 'Log in first.');
	const core = await import('../../core/events.js');
	const lang = user.profile?.botLang || 'en';
	const isStaff = !!(user.isAdmin || user.isMod);
	const url = new URL(request.url);

	if (path === '/api/events' && method === 'GET') {
		// The browser's clock, so messages from the bot show your own time too.
		const tz = parseInt(url.searchParams.get('tz'), 10);
		if (!isNaN(tz) && Math.abs(tz) <= 14 * 60 && tz !== user.tzOffset) {
			user.tzOffset = tz;
			const { saveUser } = await import('../../lib/db.js');
			await saveUser(env, user.id, user);
		}
		const view = (ev) => core.eventView(env, ev, user, lang);
		// Your plans, and finished events whose prize you still have to give.
		const unpaid = (await env.DB.prepare("SELECT id FROM events WHERE host_id = ? AND status = 'done' AND prize_status = 'held'").bind(user.id).all()).results || [];
		const mine = [...(await core.upcomingOf(env, user.id)), ...(await Promise.all(unpaid.map((r) => core.getEvent(env, r.id))))];
		return json({
			events: await Promise.all((await core.listEvents(env, user)).map(view)),
			mine: await Promise.all(mine.map(view)),
			places: (await core.placesFor(env, user, lang)).map(({ key, kind, name, type, review }) => ({ key, kind, name, type, review })),
			activities: Object.entries(core.ACTIVITIES).map(([key, a]) => ({ key, emoji: a.emoji, label: t(lang, `ev_act_${key}`), defaultTitle: core.defaultTitle(key, lang) })),
			pending: isStaff ? await Promise.all((await core.pendingEvents(env)).map(view)) : [],
			prizeAmounts: core.PRIZE_AMOUNTS,
			featurePrice: (await import('../../core/coin-rules.js')).coinRule('feature_event'),
			coins: user.wallet?.coins || 0,
			limits: { titleMin: core.TITLE_MIN, titleMax: core.TITLE_MAX, maxUpcoming: core.MAX_UPCOMING, minAheadMs: core.MIN_AHEAD_MS, maxAheadMs: core.MAX_AHEAD_MS },
			isStaff,
		});
	}

	if (path === '/api/events' && method === 'POST') {
		const body = await request.json().catch(() => ({}));
		const res = await core.createEvent(env, user, {
			title: body.title,
			activity: body.activity,
			place: body.place,
			startsAt: body.startsAt,
			repeat: body.repeat,
			isPrivate: !!body.isPrivate,
		});
		if (!res.ok) return err(400, res.error, res.message);
		return json({ status: res.status, event: await core.eventView(env, res.event, user, lang) }, 201);
	}

	const m = path.match(/^\/api\/events\/(ev_[\w]+)(?:\/(rsvp|join|approve|reject|feature|prize|give))?$/);
	if (!m) return err(404, 'Not Found');
	const [, id, verb] = m;

	if (!verb && method === 'GET') {
		await core.acceptInvite(env, user, id);
		const ev = await core.getEvent(env, id);
		const visible = ev && (ev.hostId === user.id || isStaff || (await core.listEvents(env, user, { days: 15 })).some((e) => e.id === id));
		if (!visible) return err(404, 'gone', 'That event isn\'t available any more.');
		return json({ event: await core.eventView(env, ev, user, lang) });
	}
	if (!verb && method === 'DELETE') {
		const res = await core.cancelEvent(env, user, id, { series: url.searchParams.get('series') === '1' });
		if (!res.ok) return err(res.error === 'host_only' ? 403 : 404, res.error, res.message);
		return json(res);
	}
	if (verb === 'rsvp' && method === 'POST') {
		const body = await request.json().catch(() => ({}));
		const res = await core.setRsvp(env, user, id, body.going !== false);
		if (!res.ok) return err(404, res.error, res.message);
		return json({ going: res.going, youGoing: body.going !== false });
	}
	if (verb === 'join' && method === 'POST') {
		const res = await core.goToEvent(env, user, id, null, 'web');
		if (!res.ok) return err(res.error === 'not_yet' ? 409 : 404, res.error, res.message);
		return json({ joined: res.joined, roomId: res.event.roomId });
	}
	// Coins: feature it (top of the list, announced), put up a prize, give the prize.
	if (verb === 'feature' && method === 'POST') {
		const res = await core.featureEvent(env, user, id);
		if (!res.ok) return err(res.error === 'coins' ? 402 : 400, res.error, res.message);
		return json({ event: await core.eventView(env, await core.getEvent(env, id), user, lang), coins: user.wallet.coins });
	}
	if (verb === 'prize' && method === 'POST') {
		const body = await request.json().catch(() => ({}));
		const res = await core.addPrize(env, user, id, Number(body.amount));
		if (!res.ok) return err(res.error === 'coins' ? 402 : 400, res.error, res.message);
		return json({ event: await core.eventView(env, await core.getEvent(env, id), user, lang), coins: user.wallet.coins });
	}
	if (verb === 'give' && method === 'POST') {
		const body = await request.json().catch(() => ({}));
		const res = await core.givePrize(env, user, id, Number(body.index));
		if (!res.ok) return err(400, res.error, res.message);
		return json({ winner: res.winner, amount: res.amount, event: await core.eventView(env, await core.getEvent(env, id), user, lang) });
	}
	if ((verb === 'approve' || verb === 'reject') && method === 'POST') {
		if (!isStaff) return err(403, 'Forbidden', 'Staff only.');
		const ev = await core.reviewEvent(env, id, verb === 'approve');
		if (!ev) return err(404, 'gone', 'Already reviewed.');
		return json({ status: ev.status });
	}
	return err(405, 'Method Not Allowed');
}
