// src/handlers/api/party_handlers.js
//
// Parties and events for the web app's own panel. The same rooms, rules and
// messages as the Telegram flow (Hub -> Party Central): this only adds a list
// and a form, then runs the existing callbacks.
//
//   GET  /api/parties            live and upcoming public parties, plus your own
//   POST /api/parties            { topic, type: sfw|nsfw, private, startIn (minutes) }
//   POST /api/parties/<id>/join  join a live party, or RSVP to an upcoming one

import { getSessionUser } from './permissions.js';
import { getActiveGroupIds, getRoom, getRoomRoster, saveRoom, saveUser } from '../../lib/db.js';
import { startLink } from '../../lib/links.js';
import { t } from '../../config/locales.js';
import { MAX_PARTY_SIZE, clampPartyCapacity } from '../../config/constants.js';

function json(request, data, status = 200) {
	return Response.json(data, { status });
}

async function partyView(env, user, id, meta) {
	const { getPartyRsvpRoster } = await import('../../lib/db.js');
	const roster = await getRoomRoster(env, id);
	const rsvps = await getPartyRsvpRoster(env, id).catch(() => []);
	const lang = user.profile?.botLang || 'en';
	return {
		id,
		name: meta.topic?.startsWith('ib_') ? t(lang, meta.topic) : meta.topic || t(lang, 'label_untitled'),
		type: meta.type === 'nsfw' ? 'nsfw' : 'sfw',
		status: meta.status === 'scheduled' ? 'scheduled' : 'live',
		startsAt: meta.startTime || null,
		members: roster.length,
		rsvps: rsvps.length,
		max: meta.limitOverride || MAX_PARTY_SIZE,
		isPrivate: !!meta.isPrivate,
		isHost: meta.hostId === user.id,
		rsvped: rsvps.some((r) => String(r).split('|')[0] === user.id),
		inside: user.groupId === id,
		link: startLink(id),
	};
}

export async function handleListParties(request, env) {
	const user = await getSessionUser(request, env);
	if (!user) return json(request, { error: 'Unauthorized' }, 401);
	const { nsfwAllowed } = await import('../../config/instance.js');
	const parties = [];
	const mine = [];
	for (const id of await getActiveGroupIds(env)) {
		if (!id?.startsWith('party_')) continue;
		const meta = await getRoom(env, id);
		if (!meta) continue;
		const isHost = meta.hostId === user.id;
		if ((meta.blacklisted || []).includes(user.id)) continue;
		if (meta.type === 'nsfw' && (!user.profile?.nsfwEnabled || !nsfwAllowed()) && !isHost) continue;
		const view = await partyView(env, user, id, meta);
		if (isHost) mine.push(view);
		else if (!meta.isPrivate) parties.push(view);
	}
	const order = (a, b) => (a.status === b.status ? (a.startsAt || 0) - (b.startsAt || 0) : a.status === 'live' ? -1 : 1);
	const { PARTY_TIME_OPTIONS } = await import('../../config/constants.js');
	return json(request, {
		parties: parties.sort(order),
		mine: mine.sort(order),
		canHostNsfw: !!user.profile?.nsfwEnabled && nsfwAllowed(),
		startOptions: PARTY_TIME_OPTIONS.map((o) => ({ mins: o.mins, label: t(user.profile?.botLang || 'en', o.label) })),
	});
}

export async function handleCreateParty(request, env) {
	const user = await getSessionUser(request, env);
	if (!user) return json(request, { error: 'Unauthorized' }, 401);
	const body = await request.json().catch(() => ({}));
	const topic = String(body.topic || '')
		.replace(/<[^>]*>?/g, '')
		.trim()
		.slice(0, 50);
	if (!topic) return json(request, { error: 'Bad Request', message: 'Give your party a name.' }, 400);
	const type = body.type === 'nsfw' ? 'nsfw' : 'sfw';
	const { nsfwAllowed } = await import('../../config/instance.js');
	if (type === 'nsfw' && (!user.profile?.nsfwEnabled || !nsfwAllowed())) {
		return json(request, { error: 'Forbidden', message: 'Turn on NSFW in your profile (adults only) to host an 18+ party.' }, 403);
	}
	const { PARTY_TIME_OPTIONS } = await import('../../config/constants.js');
	const option = PARTY_TIME_OPTIONS.find((o) => o.mins === Number(body.startIn)) || PARTY_TIME_OPTIONS[0];

	// How many people can be inside at once (2–100); left out, the party opens at the default.
	const capacity = clampPartyCapacity(body.capacity ?? body.maxSize);

	// Exactly what the Telegram flow does (host_party_* -> topic -> host_vis_* -> host_time_*).
	user.pendingParty = { type, topic, isPrivate: !!body.private, capacity };
	await saveUser(env, user.id, user);
	const { noteActiveTransport } = await import('../../platform/recipients.js');
	await noteActiveTransport(env, user, 'web').catch(() => {});
	const { dispatchCallback } = await import('./dispatch.js');
	await dispatchCallback(env, user.id, `host_time_${PARTY_TIME_OPTIONS.indexOf(option)}`);

	const { getUser } = await import('../../lib/db.js');
	const fresh = await getUser(env, user.id);
	// The newest party this user hosts.
	let created = null;
	for (const id of (await getActiveGroupIds(env)).filter((g) => g?.startsWith('party_'))) {
		const meta = await getRoom(env, id);
		if (meta?.hostId === user.id && meta.topic === topic && (!created || meta.createdAt > created.meta.createdAt)) created = { id, meta };
	}
	if (!created) return json(request, { error: 'Failed', message: 'The party could not be created. Check the bot chat for details.' }, 500);
	if (created.meta.isPrivate !== !!body.private) {
		created.meta.isPrivate = !!body.private;
		await saveRoom(env, created.id, created.meta);
	}
	return json(request, { party: await partyView(env, fresh, created.id, created.meta), joined: fresh.groupId === created.id });
}

export async function handleJoinParty(request, env, partyId) {
	const user = await getSessionUser(request, env);
	if (!user) return json(request, { error: 'Unauthorized' }, 401);
	if (!/^party_[\w-]+$/.test(partyId)) return json(request, { error: 'Bad Request' }, 400);
	const meta = await getRoom(env, partyId);
	if (!meta) return json(request, { error: 'Not Found', message: 'This party is over.' }, 404);
	const { noteActiveTransport } = await import('../../platform/recipients.js');
	await noteActiveTransport(env, user, 'web').catch(() => {});
	const { dispatchCallback } = await import('./dispatch.js');
	await dispatchCallback(env, user.id, `party_join_direct_${partyId}`);
	const { getUser } = await import('../../lib/db.js');
	const fresh = await getUser(env, user.id);
	return json(request, { party: await partyView(env, fresh, partyId, (await getRoom(env, partyId)) || meta), joined: fresh.groupId === partyId });
}
