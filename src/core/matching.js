// src/core/matching.js

const ALLOW_CROSS_NSFW_SFW = true; // Match SFW and NSFW users together
const DISABLE_REMATCH_COOLDOWN = true; // Let users rematch the same partner again

import { getUser, saveUser, resolveIdentity } from '../lib/db.js';
import { t } from '../config/locales.js';
import { esc } from '../lib/utils.js';
import { sendMessageHTML } from '../lib/telegram.js';

// ============================================================
// PREFERENCE CHECK
// ============================================================
export function prefMatches(prefArr, theirGender) {
	if (!Array.isArray(prefArr) || prefArr.length === 0) return true;
	return prefArr.includes(theirGender);
}

// ============================================================
// AGE-RANGE CHECK
// ============================================================
export function ageInRange(theirAgeStr, minAge, maxAge) {
	const n = parseInt(theirAgeStr, 10);
	if (isNaN(n)) return true;
	if (typeof minAge === 'number' && n < minAge) return false;
	if (typeof maxAge === 'number' && n > maxAge) return false;
	return true;
}

// ============================================================
// FIND A MATCH (Core Engine)
// ============================================================
/**
 * @param {{ remote?: string }} opts remote: for someone on that server. Only people waiting in the
 *   queue here (visitors too, unless that server is their home), and nothing about them changes until the match is confirmed.
 */
export async function findMatch(env, chatId, user, { remote = null } = {}) {
	const { GENDERS } = await import('../config/constants.js');

	const useMyFilters = user.wallet?.oneShotFilter === true;
	const gendersToScan = useMyFilters ? user.profile.genderPref || GENDERS : GENDERS;

	// 🎯 UNIFIED RESOLUTION: Always find your own system UUID
	const myUuid = await resolveIdentity(env, chatId);
	const myTID = myUuid || chatId.toString();

	const genderPlaceholders = gendersToScan.map(() => '?').join(', ');

	const { results } = await env.DB.prepare(
		`SELECT id FROM users
		 WHERE ${remote ? "state = 'searching' AND id NOT IN (SELECT user_id FROM fed_accounts WHERE peer = ?)" : "(state = 'searching' OR (state = 'in_group' AND looking_since > 0))"} AND gender IN (${genderPlaceholders}) AND id != ?
		   AND id NOT IN (SELECT user_id FROM jail_sentences WHERE expires_at = 0 OR expires_at > ?)
		 ORDER BY (boost_until > ?) DESC`, // a match boost (shop) puts you first
	)
		.bind(...(remote ? [remote] : []), ...gendersToScan, myTID, Date.now(), Date.now())
		.all();

	for (const row of results) {
		const candId = row.id; // Already a UUID from database

		const isSkippedRow = await env.DB.prepare('SELECT 1 FROM match_skips WHERE user_id = ? AND skipped_id = ? LIMIT 1')
			.bind(myTID, candId)
			.first();
		if (isSkippedRow) continue;

		const amISkippedRow = await env.DB.prepare('SELECT 1 FROM match_skips WHERE user_id = ? AND skipped_id = ? LIMIT 1')
			.bind(candId, myTID)
			.first();
		if (amISkippedRow) continue;

		let cand = await getUser(env, candId);

		// Waiting in a room (greeters.js) still counts as looking.
		const waitingInRoom = cand?.state === 'in_group' && cand.lookingSince > 0;
		if (cand && cand.state === 'in_group' && !waitingInRoom) {
			console.log(`[SWEEPER] Ejecting ${candId} from search (User is in group)`);
			await dequeue(env, candId);
			continue;
		}

		if (!cand || (cand.state !== 'searching' && !waitingInRoom)) {
			continue;
		}

		const myAge = parseInt(user.profile.age, 10);
		const theirAge = parseInt(cand.profile.age, 10);
		const iAmMinor = !isNaN(myAge) && myAge < 18;
		const theyAreMinor = !isNaN(theirAge) && theirAge < 18;
		const involvesMinor = iAmMinor || theyAreMinor;

		// Safety: never pair a minor with anyone who has NSFW enabled.
		if (involvesMinor && (user.profile.nsfwEnabled || cand.profile.nsfwEnabled)) {
			continue;
		}

		if (!ALLOW_CROSS_NSFW_SFW) {
			if (user.profile.nsfwEnabled !== cand.profile.nsfwEnabled) continue;
		}

		/* if (user.profile.nsfwEnabled !== cand.profile.nsfwEnabled) continue; */
		if ((user.blocked || []).includes(candId) || (cand.blocked || []).includes(myTID)) continue;
		if (!DISABLE_REMATCH_COOLDOWN) {
			if (cand.lastPartner === myTID) continue;
		}

		let iAcceptThem = true;
		let iAgeOk = true;
		let theyAcceptMe = true;
		let theyAgeOk = true;

		if (useMyFilters) {
			iAcceptThem = prefMatches(user.profile.genderPref, cand.profile.gender);
			iAgeOk = ageInRange(cand.profile.age, user.profile.ageMin, user.profile.ageMax);
		}

		const candUsesFilters = cand.wallet?.oneShotFilter === true;
		if (candUsesFilters) {
			theyAcceptMe = prefMatches(cand.profile.genderPref, user.profile.gender);
			theyAgeOk = ageInRange(user.profile.age, cand.profile.ageMin, cand.profile.ageMax);
		}

		if (iAcceptThem && theyAcceptMe && iAgeOk && theyAgeOk) {
			if (remote) return candId;
			user.wallet.oneShotFilter = false;
			if (cand.wallet?.oneShotFilter) {
				cand.wallet.oneShotFilter = false;
				await saveUser(env, candId, cand);
			}

			return candId;
		}
	}
	return null;
}

// ============================================================
// QUEUE MANAGEMENT
// ============================================================
export async function enqueue(env, chatId, user) {
	user.state = 'searching';
	const { startLooking } = await import('./greeters.js');
	await startLooking(env, user);
	await saveUser(env, chatId, user);
}

export async function dequeue(env, chatId) {
	let u = await getUser(env, chatId);
	if (u && u.state === 'searching') {
		u.state = 'idle';
		await saveUser(env, chatId, u);
	}
}

export async function lobbySnapshot(env) {
	const { GENDERS } = await import('../config/constants.js');
	const out = {};
	let total = 0;

	for (const g of GENDERS) {
		const row = await env.DB.prepare("SELECT COUNT(*) as count FROM users WHERE state = 'searching' AND gender = ?").bind(g).first();
		const count = row ? row.count : 0;
		out[g] = count;
		total += count;
	}
	out._total = total;
	return out;
}

export async function clearAllLobbies(env) {
	const res = await env.DB.prepare("UPDATE users SET state = 'idle' WHERE state = 'searching'").run();
	return res?.meta?.changes || 0;
}

// ============================================================
// MATCH ALERTS (Idle User Engagement)
// ============================================================
globalThis.recentAlerts = globalThis.recentAlerts || new Map();

const ALERT_ACTIVE_MS = 30 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** 0: on in the last 10 minutes, 1: hour, 2: day, 3: week, 4: month. */
const awayTier = (ms) => [HOUR_MS / 6, HOUR_MS, 24 * HOUR_MS, 7 * 24 * HOUR_MS].filter((limit) => ms > limit).length;

/**
 * Who to tell that someone is looking for a 1-on-1, most recently active first. Only
 * people: never bots, accounts that blocked the bot or were closed, Telegram group
 * members who never opened the bot, or anyone away for a month. Adults hear about
 * adults and teens about teens, like the room cards (greeters.js).
 */
export async function alertCandidates(env, searcherId, searcher, now = Date.now()) {
	const myAge = parseInt(searcher.profile?.age, 10);
	if (isNaN(myAge)) return [];
	const { getLobbyIds } = await import('../config/lobbies.js');
	const lobbies = getLobbyIds();
	const { calculateTrustScore } = await import('./user.js');
	const { results } = await env.DB.prepare(
		`SELECT u.id, u.bot_id, u.state, u.group_id, u.last_action_ts FROM users u
		 WHERE u.id != ? AND u.state IN ('idle', 'in_group') AND u.last_action_ts > ?
		   AND CAST(u.age AS INTEGER) ${myAge >= 18 ? '>= 18' : 'BETWEEN 1 AND 17'}
		   AND COALESCE(u.group_only, 0) = 0 AND u.id NOT LIKE 'fedfed%'
		   AND u.id NOT IN (SELECT user_id FROM bots)
		   AND u.id NOT IN (SELECT user_id FROM banned_users)
		   AND u.id NOT IN (SELECT user_id FROM jail_sentences WHERE expires_at = 0 OR expires_at > ?)
		   AND u.id NOT IN (SELECT blocked_id FROM blocks WHERE user_id = ?)
		   AND u.id NOT IN (SELECT user_id FROM blocks WHERE blocked_id = ?)
		   AND NOT EXISTS (SELECT 1 FROM cooldowns c WHERE c.key = 'last_alert_to:' || u.id AND c.expires_at > ?)
		 ORDER BY u.last_action_ts DESC LIMIT 100`,
	)
		.bind(searcherId, now - ALERT_ACTIVE_MS, now, searcherId, searcherId, now)
		.all();

	const out = [];
	for (const row of results || []) {
		if (row.state === 'in_group' && !lobbies.includes(row.group_id)) continue;
		if (globalThis.recentAlerts.get(row.id) > now) continue;
		const cand = await getUser(env, row.id);
		if (!cand || searcher.lastPartner === row.id) continue;
		if (!!searcher.profile.nsfwEnabled !== !!cand.profile.nsfwEnabled) continue;
		if (searcher.wallet?.oneShotFilter || searcher.wallet?.one_shot_filter) {
			if (!prefMatches(searcher.profile.genderPref, cand.profile?.gender) || !ageInRange(cand.profile?.age, searcher.profile.ageMin, searcher.profile.ageMax)) continue;
		}
		if (cand.wallet?.one_shot_filter) {
			if (!prefMatches(cand.profile?.genderPref, searcher.profile.gender) || !ageInRange(searcher.profile.age, cand.profile?.ageMin, cand.profile?.ageMax)) continue;
		}
		let score = parseFloat(calculateTrustScore(cand)) || 0;
		if (cand.wallet?.isPremium) score += 5;
		if (cand.state === 'in_group') score += 2;
		out.push({ id: row.id, botId: row.bot_id || 'no_alias', data: cand, tier: awayTier(now - row.last_action_ts), score });
	}
	return out.sort((x, y) => x.tier - y.tier || y.score - x.score);
}

export async function notifyBestCandidate(env, searcherId, searcherUser, token) {
	// 🎯 UNIFIED RESOLUTION: Support both Telegram IDs and UUIDs
	const searcherUuid = await resolveIdentity(env, searcherId);
	if (!searcherUuid) return;

	const lockKey = `last_alert:${searcherUuid}`;
	const nowTs = Date.now();

	// Clean up expired memory locks to prevent memory leaks
	for (const [key, expiresAt] of globalThis.recentAlerts.entries()) {
		if (nowTs >= expiresAt) {
			globalThis.recentAlerts.delete(key);
		}
	}

	// 1. Clean up the searcher's campaign lock if it has expired (2 minutes)
	await env.DB.prepare('DELETE FROM cooldowns WHERE key = ? AND CAST(expires_at AS INTEGER) <= CAST(? AS INTEGER)')
		.bind(lockKey, nowTs)
		.run();

	// 2. Attempt to atomically acquire the campaign lock
	try {
		await env.DB.prepare('INSERT INTO cooldowns (key, expires_at) VALUES (?, ?)')
			.bind(lockKey, nowTs + 120000) // 2-minute campaign cooldown
			.run();
	} catch (e) {
		console.log(`[CAMPAIGN-LOCK] Skipped duplicate concurrent campaign for searcher ${searcherUuid}`);
		return;
	}

	const candidates = await alertCandidates(env, searcherUuid, searcherUser, nowTs);
	if (candidates.length === 0) return;

	const { sleep } = await import('../lib/utils.js');
	const maxCampaignSize = Math.min(candidates.length, 3);

	for (let i = 0; i < maxCampaignSize; i++) {
		const cand = candidates[i];

		const freshSearcher = await getUser(env, searcherUuid);
		if (!freshSearcher || freshSearcher.state !== 'searching') break;

		const recipientCooldownDuration = 12 * 60 * 60 * 1000;
		const expiresAtValue = nowTs + recipientCooldownDuration;

		const candUidStr = cand.id.toString();
		const candBotIdStr = cand.botId.toString();

		await env.DB.batch([
			env.DB.prepare('INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES (?, ?)').bind(
				`last_alert_to:${candUidStr}`,
				expiresAtValue,
			),
			env.DB.prepare('INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES (?, ?)').bind(
				`last_alert_to:${candBotIdStr}`,
				expiresAtValue,
			),
		]).catch(() => {});

		globalThis.recentAlerts.set(candUidStr, expiresAtValue);
		globalThis.recentAlerts.set(candBotIdStr, expiresAtValue);

		const lang = cand.data.profile?.botLang || 'en';

		const searcherName = t(lang, 'label_someone', { default: 'Someone' });
		const searcherVibe = searcherUser.profile.mood ? t(lang, `mood_${searcherUser.profile.mood}`) : t(lang, 'label_chatting');

		const txt = t(lang, 'msg_match_alert', { name: esc(searcherName), vibe: searcherVibe });

		const buttons = [[{ text: t(lang, 'btn_connect_now'), callback_data: `connect_campaign_${searcherUser.botId}` }]];

		// Outbound Telegram message automatically resolved in the telegram.js library
		await sendMessageHTML(cand.id, txt, token, { reply_markup: { inline_keyboard: buttons } }).catch(() => {});

		if (i < maxCampaignSize - 1) {
			await sleep(5000);
		}
	}
}

export async function purgeStale1v1s(env, token) {
	const now = Date.now();
	const { saveUser } = await import('./user.js');

	const { results: active1v1Users } = await env.DB.prepare("SELECT id FROM users WHERE state = 'in_1v1'").all();

	const processedPairs = new Set();
	let dissolvedCount = 0;

	for (const row of active1v1Users) {
		const uid = row.id;
		let u = await getUser(env, uid);
		if (!u || u.state !== 'in_1v1' || !u.partnerId) continue;

		const pairKey = [uid, u.partnerId].sort().join(':');
		if (processedPairs.has(pairKey)) continue;
		processedPairs.add(pairKey);

		let pData = await getUser(env, u.partnerId);
		if (pData && pData.state === 'in_1v1' && pData.partnerId === uid) {
			const lastActionA = u.lastActionTs || u.createdAt || 0;
			const lastActionB = pData.lastActionTs || pData.createdAt || 0;
			const mostRecentAction = Math.max(lastActionA, lastActionB);

			const silenceDurationMs = now - mostRecentAction;
			const twelveHoursMs = 12 * 60 * 60 * 1000;

			if (silenceDurationMs > twelveHoursMs) {
				console.log(`[SWEEPER] Dissolving stale 1v1 chat between ${uid} and ${u.partnerId}`);

				const originalPartnerId = u.partnerId;

				u.state = 'idle';
				u.partnerId = null;
				u.lastPartner = originalPartnerId;

				pData.state = 'idle';
				pData.partnerId = null;
				pData.lastPartner = uid;

				await saveUser(env, uid, u);
				await saveUser(env, originalPartnerId, pData);

				const langA = u.profile?.botLang || 'en';
				const langB = pData.profile?.botLang || 'en';

				const msgA = t(langA, 'msg_chat_closed_inactivity', {
					default:
						'💤 <b>Chat closed due to inactivity:</b> Your session was automatically closed because both players were away. Type /menu to find a new active partner!',
				});
				const msgB = t(langB, 'msg_chat_closed_inactivity', {
					default:
						'💤 <b>Chat closed due to inactivity:</b> Your session was automatically closed because both players were away. Type /menu to find a new active partner!',
				});

				await sendMessageHTML(uid, msgA, token).catch(() => {});
				await sendMessageHTML(originalPartnerId, msgB, token).catch(() => {});

				dissolvedCount++;
			}
		} else {
			console.log(`[SWEEPER] Automatically healing broken 1v1 state for user ${uid}`);

			u.state = 'idle';
			u.partnerId = null;
			await saveUser(env, uid, u);

			const lang = u.profile?.botLang || 'en';
			const healNotice = t(lang, 'msg_stuck_user_healed', {
				default:
					'🧹 <b>System Sync:</b> Your chat session was repaired because your partner disconnected. You have been returned to the main menu.',
			});
			await sendMessageHTML(uid, healNotice, token).catch(() => {});

			dissolvedCount++;
		}
	}
	return dissolvedCount;
}

export async function processActiveQueueCampaigns(env, token) {
	const genders = ['m', 'w', 'd', 'a'];
	const now = Date.now();

	for (const g of genders) {
		const { results: queue } = await env.DB.prepare("SELECT id FROM users WHERE state = 'searching' AND gender = ?").bind(g).all();

		for (const row of queue) {
			const searcherId = row.id;
			const searcherUser = await getUser(env, searcherId);

			if (searcherUser && searcherUser.state === 'searching') {
				const alertRow = await env.DB.prepare('SELECT 1 FROM cooldowns WHERE key = ? AND CAST(expires_at AS INTEGER) > CAST(? AS INTEGER)')
					.bind(`last_alert:${searcherId}`, now)
					.first();

				if (!alertRow) {
					await notifyBestCandidate(env, searcherId, searcherUser, token);
				}
			}
		}
	}
}
