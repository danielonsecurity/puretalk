// src/handlers/api/permissions.js
import { getUser } from '../../lib/db.js';

export function getCorsHeaders(request) {
	const origin = request.headers.get('Origin') || '*';
	return {
		'Access-Control-Allow-Origin': origin,
		'Access-Control-Allow-Methods': 'GET, POST, OPTIONS, PUT, DELETE',
		'Access-Control-Allow-Headers': 'Content-Type, Authorization',
		'Access-Control-Allow-Credentials': 'true',
	};
}

/**
 * Resolves Bearer tokens into system-level cached profiles
 */
export async function getSessionUser(request, env) {
	const authHeader = request.headers.get('Authorization');
	if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
	const sessionId = authHeader.substring(7);

	const session = await env.DB.prepare('SELECT user_id FROM user_sessions WHERE session_id = ? AND expires_at > ?')
		.bind(sessionId, Date.now())
		.first();
	if (!session) return null;

	const user = await getUser(env, session.user_id);
	if (user) user.id = session.user_id;
	return user;
}

/**
 * Access Gate Matrix: Checks user status privileges
 */
export function hasPermission(user, action) {
	const status = user?.account_status || 'guest';

	const permissions = {
		// Guests can chat, but only in lobbies and matchmaking search
		guest: ['read_lobbies', 'join_lounge', 'matchmaking', 'edit_profile'],

		// Unverified profiles can browse and check lounges, but cannot search/edit
		unverified: ['read_lobbies', 'join_lounge', 'edit_profile'],

		// Verified profiles have access to all features
		registered: ['read_lobbies', 'join_lounge', 'matchmaking', 'send_private_inbox', 'edit_profile'],
	};

	return (permissions[status] || []).includes(action);
}
