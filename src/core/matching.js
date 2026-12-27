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

	const { results: activeUsers } = await env.DB.prepare(
		`SELECT id, bot_id, state, group_id, last_action_ts, created_at, rating_sum, rating_count, gifts_count
		 FROM users
		 WHERE id != ? AND state IN ('idle', 'in_group')
		 ORDER BY last_action_ts DESC LIMIT 500`,
	)
		.bind(searcherUuid)
		.all();

	let candidates = [];
	const { getLobbyIds } = await import('../config/lobbies.js');
	const permanentLobbies = getLobbyIds();
	const { calculateTrustScore } = await import('./user.js');

	for (const row of activeUsers) {
		const uid = row.id;
		const botId = row.bot_id || 'no_alias';
		const isEligible = row.state === 'idle' || (row.state === 'in_group' && permanentLobbies.includes(row.group_id));
		if (!isEligible) continue;

		// 🎯 BAN CHECK
		const { isUserBanned } = await import('../lib/db.js');
		if (await isUserBanned(env, uid)) continue;

		// 🎯 JAIL CHECK
		const { isUserJailed } = await import('../lib/db.js');
		if (await isUserJailed(env, uid)) continue;

		// 🛡️ CONCURRENCY SHIELD
		const memoryLockUid = globalThis.recentAlerts.get(uid.toString());
		const memoryLockBotId = globalThis.recentAlerts.get(botId.toString());
		if ((memoryLockUid && memoryLockUid > nowTs) || (memoryLockBotId && memoryLockBotId > nowTs)) continue;

		// 🛡️ RECIPIENT COOLDOWN
		const alertToRow = await env.DB.prepare(
			`SELECT 1 FROM cooldowns
			 WHERE (key = ? OR key = ?)
			   AND CAST(expires_at AS INTEGER) > CAST(? AS INTEGER)`,
		)
			.bind(`last_alert_to:${uid}`, `last_alert_to:${botId}`, nowTs)
			.first();
		if (alertToRow) continue;

		const cand = await getUser(env, uid);
		if (!cand) continue;

		if ((searcherUser.blocked || []).includes(uid)) continue;

		if (!DISABLE_REMATCH_COOLDOWN) {
			if (searcherUser.lastPartner === uid) continue;
		}

		// 🎯 SFW/NSFW Cross-matching logic
		if (!ALLOW_CROSS_NSFW_SFW) {
			if (searcherUser.profile.nsfwEnabled !== cand.profile.nsfwEnabled) continue;
		}

		if (searcherUser.lastPartner === uid) continue;
		if (searcherUser.profile.nsfwEnabled !== cand.profile.nsfwEnabled) continue;

		let iAcceptThem = true;
		let iAgeOk = true;
		let theyAcceptMe = true;
		let theyAgeOk = true;

		const useMyFilters = searcherUser.wallet?.one_shot_filter === true;
		if (useMyFilters) {
			iAcceptThem = prefMatches(searcherUser.profile?.genderPref, cand.profile?.gender);
			iAgeOk = ageInRange(cand.profile?.age, searcherUser.profile?.ageMin, searcherUser.profile?.ageMax);
		}

		const candUsesFilters = cand.wallet?.one_shot_filter === true;
		if (candUsesFilters) {
			theyAcceptMe = prefMatches(cand.profile?.genderPref, searcherUser.profile?.gender);
			theyAgeOk = ageInRange(searcherUser.profile?.age, cand.profile?.ageMin, cand.profile?.ageMax);
		}

		if (!iAcceptThem || !theyAcceptMe || !iAgeOk || !theyAgeOk) continue;

		let priorityScore = parseFloat(calculateTrustScore(cand));

		// 📉 RECENCY DECAY PENALTY
		const lastAlertRow = await env.DB.prepare(
			`SELECT expires_at FROM cooldowns
			 WHERE key = ? OR key = ?`,
		)
			.bind(`last_alert_to:${uid}`, `last_alert_to:${botId}`)
			.first();

		if (lastAlertRow) {
			const actualAlertTs = lastAlertRow.expires_at - 12 * 60 * 60 * 1000;
			const elapsedSinceAlert = nowTs - actualAlertTs;
			if (elapsedSinceAlert > 0 && elapsedSinceAlert < 12 * 60 * 60 * 1000) {
				priorityScore -= 15.0;
			}
		}

		if (cand.wallet?.isPremium) {
			priorityScore += 5.0;
		}

		const lastAction = cand.lastActionTs || cand.createdAt || 0;
		if (nowTs - lastAction < 24 * 60 * 60 * 1000) {
			priorityScore += 1.0;
		}

		if (cand.state === 'in_group' && permanentLobbies.includes(cand.groupId)) {
			priorityScore += 2.0;
		}

		candidates.push({ id: uid, botId: botId, data: cand, score: priorityScore });
	}

	if (candidates.length === 0) return;

	candidates.sort((a, b) => b.score - a.score);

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
