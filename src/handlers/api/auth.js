// src/handlers/api/auth.js
import { getCorsHeaders, getSessionUser, hasPermission } from './permissions.js';

// Modular Handlers
import { handleGuestAuth, handleRegister, handleLogin, handleVerify, handleTelegramAuth, handleGoogleAuth } from './auth_handlers.js';

import {
	handleSendInboxMessage,
	handleSendInboxInvitation,
	handleGetInbox,
	handleEnqueue,
	handleDequeue,
	handleStop,
	handleNext,
	handleReport,
} from './chat_handlers.js';

import { handleLeaveRoom, handleGetRoomMember, handleJoinRoom, handleGetQualifiedLobbies, handleGetRoster } from './room_handlers.js';

import { handleMe, handleUpdateProfile } from './profile_handlers.js';

/**
 * Main Web API Router.
 */
export async function handleApiRequest(request, env, ctx) {
	const url = new URL(request.url);
	const path = url.pathname;
	const method = request.method;

	// CORS preflight handling
	if (method === 'OPTIONS') {
		return new Response(null, {
			status: 204,
			headers: getCorsHeaders(request),
		});
	}

	try {
		// --- ANONYMOUS AUTHENTICATION CHUNKS ---
		if (path === '/api/auth/guest' && method === 'POST') {
			return await handleGuestAuth(request, env);
		}
		if (path === '/api/auth/register' && method === 'POST') {
			return await handleRegister(request, env);
		}
		if (path === '/api/media/upload' && method === 'POST') {
			// 🎯 NEW ROUTE: Direct HTTP multipart media handler
			const { handleMediaUpload } = await import('./auth_handlers.js');
			return await handleMediaUpload(request, env);
		}
		if (path === '/api/media/presign' && method === 'GET') {
			const { handlePresign } = await import('./auth_handlers.js');
			return await handlePresign(request, env);
		}

		if (path.startsWith('/api/auth/device/')) {
			const { handleDeviceAuth } = await import('./device.js');
			return handleDeviceAuth(request, env, path);
		}
		if (path === '/api/auth/logout' && method === 'POST') {
			const { handleLogout } = await import('./auth_handlers.js');
			return handleLogout(request, env);
		}
		if (path === '/api/auth/resend-verification' && method === 'POST') {
			const { handleResendVerification } = await import('./auth_handlers.js');
			return handleResendVerification(request, env);
		}
		if (path === '/api/auth/delete-account' && method === 'POST') {
			const { handleDeleteAccount } = await import('./auth_handlers.js');
			return handleDeleteAccount(request, env);
		}
		if (path === '/api/auth/forgot-password' && method === 'POST') {
			const { handleForgotPassword } = await import('./auth_handlers.js');
			return handleForgotPassword(request, env, ctx);
		}
		if (path === '/api/auth/reset-password' && method === 'POST') {
			const { handleResetPassword } = await import('./auth_handlers.js');
			return handleResetPassword(request, env);
		}
		if (path === '/api/auth/login' && method === 'POST') {
			return await handleLogin(request, env);
		}
		if (path === '/api/auth/verify' && method === 'GET') {
			return await handleVerify(request, env);
		}
		if (path === '/api/auth/telegram/start' || path === '/api/auth/telegram/poll') {
			const { handleTelegramLoginApi } = await import('../../platform/telegram-login.js');
			return await handleTelegramLoginApi(request, env, path);
		}
		if (path === '/api/auth/telegram' && method === 'POST') {
			return await handleTelegramAuth(request, env);
		}
		if (path === '/api/auth/google' && method === 'POST') {
			return await handleGoogleAuth(request, env);
		}

		// --- RESOLVE CURRENT SESSION USER & PRE-FLIGHT AUTH CHECKS ---
		const user = await getSessionUser(request, env);

		// Me profile inspect requires an active session
		if (path === '/api/auth/me') {
			return await handleMe(request, env);
		}

		// --- GATED OPERATIONS: PERMISSIONS CHECK ENFORCEMENTS ---
		if (path === '/api/rooms/lobbies' && method === 'GET') {
			if (!hasPermission(user, 'read_lobbies')) {
				return new Response(JSON.stringify({ error: 'Forbidden', message: 'Verification required.' }), {
					status: 403,
					headers: getCorsHeaders(request),
				});
			}
			return await handleGetQualifiedLobbies(request, env);
		}

		if (path === '/api/rooms/roster' && method === 'GET') {
			return await handleGetRoster(request, env);
		}

		if (path === '/api/rooms/member' && method === 'GET') {
			return await handleGetRoomMember(request, env);
		}

		if (path === '/api/profile/update' && method === 'POST') {
			if (!hasPermission(user, 'edit_profile')) {
				return new Response(JSON.stringify({ error: 'Forbidden', message: 'Verification required.' }), {
					status: 403,
					headers: getCorsHeaders(request),
				});
			}
			return await handleUpdateProfile(request, env);
		}

		if (path === '/api/rooms/join' && method === 'POST') {
			if (!hasPermission(user, 'join_lounge')) {
				return new Response(JSON.stringify({ error: 'Forbidden', message: 'Verification required.' }), {
					status: 403,
					headers: getCorsHeaders(request),
				});
			}
			return await handleJoinRoom(request, env);
		}

		// Native buttons (report, block, add friend) and the home screen's live numbers.
		if (path === '/api/chat/action' && method === 'POST') return await (await import('./chat_actions.js')).handleChatAction(request, env);
		if (path === '/api/live' && method === 'GET') return await (await import('./chat_actions.js')).handleLive(request, env);

		// Parties and events (the web app's own panel; same rooms and rules as the Telegram flow).
		if (path === '/api/parties' || path.startsWith('/api/parties/')) {
			const parties = await import('./party_handlers.js');
			if (path === '/api/parties' && method === 'GET') return await parties.handleListParties(request, env);
			if (!hasPermission(user, 'join_lounge')) {
				return new Response(JSON.stringify({ error: 'Forbidden', message: 'Verification required.' }), { status: 403, headers: getCorsHeaders(request) });
			}
			if (path === '/api/parties' && method === 'POST') return await parties.handleCreateParty(request, env);
			const join = path.match(/^\/api\/parties\/([\w-]+)\/join$/);
			if (join && method === 'POST') return await parties.handleJoinParty(request, env, join[1]);
		}

		// Telegram groups that opened their room to PureTalk (platform/telegram-groups).
		if (path === '/api/communities' && method === 'GET') {
			const { openGroupsFor } = await import('../../platform/telegram-groups/index.js');
			return Response.json({ communities: await openGroupsFor(env, user) });
		}

		// Friends (the web app's page and Home strip; same presence and chat requests as Telegram).
		if (path === '/api/friends' || path.startsWith('/api/friends/')) {
			return await (await import('./friend_handlers.js')).handleFriendsApi(request, env, path, method);
		}

		// GIF search for the picker (the Giphy key stays on the server).
		if (path === '/api/gifs' && method === 'GET') {
			if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
			return await (await import('./gifs.js')).handleGifs(request, env);
		}

		// Every open server, for people choosing one (public: the web app's /servers page).
		if (path === '/api/network/directory' && method === 'GET') {
			const { publicDirectory } = await import('../../platform/federation/network.js');
			return Response.json(await publicDirectory(env), { headers: { ...getCorsHeaders(request), 'Cache-Control': 'public, max-age=60' } });
		}

		// Other servers people can visit (the web app's Network page; Telegram: 🌐 Other PureTalk servers).
		if (path === '/api/network/servers' && method === 'GET') {
			const fed = await import('../../platform/federation/home.js');
			const { serverDirectory, serverName } = { ...(await import('../../platform/federation/peers.js')), ...(await import('../../platform/federation/keys.js')) };
			const visit = user ? await fed.getVisit(env, user.id).catch(() => null) : null;
			return Response.json({ canVisit: fed.canVisit(), here: serverName(env), visiting: visit?.host_name || null, servers: fed.canVisit() ? (await serverDirectory(env)).filter((s) => s.reachable) : [] });
		}

		// The shop (the web app's Shop page; same catalog and purchases as Telegram).
		if (path === '/api/shop' || path.startsWith('/api/shop/')) {
			if (method !== 'GET' && !hasPermission(user, 'join_lounge')) {
				return new Response(JSON.stringify({ error: 'Forbidden', message: 'Confirm your email first to buy or tip.' }), { status: 403, headers: getCorsHeaders(request) });
			}
			return await (await import('./shop_handlers.js')).handleShopApi(request, env, path, method);
		}

		// Events and the schedule (the web app's Events page and Home strip; same as Telegram's What's on).
		if (path === '/api/events' || path.startsWith('/api/events/')) {
			if (method !== 'GET' && !hasPermission(user, 'join_lounge')) {
				return new Response(JSON.stringify({ error: 'Forbidden', message: 'Confirm your email first to plan or join events.' }), {
					status: 403,
					headers: getCorsHeaders(request),
				});
			}
			return await (await import('./event_handlers.js')).handleEventsApi(request, env, path, method);
		}

		// Shoutouts (the web app's page and Home strip; same posts and review as Telegram's board).
		if (path === '/api/shoutouts' || path.startsWith('/api/shoutouts/')) {
			if (method !== 'GET' && !hasPermission(user, 'join_lounge')) {
				return new Response(JSON.stringify({ error: 'Forbidden', message: 'Confirm your email first to post or answer shoutouts.' }), {
					status: 403,
					headers: getCorsHeaders(request),
				});
			}
			return await (await import('./shoutout_handlers.js')).handleShoutoutsApi(request, env, path, method);
		}

		if (path === '/api/rooms/leave' && method === 'POST') {
			return await handleLeaveRoom(request, env);
		}

		// Anonymous Inbox message delivery REST endpoint
		if (path === '/api/inbox/send' && method === 'POST') {
			if (!hasPermission(user, 'send_private_inbox')) {
				return new Response(JSON.stringify({ error: 'Forbidden', message: 'Verification required.' }), {
					status: 403,
					headers: getCorsHeaders(request),
				});
			}
			return await handleSendInboxMessage(request, env);
		}

		// Inbound chat invitation REST endpoint
		if (path === '/api/inbox/invite' && method === 'POST') {
			if (!hasPermission(user, 'send_private_inbox')) {
				return new Response(JSON.stringify({ error: 'Forbidden', message: 'Verification required.' }), {
					status: 403,
					headers: getCorsHeaders(request),
				});
			}
			return await handleSendInboxInvitation(request, env);
		}

		// Fetch and consume pending fallback inbox messages
		if (path === '/api/inbox' && method === 'GET') {
			return await handleGetInbox(request, env);
		}

		// Matchmaking Queue Handlers
		if (path === '/api/matching/enqueue' && method === 'POST') {
			if (!hasPermission(user, 'matchmaking')) {
				return new Response(JSON.stringify({ error: 'Forbidden', message: 'Verification required.' }), {
					status: 403,
					headers: getCorsHeaders(request),
				});
			}
			return await handleEnqueue(request, env);
		}

		if (path === '/api/matching/dequeue' && method === 'POST') {
			return await handleDequeue(request, env);
		}

		if (path === '/api/matching/stop' && method === 'POST') {
			return await handleStop(request, env);
		}

		if (path === '/api/matching/next' && method === 'POST') {
			if (!hasPermission(user, 'matchmaking')) {
				return new Response(JSON.stringify({ error: 'Forbidden', message: 'Verification required.' }), {
					status: 403,
					headers: getCorsHeaders(request),
				});
			}
			return await handleNext(request, env);
		}

		if (path === '/api/moderation/report' && method === 'POST') {
			return await handleReport(request, env);
		}

		return new Response(JSON.stringify({ error: 'Not Found' }), {
			status: 404,
			headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
		});
	} catch (err) {
		console.error('[API-ERROR]', err);
		return new Response(JSON.stringify({ error: 'Internal Server Error', message: err.message }), {
			status: 500,
			headers: { 'Content-Type': 'application/json', ...getCorsHeaders(request) },
		});
	}
}
