// src/handlers/api/admin.js
//
// REST API for the web admin/moderator panel (see src/admin/service.js).
// Every request is authenticated with the staff member's web session.

import * as svc from '../../admin/service.js';

const json = (data, status = 200) => Response.json(data, { status });

export async function handleAdminApi(request, env) {
	const auth = request.headers.get('Authorization') || '';
	const { sessionUserId } = await import('../../index.js');
	const userId = await sessionUserId(env, auth.replace(/^Bearer\s+/i, ''));
	if (!userId) return json({ error: 'unauthorized' }, 401);
	const { getUser } = await import('../../lib/db.js');
	const user = await getUser(env, userId);
	const role = svc.roleOf(user, env);
	if (!role) return json({ error: 'staff_only' }, 403);
	const actor = { id: userId, role, name: user.profile?.nickname || user.tempName };

	const url = new URL(request.url);
	const parts = url.pathname.split('/').filter(Boolean).slice(2).map(decodeURIComponent); // after /api/admin
	const method = request.method;
	const body = method === 'POST' ? await request.json().catch(() => ({})) : {};
	const q = Object.fromEntries(url.searchParams);

	try {
		const [section, id, action] = parts;
		if (section === 'me' && method === 'GET') {
			const { instanceSettings } = await import('../../config/instance.js');
			return json({ id: actor.id, role, name: actor.name, actions: svc.USER_ACTIONS, setup_done: !!instanceSettings().setupDone });
		}
		if (section === 'setup') {
			const { handleSetupApi } = await import('./setup.js');
			return await handleSetupApi(request, env, { role, sub: id, method, body });
		}
		if (section === 'overview' && method === 'GET') return json(await svc.overview(env, actor));
		// Every /admin and /mod command (src/admin/catalog.js), run with captured output.
		if (section === 'catalog' && method === 'GET') {
			const { catalogFor, GROUPS } = await import('../../admin/runner.js');
			return json({ groups: GROUPS, commands: catalogFor(role) });
		}
		if (section === 'run' && method === 'POST') {
			const { runCommand } = await import('../../admin/runner.js');
			return json(await runCommand(env, actor, { cmd: body.cmd, values: body.values, callback: body.callback }));
		}
		if (section === 'users') {
			if (!id && method === 'GET') return json(await svc.searchUsers(env, actor, q));
			if (id && !action && method === 'GET') return json(await svc.userDetail(env, actor, id));
			if (id && action && method === 'POST') return json(await svc.actOnUser(env, actor, id, action, body));
		}
		if (section === 'reports' && method === 'GET') return json(await svc.reportQueue(env, actor));
		if (section === 'rooms') {
			if (!id && method === 'GET') return json(await svc.rooms(env, actor));
			if (id && !action && method === 'GET') return json(await svc.roomDetail(env, actor, id));
			if (id && action === 'reset' && method === 'POST') return json(await svc.resetRoomGame(env, actor, id, body.game));
		}
		if (section === 'bots') {
			if (!id && method === 'GET') return json(await svc.botList(env, actor));
			if (id && method === 'DELETE') return json(await svc.deleteBotAsStaff(env, actor, id));
		}
		if (section === 'coins' && !id && method === 'GET') return json(await svc.coinsView(env, actor));
		if (section === 'coins' && !id && method === 'POST') return json(await svc.saveCoins(env, actor, body));
		if (section === 'bot-store') return json(await svc.botStore(env, actor, method, id, body));
		if (section === 'peers') {
			if (!id && method === 'GET') return json(await svc.peerList(env, actor));
			if (!id && method === 'POST') return json(await svc.addPeer(env, actor, body.url));
			if (id && method === 'POST' && typeof body.hidden === 'boolean') return json(await svc.setPeerHidden(env, actor, id, body.hidden));
			if (id && method === 'POST') return json(await svc.setPeerStatus(env, actor, id, body.status, body.reason));
			if (id && method === 'DELETE') return json(await svc.removePeer(env, actor, id));
		}
		if (section === 'network' && method === 'GET') return json(await (await import('../../platform/federation/network.js')).networkStats(env));
		if (section === 'federation' && method === 'POST') {
			if (id === 'options') return json(await svc.setFederationOptions(env, actor, body));
			if (id === 'mode') return json(await svc.setFederationMode(env, actor, body.mode));
			if (id === 'check') return json(await svc.checkFederation(env, actor, body.url));
			if (id === 'sync') return json(await svc.syncFederation(env, actor));
		}
		if (section === 'audit' && method === 'GET') return json(await svc.auditLog(env, actor, q));
		return json({ error: 'not_found' }, 404);
	} catch (e) {
		if (e instanceof svc.AdminError) return json({ error: e.code }, e.status);
		console.error('[ADMIN-API]', e?.stack || e);
		return json({ error: 'internal', message: e?.message }, 500);
	}
}
