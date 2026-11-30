// src/handlers/relay/mentions.js
//
// @mentions in rooms. "@Name" (or "@Ghost_12" for a ghost, as the sender sees
// it) that matches someone in the room gives that person a 🔔 copy. The "@" gets
// a word joiner after it so Telegram doesn't turn it into a link to an unrelated
// Telegram account with that username.

import { getUser, getObserverGhostIndex } from '../../lib/db.js';

const TOKEN_RE = /@([\p{L}\p{N}_.-]{2,32})/gu;
const WORD_JOINER = '⁠';

const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, '_');

function visibleName(u) {
	const n = u?.profile?.nickname;
	return n && n !== 'identity_anon' && n !== 'Anon' ? n : u?.tempName || '';
}

/**
 * @returns {Promise<{ ids: Set<string>, tokens: string[] }>} mentioned member ids and the @tokens that matched
 */
export async function resolveMentions(env, text, memberIds, sender, roomId) {
	const empty = { ids: new Set(), tokens: [] };
	if (!text || !text.includes('@')) return empty;
	const wanted = new Map();
	for (const m of text.matchAll(TOKEN_RE)) wanted.set(norm(m[1]), m[1]);
	if (!wanted.size) return empty;

	const ids = new Set();
	const tokens = new Set();
	for (const id of memberIds) {
		if (String(id) === String(sender.id)) continue;
		const u = await getUser(env, id);
		if (!u) continue;
		const ghost = u.ghostEnabled && (u.wallet?.isPremium || (u.ghostUntil || 0) > Date.now());
		// Ghosts are addressed by the Ghost_N name the sender sees for them.
		const names = ghost ? [`Ghost_${getObserverGhostIndex(roomId, u.id, sender.id, u.ghostSalt || 0)}`] : [visibleName(u)];
		for (const name of names) {
			const key = norm(name);
			if (key && wanted.has(key)) {
				ids.add(String(id));
				tokens.add(wanted.get(key));
			}
		}
	}
	return { ids, tokens: [...tokens] };
}

/** Bolds matched @mentions in already-escaped HTML and stops Telegram from linking them. */
export function renderMentions(html, tokens) {
	let out = html;
	for (const token of tokens) {
		const re = new RegExp(`@${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_])`, 'gu');
		out = out.replace(re, `<b>@${WORD_JOINER}${token}</b>`);
	}
	return out;
}
