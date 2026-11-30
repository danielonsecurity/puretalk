// src/games/manager.js

import { resolveIdentity } from '../lib/db.js';

export const GAME_REGISTRY = {};

/**
 * Register a game module dynamically.
 */
export function registerGame(id, module) {
	GAME_REGISTRY[id] = module;
}

/**
 * Resolves a mixed user identifier (Telegram ID or UUID) into a secure system UUIDv4.
 */
export async function getSystemUuid(env, id) {
	const uuid = await resolveIdentity(env, id);
	return uuid || id.toString();
}

/**
 * Central router that receives actions from callbacks and delegates them to registered games.
 */
export async function handleGameAction(env, gameId, roomId, userId, action, data, token) {
	const module = GAME_REGISTRY[gameId];
	if (!module) {
		throw new Error(`Game engine "${gameId}" is not registered.`);
	}

	// 🛡️ SECURITY SAFEGUARD: Resolve ID to system UUID before passing it to the game module
	const playerUuid = await getSystemUuid(env, userId);
	return await module.handleAction(env, roomId, playerUuid, action, data, token);
}
