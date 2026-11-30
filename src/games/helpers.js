// src/games/helpers.js

import { getUser } from '../lib/db.js';
import { TRUTH_COUNT_SFW, DARE_COUNT_SFW, TRUTH_COUNT_NSFW, DARE_COUNT_NSFW } from '../config/constants.js';
import { t } from '../config/locales.js';

/**
 * Standard 52-card deck builder
 */
export function createDeck() {
	const suits = ['♥️', '♦️', '♣️', '♠️'];
	const values = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
	const deck = [];
	for (const suit of suits) {
		for (const value of values) {
			deck.push({ suit, value });
		}
	}
	for (let i = deck.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1));
		[deck[i], deck[j]] = [deck[j], deck[i]];
	}
	return deck;
}

/**
 * Weighted Spin-the-Bottle lottery drum
 */
export async function spinBottle(env, groupId, lastVictimId = null, providedRoster = null) {
	const roster = providedRoster || (await (await import('../core/groups.js')).getRoster(env, groupId));
	if (!roster || roster.length < 2) return null;

	let candidates = [];
	const now = Date.now();

	for (const item of roster) {
		if (!item) continue;
		const mId = item.includes('|') ? item.split('|')[0] : item;
		const u = await getUser(env, mId);
		if (u) candidates.push({ id: mId, data: u });
	}

	const timestamps = candidates.map((c) => c.data.lastActionTs || 0).filter((ts) => ts > 0);
	if (timestamps.length >= 2) {
		const maxTimestamp = Math.max(...timestamps);
		const fourHours = 4 * 60 * 60 * 1000;
		const freshCandidates = candidates.filter((c) => {
			const lastSeen = c.data.lastActionTs || 0;
			return now - lastSeen < fourHours && maxTimestamp - lastSeen < fourHours;
		});
		if (freshCandidates.length >= 2) candidates = freshCandidates;
	}

	if (candidates.length > 1 && lastVictimId) {
		const filtered = candidates.filter((c) => c.id.toString() !== lastVictimId.toString());
		if (filtered.length > 0) candidates = filtered;
	}

	if (candidates.length === 0) return null;
	if (candidates.length === 1) return candidates[0];

	const drum = [];
	for (const c of candidates) {
		const lastSeen = c.data.lastActionTs || 0;
		const diff = now - lastSeen;
		let weight = 1;

		if (lastSeen > 0) {
			if (diff < 15 * 60 * 1000) weight = 8;
			else if (diff < 60 * 60 * 1000) weight = 4;
			else if (diff < 4 * 60 * 60 * 1000) weight = 2;
		}

		for (let i = 0; i < weight; i++) {
			drum.push(c);
		}
	}

	if (drum.length === 0) return candidates[0];
	return drum[Math.floor(Math.random() * drum.length)];
}

export function getTaskByIndex(type = 'truth', index = 0, lang = 'en', isNsfw = false) {
	const key = `${isNsfw ? 'nsfw_' : ''}${type}_${index}`;
	return t(lang, key) || t('en', key) || t(lang, 'err_no_task_found');
}

export async function getNextTaskPair(env, groupId, isNsfw = false) {
	const stateRow = await env.DB.prepare('SELECT * FROM room_game_states WHERE room_id = ?').bind(groupId).first();
	const state = stateRow
		? {
				usedTruths: JSON.parse(stateRow.used_truths || '[]'),
				usedDares: JSON.parse(stateRow.used_dares || '[]'),
				usedNsfwTruths: JSON.parse(stateRow.used_nsfw_truths || '[]'),
				usedNsfwDares: JSON.parse(stateRow.used_nsfw_dares || '[]'),
			}
		: { usedTruths: [], usedDares: [], usedNsfwTruths: [], usedNsfwDares: [] };

	const pickUnused = (usedList, maxLimit) => {
		const available = [];
		for (let i = 0; i < maxLimit; i++) {
			if (!usedList.includes(i)) available.push(i);
		}
		if (available.length === 0) {
			usedList.length = 0;
			const first = Math.floor(Math.random() * maxLimit);
			usedList.push(first);
			return first;
		}
		const picked = available[Math.floor(Math.random() * available.length)];
		usedList.push(picked);
		return picked;
	};

	const truthKey = isNsfw ? 'usedNsfwTruths' : 'usedTruths';
	const dareKey = isNsfw ? 'usedNsfwDares' : 'usedDares';

	const truthIdx = pickUnused(state[truthKey], isNsfw ? TRUTH_COUNT_NSFW : TRUTH_COUNT_SFW);
	const dareIdx = pickUnused(state[dareKey], isNsfw ? DARE_COUNT_NSFW : DARE_COUNT_SFW);

	if (!groupId.startsWith('1v1')) {
		await env.DB.prepare(
			`INSERT INTO room_game_states (room_id, used_truths, used_dares, used_nsfw_truths, used_nsfw_dares)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(room_id) DO UPDATE SET
				used_truths = excluded.used_truths, used_dares = excluded.used_dares,
				used_nsfw_truths = excluded.used_nsfw_truths, used_nsfw_dares = excluded.used_nsfw_dares`,
		)
			.bind(
				groupId,
				JSON.stringify(state.usedTruths),
				JSON.stringify(state.usedDares),
				JSON.stringify(state.usedNsfwTruths),
				JSON.stringify(state.usedNsfwDares),
			)
			.run();
	}

	return { truthIdx, dareIdx };
}

export function getRandomTaskIndex(type = 'truth', isNsfw = false) {
	const limit = type === 'truth' ? (isNsfw ? TRUTH_COUNT_NSFW : TRUTH_COUNT_SFW) : isNsfw ? DARE_COUNT_NSFW : DARE_COUNT_SFW;
	return Math.floor(Math.random() * limit);
}

/** Name shown in games: a real nickname, else the anonymous temp name. */
export function playerName(u, fallback = 'Anon') {
	if (!u) return fallback;
	const nick = u.profile?.nickname;
	if (nick && nick !== 'identity_anon' && nick !== 'Anon') return nick;
	return u.tempName || fallback;
}
