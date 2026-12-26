// src/handlers/api/profile_handlers.js
import { getCorsHeaders, getSessionUser } from './permissions.js';

export async function handleMe(request, env) {
	const user = await getSessionUser(request, env);
	if (!user) {
		return new Response(JSON.stringify({ error: 'Unauthorized' }), {
			status: 401,
			headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
		});
	}

	return new Response(
		JSON.stringify({
			user: {
				id: user.id,
				botId: user.botId,
				tempName: user.tempName,
				state: user.state,
				groupId: user.groupId,
				partnerId: user.partnerId,
				profile: user.profile,
				wallet: user.wallet,
				stats: user.stats,
				account_status: user.account_status,
				role: user.isAdmin ? 'admin' : user.isMod ? 'mod' : null, // staff: the app then asks /api/admin/me
			},
		}),
		{
			status: 200,
			headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
		},
	);
}

export async function handleUpdateProfile(request, env) {
	const user = await getSessionUser(request, env);
	if (!user) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });

	const body = await request.json().catch(() => ({}));

	// 🎯 ADDED: Support flagging the onboarding flow as complete
	if (body.setupCompleted !== undefined) {
		user.profile.setupCompleted = !!body.setupCompleted;
	}

	if (body.nickname !== undefined) {
		const cleanNick = body.nickname
			.replace(/<[^>]*>?/gm, '')
			.trim()
			.substring(0, 20);
		user.profile.nickname = cleanNick || 'identity_anon';
	}

	if (body.age !== undefined) {
		const parsedAge = parseInt(body.age, 10);
		if (!isNaN(parsedAge) && parsedAge >= 13 && parsedAge <= 120) {
			user.profile.age = String(parsedAge);
		}
	}
	if (body.gender !== undefined) {
		if (['m', 'w', 'd', 'a'].includes(body.gender)) {
			user.profile.gender = body.gender;
		}
	}
	if (body.bio !== undefined) {
		user.profile.bio = body.bio
			.replace(/<[^>]*>?/gm, '')
			.trim()
			.substring(0, 200);
	}
	if (body.nsfwEnabled !== undefined) {
		const { nsfwAllowed } = await import('../../config/instance.js');
		const on = !!body.nsfwEnabled && nsfwAllowed();
		user.profile.nsfwEnabled = on;
		user.profile.ageMin = on ? 18 : 13;
	}
	if (body.country !== undefined) {
		user.profile.country = body.country
			.replace(/<[^>]*>?/gm, '')
			.trim()
			.substring(0, 30);
	}

	// Friend settings (core/friends.js): alerts (daily nudge, party notices) and hiding your status.
	if (body.friendAlerts !== undefined) user.friendAlerts = !!body.friendAlerts;
	if (body.hidePresence !== undefined) user.hidePresence = !!body.hidePresence;

	const { saveUser } = await import('../../lib/db.js');
	await saveUser(env, user.id, user);

	return new Response(JSON.stringify({ success: true, user: { profile: user.profile, friendAlerts: user.friendAlerts !== false, hidePresence: !!user.hidePresence } }), {
		status: 200,
		headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
	});
}
