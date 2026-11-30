// src/handlers/api/room_handlers.js
import { saveUser, getUser } from '../../lib/db.js';
import { getCorsHeaders, getSessionUser } from './permissions.js';

const json = (request, body, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) } });

/** Roster as the web sidebar shows it (ghosts are masked per viewer). */
export async function buildDetailedRoster(env, roomId, viewer) {
	const { getRoomRoster, getObserverGhostIndex } = await import('../../lib/db.js');
	const roster = await getRoomRoster(env, roomId);
	const { listBots } = await import('../../platform/bots/index.js');
	const bots = await listBots(env);
	const out = [];
	for (const entry of roster) {
		const mId = String(entry).split('|')[0];
		if (mId === String(viewer.id)) continue;
		const mUser = await getUser(env, mId);
		if (!mUser) continue;

		const isGhost = mUser.ghostEnabled && (mUser.wallet?.isPremium || (mUser.ghostUntil || 0) > Date.now());
		const isAnon = !mUser.profile?.nickname || mUser.profile.nickname === 'identity_anon' || mUser.profile.nickname === 'Anon';
		let name = isAnon ? mUser.tempName || 'Anon' : mUser.profile.nickname;
		if (isGhost) name = `Ghost_${getObserverGhostIndex(roomId, mId, viewer.id, mUser.ghostSalt || 0)}`;

		const diff = Date.now() - (mUser.lastActionTs || 0);
		const onlineStatus = mUser.lastActionTs > 0 && diff < 300000 ? 'online' : mUser.lastActionTs > 0 && diff < 1800000 ? 'away' : 'offline';

		out.push({
			id: isGhost ? `ghost_${name}` : mId,
			botId: isGhost ? null : mUser.botId,
			name,
			gender: isGhost ? 'a' : mUser.profile?.gender || 'a',
			age: isGhost ? '?' : mUser.profile?.age || '?',
			country: isGhost ? '' : mUser.profile?.country || '',
			isPremium: !!mUser.wallet?.isPremium,
			isBot: bots.has(mId),
			botKind: bots.has(mId) ? (bots.get(mId).kind === 'external' ? 'owned' : bots.get(mId).kind === 'tg_group' ? 'group' : 'builtin') : null,
			onlineStatus,
		});
	}
	// People first, then bots.
	return out.sort((a, b) => a.isBot - b.isBot);
}

/** Joins a room through the same checks Telegram applies (lobby access rules, NSFW gate, age, capacity). */
export async function handleJoinRoom(request, env) {
	const user = await getSessionUser(request, env);
	if (!user) return json(request, { error: 'Unauthorized' }, 401);

	const body = await request.json().catch(() => ({}));
	const roomId = typeof body.roomId === 'string' ? body.roomId : '';
	if (!roomId) return json(request, { error: 'Bad Request', message: 'roomId is required.' }, 400);

	const { noteActiveTransport } = await import('../../platform/recipients.js');
	await noteActiveTransport(env, user, 'web').catch(() => {});

	// Permanent lobbies go through the same callback as the Telegram hub (it applies
	// per-lobby access rules); other rooms through the deep-link path.
	const { PERMANENT_LOBBIES } = await import('../../config/lobbies.js');
	if (PERMANENT_LOBBIES.some((l) => l.id === roomId)) {
		const { dispatchCallback } = await import('./dispatch.js');
		await dispatchCallback(env, user.id, `join_lobby_${roomId}`);
	} else {
		const { handleGroupPayload } = await import('../message.js');
		await handleGroupPayload(roomId, user.id, user, env, env.BOT_TOKEN, null);
	}

	const fresh = await getUser(env, user.id);
	if (fresh?.state !== 'in_group' || fresh.groupId !== roomId) {
		return json(request, { error: 'Forbidden', message: 'Could not join this room. Check the bot chat for details.' }, 403);
	}

	const { getRoom } = await import('../../lib/db.js');
	return json(request, {
		message: 'Joined room successfully',
		roomId,
		roster: await buildDetailedRoster(env, roomId, fresh),
		meta: (await getRoom(env, roomId)) || null,
	});
}

export async function handleGetRoster(request, env) {
	const user = await getSessionUser(request, env);
	if (!user) return json(request, { error: 'Unauthorized' }, 401);
	if (user.state !== 'in_group' || !user.groupId) return json(request, { roomId: null, roster: [] });
	return json(request, { roomId: user.groupId, roster: await buildDetailedRoster(env, user.groupId, user) });
}

export async function handleLeaveRoom(request, env) {
	const user = await getSessionUser(request, env);
	if (!user) return json(request, { error: 'Unauthorized' }, 401);
	if (user.groupId) {
		const { dispatchCallback } = await import('./dispatch.js');
		await dispatchCallback(env, user.id, 'force_stop');
	}
	return json(request, { message: 'Left room successfully' });
}

export async function handleGetRoomMember(request, env) {
	const user = await getSessionUser(request, env);
	if (!user) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });

	const url = new URL(request.url);
	const targetId = url.searchParams.get('targetId');
	if (!targetId) return new Response(JSON.stringify({ error: 'Bad Request' }), { status: 400 });

	const { getGroupMemberCardData } = await import('../../ui/roster.js');
	const cardData = await getGroupMemberCardData(env, user, targetId, user.profile?.botLang || 'en');

	if (!cardData) return new Response(JSON.stringify({ error: 'User not found' }), { status: 404 });

	return new Response(JSON.stringify({ cardData }), {
		status: 200,
		headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
	});
}

export async function handleGetQualifiedLobbies(request, env) {
	const { getFilteredRoomCount } = await import('../../lib/db.js');
	const user = await getSessionUser(request, env);
	if (!user) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });

	const lang = user.profile?.botLang || 'en';
	const { PERMANENT_LOBBIES } = await import('../../config/lobbies.js');
	const { t } = await import('../../config/locales.js');

	const qualified = [];
	for (const lobby of PERMANENT_LOBBIES) {
		if (lobby.type === 'nsfw' && !user.profile.nsfwEnabled) continue;
		if (lobby.canAccess && !lobby.canAccess(user)) continue;

		let category = 'topics';
		if (lobby.id.includes('global_') || lobby.id.includes('sfw_jail') || lobby.id.includes('nsfw_jail')) {
			category = 'general';
		} else if (
			lobby.id.includes('_asia') ||
			lobby.id.includes('_europe') ||
			lobby.id.includes('_namerica') ||
			lobby.id.includes('_india') ||
			lobby.id.includes('_usa') ||
			lobby.id.includes('_germany') ||
			lobby.id.includes('_italy') ||
			lobby.id.includes('_indonesia') ||
			lobby.id.includes('_turkey') ||
			lobby.id.includes('_saudi') ||
			lobby.id.includes('_philippines')
		) {
			category = 'regions';
		}

		const localizedName = lobby.custom ? lobby.name_key : t(lang, lobby.name_key);
		const emojiKey = lobby.id.startsWith('lobby_') ? lobby.id : `lobby_${lobby.id}`;
		const iconKey = `icon_${emojiKey}`;
		const icon = t(lang, iconKey);
		const emoji = icon && icon !== iconKey ? icon : lobby.type === 'nsfw' ? '🔞' : lobby.id.includes('jail') ? '⛓️' : '💬';

		qualified.push({
			id: lobby.id,
			name: localizedName,
			emoji: emoji,
			type: lobby.type,
			category: lobby.custom ? 'general' : category,
			staffOnly: lobby.id.endsWith('_jail'),
			members: await getFilteredRoomCount(env, lobby.id).catch(() => 0),
			max: 100,
		});
	}

	return new Response(JSON.stringify({ lobbies: qualified }), {
		status: 200,
		headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
	});
}
