// src/handlers/api/friend_handlers.js
//
// Friends for the web app: the same presence, one-tap chat and settings as
// Telegram's Friends menu (src/core/friends.js).
//
//   GET  /api/friends                 your friends, online first, plus your settings
//   POST /api/friends/<id>/chat       ask them for a 1-on-1 (live if online, else an inbox invite)
//   POST /api/friends/<id>/remove     end the friendship (both sides)
// Joining a friend's room uses POST /api/rooms/join; the settings, POST /api/profile/update.

import { getSessionUser } from './permissions.js';

const json = (data, status = 200) => Response.json(data, { status });

export async function handleFriendsApi(request, env, path, method) {
	const user = await getSessionUser(request, env);
	if (!user) return json({ error: 'Unauthorized', message: 'Log in first.' }, 401);
	const friends = await import('../../core/friends.js');
	const lang = user.profile?.botLang || 'en';

	if (path === '/api/friends' && method === 'GET') {
		const list = await friends.listFriends(env, user, lang);
		return json({
			friends: list.map((f) => ({ ...f, where: friends.presenceLine(f, lang).replace(/<[^>]+>/g, '') })),
			online: list.filter((f) => f.online).length,
			settings: { friendAlerts: user.friendAlerts !== false, hidePresence: !!user.hidePresence },
		});
	}

	const m = path.match(/^\/api\/friends\/([0-9a-zA-Z_-]+)\/(chat|remove)$/);
	if (!m || method !== 'POST') return json({ error: 'Not Found' }, 404);
	const [, id, verb] = m;

	if (verb === 'remove') {
		await friends.removeFriend(env, user, id);
		return json({ ok: true });
	}
	const { noteActiveTransport } = await import('../../platform/recipients.js');
	await noteActiveTransport(env, user, 'web').catch(() => {});
	const res = await friends.requestChat(env, user, id);
	if (!res.ok) return json({ error: res.error, message: res.message.replace(/<[^>]+>/g, '') }, res.error === 'not_found' ? 404 : 400);
	return json({ live: res.live, message: (res.message || '').replace(/<[^>]+>/g, '') });
}
