// src/core/user.js
import {
	DAILY_BONUS,
	STREAK_BONUS,
	STREAK_CAP_DAYS,
	RATE_LIMIT_MSGS,
	RATE_LIMIT_WINDOW,
	DEFAULT_BOUNDARIES,
	MIN_AGE,
	MAX_AGE,
	REFERRAL_REWARD,
	NICK_ADJ,
	NICK_NOUN,
} from '../config/constants.js';
import { ACHIEVEMENTS } from '../config/shop.js';
import { isUserBanned, getUser, saveUser, resolveTID } from '../lib/db.js'; // Pure relational SQL imports
import { sendMessageHTML } from '../lib/telegram.js';
import { t } from '../config/locales.js';
import { nsfwAllowed } from '../config/instance.js';
import { esc } from '../lib/utils.js'; // Ensure 'esc' is imported at the top

export { saveUser, getUser } from '../lib/db.js'; // Relational facade exports

export const generateAlias = () => {
	const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
	const arr = new Uint8Array(8);
	crypto.getRandomValues(arr);
	let str = '';
	for (let i = 0; i < arr.length; i++) {
		str += chars[arr[i] % chars.length];
	}
	return 'u_' + str;
};

// Global memory registry to manage transient, request-level execution locks
globalThis.cleaningLocks = globalThis.cleaningLocks || new Set();

export function freshUser() {
	const a = NICK_ADJ[Math.floor(Math.random() * NICK_ADJ.length)];
	const b = NICK_NOUN[Math.floor(Math.random() * NICK_NOUN.length)];
	const n = Math.floor(1000 + Math.random() * 8999);
	return {
		createdAt: Date.now(),
		isMod: false,
		isAdmin: false,
		state: 'idle',
		partnerId: null,
		groupId: null,
		tempName: `${a}_${b}_${n}`,
		awaitingInput: null,
		awaitingInputTs: 0,
		lastPartner: null,
		lastActionTs: 0,
		friendInteractions: {},
		profile: {
			setupCompleted: false,
			nickname: 'identity_anon',
			bio: '',
			age: '?',
			gender: 'a',
			genderPref: ['m', 'w', 'd', 'a'],
			ageMin: 13,
			ageMax: 99,
			botLang: 'en',
			languages: [],
			country: null,
			nsfwEnabled: false,
			interests: [],
			mood: 'chill',
			boundaries: [...DEFAULT_BOUNDARIES],
		},
		wallet: {
			coins: 0,
			isPremium: false,
			premiumUntil: 0,
			boostUntil: 0,
			one_shot_filter: false, // Changed from oneShotFilter to match SQLite column convention
			welcome_claimed: false,
			profile_bonus_claimed: false,
		},
		stats: {
			matches: 0,
			groups: 0,
			gifts: 0,
			msgSent: 0,
			reports: 0,
			ratingSum: 0,
			ratingCount: 0,
			fiveStarCount: 0,
			repPoints: 0,
			reportedBy: [],
		},
		streak: { last: 0, count: 0 },
		achievements: [],
		referrals: 0,
		referredBy: null,
		referralCode: null,
		friends: [],
		blocked: [],
		lastMsgs: [],
		starsPurchases: [],
		inbox: [],
		noTransUsers: [],
		titles: ['title_member'],
		activeTitle: 'title_member',
		lastMatchTs: 0,
		botId: generateAlias(),
	};
}

export function migrateUser(u, chatId, adminId) {
	const fresh = freshUser();

	// 1. Property Merging
	for (const k of Object.keys(fresh)) {
		if (u[k] === undefined) u[k] = fresh[k];
	}
	for (const k of Object.keys(fresh.profile)) {
		if (u.profile[k] === undefined) u.profile[k] = fresh.profile[k];
	}
	for (const k of Object.keys(fresh.wallet)) {
		if (u.wallet[k] === undefined) u.wallet[k] = fresh.wallet[k];
	}
	for (const k of Object.keys(fresh.stats)) {
		if (u.stats[k] === undefined) u.stats[k] = fresh.stats[k];
	}

	if (!u.createdAt) u.createdAt = Date.now();

	const arrays = ['achievements', 'friends', 'blocked', 'lastMsgs', 'starsPurchases', 'inbox', 'titles', 'noTransUsers'];
	arrays.forEach((k) => {
		if (!u[k]) u[k] = [];
	});

	// 2. ID MAPPING MIGRATIONS
	if (typeof u.profile.gender === 'string') {
		if (u.profile.gender.includes('Man')) u.profile.gender = 'm';
		else if (u.profile.gender.includes('Woman')) u.profile.gender = 'w';
		else if (u.profile.gender.includes('Diverse')) u.profile.gender = 'd';
		else if (u.profile.gender.includes('Anon') || u.profile.gender === '?') u.profile.gender = 'a';
	}
	if (!['m', 'w', 'd', 'a'].includes(u.profile.gender)) u.profile.gender = 'a';

	if (Array.isArray(u.profile.genderPref)) {
		u.profile.genderPref = u.profile.genderPref
			.map((g) => {
				if (typeof g !== 'string') return 'a';
				if (g.includes('Man')) return 'm';
				if (g.includes('Woman')) return 'w';
				if (g.includes('Diverse')) return 'd';
				if (g.includes('Anon')) return 'a';
				return g;
			})
			.filter((g) => ['m', 'w', 'd', 'a'].includes(g));
	}
	if (!u.profile.genderPref || u.profile.genderPref.length === 0) u.profile.genderPref = ['m', 'w', 'd', 'a'];

	// 3. Titles logic
	u.titles = u.titles.map((t) => {
		if (typeof t !== 'string') return 'title_member';
		if (t.includes('Member')) return 'title_member';
		if (t.includes('Pioneer')) return 'title_pioneer';
		if (t.includes('Explorer')) return 'title_explorer';
		if (t.includes('Voyager')) return 'title_voyager';
		if (t.includes('Admin')) return 'title_admin';
		if (t.includes('Moderator')) return 'title_mod';
		return t;
	});
	if (!u.titles.some((t) => ['title_pioneer', 'title_explorer', 'title_voyager', 'title_member'].includes(t))) {
		u.titles.push('title_member');
	}

	if (u.activeTitle) {
		if (u.activeTitle.includes('Member')) u.activeTitle = 'title_member';
		else if (u.activeTitle.includes('Pioneer')) u.activeTitle = 'title_pioneer';
		else if (u.activeTitle.includes('Explorer')) u.activeTitle = 'title_explorer';
		else if (u.activeTitle.includes('Voyager')) u.activeTitle = 'title_voyager';
		else if (u.activeTitle.includes('Admin')) u.activeTitle = 'title_admin';
		else if (u.activeTitle.includes('Moderator')) u.activeTitle = 'title_mod';
	}
	if (!u.activeTitle) u.activeTitle = 'title_member';

	// Language migration
	if (u.profile.botLang && u.profile.botLang.includes('English')) u.profile.botLang = 'en';

	// 4. Staff logic
	if (chatId && adminId && chatId.toString() === adminId.toString()) {
		u.isAdmin = true;
		if (!u.titles.includes('title_admin')) u.titles.push('title_admin');
	}

	if (u.isMod && !u.titles.includes('title_mod')) {
		u.titles.push('title_mod');
	}

	// 5. Age and NSFW Safety (an SFW-only instance has no NSFW at all)
	if (!nsfwAllowed()) u.profile.nsfwEnabled = false;
	const myAgeNum = parseInt(u.profile.age, 10);
	if (!isNaN(myAgeNum) && myAgeNum < 18) {
		u.profile.nsfwEnabled = false;
		if (u.profile.ageMin === 18) u.profile.ageMin = 13;
	}

	if (!u.botId) u.botId = generateAlias();
	if (u.wallet.profileBonusClaimed === undefined) u.wallet.profileBonusClaimed = false;

	if (u.profile.nsfwEnabled) {
		if (u.profile.ageMin < 18) u.profile.ageMin = 18;
		const myAge = parseInt(u.profile.age, 10);
		if (!isNaN(myAge) && myAge < 18) {
			u.profile.nsfwEnabled = false;
		}
	}

	// SELF-HEALING: Auto-generate tempName on migration if missing
	ensureTempName(u);

	return u;
}

export function displayName(user, lang = 'en') {
	const isAnon = user.profile?.nickname === 'identity_anon' || user.profile?.nickname === 'Anon';

	if (isAnon && !user.tempName) {
		ensureTempName(user);
	}

	const base = isAnon ? user.tempName || t(lang, 'identity_anon') : user.profile.nickname;

	// Clean, uppercase header for Premium profile cards
	if (user.wallet?.isPremium) {
		return `💎 ${base.toUpperCase()}`;
	}
	return base;
}

export function compactDisplayName(user, lang = 'en') {
	const isAnon = user.profile?.nickname === 'identity_anon' || user.profile?.nickname === 'Anon';

	if (isAnon && !user.tempName) {
		ensureTempName(user);
	}

	const baseName = isAnon ? user.tempName || t(lang, 'identity_anon') : esc(user.profile.nickname);

	// 🎯 ALWAYS PREPEND THE ACTIVE CUSTOM BADGE AT THE FRONT (For both chat messages and rosters!) [2]
	// A monthly flair from the shop (core/shop.js) shows instead while it lasts.
	const flair = user.flair && (user.flairUntil || 0) > Date.now() ? user.flair : null;
	const badgeIcon = (flair || t(lang, getBadge(user))) + ' ';

	if (user.wallet?.isPremium) {
		// Bold-underlined uppercase text with their custom active badge
		return `${badgeIcon}<b><u>${baseName.toUpperCase()}</u></b>`;
	}

	// Bold text with their custom active badge
	return `${badgeIcon}<b>${baseName}</b>`;
}

export function ensureTempName(user) {
	if (user.profile?.nickname && user.profile.nickname !== 'Anon' && user.profile.nickname !== 'identity_anon') {
		user.tempName = null;
		return;
	}
	if (user.tempName && user.tempName.split('_').length === 3) return;
	const a = NICK_ADJ[Math.floor(Math.random() * NICK_ADJ.length)];
	const b = NICK_NOUN[Math.floor(Math.random() * NICK_NOUN.length)];
	const n = Math.floor(1000 + Math.random() * 8999);
	user.tempName = `${a}_${b}_${n}`;
}

export function spend(user, amount) {
	if ((user.wallet.coins || 0) < amount) return false;
	user.wallet.coins -= amount;
	return true;
}

export function earn(user, amount) {
	user.wallet.coins = (user.wallet.coins || 0) + amount;
}

export function grantPremium(user, days) {
	const now = Date.now();
	const base = Math.max(now, user.wallet.premiumUntil || 0);
	user.wallet.isPremium = true;
	user.wallet.premiumUntil = base + days * 86400000;
}

/**
 * Calculates the public, gift-boosted Karma score shown on public profiles and cards.
 * Now fully synchronized with the core Trust Score engine.
 */
export function karmaOf(u) {
	if (!u?.stats || (u.stats.ratingCount || 0) < 5) return null;

	const score = u.stats.ratingSum / u.stats.ratingCount;

	// 🎯 SYNCHRONIZATION: Include the gift reputation bonus on all public display cards
	const giftBonus = (u.stats.repPoints || 0) / 200;

	return Math.min(5.0, Math.max(1.0, score + giftBonus)).toFixed(1);
}

export function getKarmaTier(u) {
	const lang = u.profile?.botLang || 'en';

	const count = u.stats?.ratingCount || 0;

	if (count === 0)
		return {
			name: t(lang, 'tier_unrated_name'),
			e: t(lang, 'icon_tier_unrated'),
			mult: 1.0,
			weight: 1.0,
		};

	if (count < 5)
		return {
			name: t(lang, 'tier_neutral_name'),
			e: t(lang, 'icon_tier_neutral'),
			mult: 1.0,
			weight: 1.0,
		};

	const score = parseFloat(calculateTrustScore(u));

	if (score >= 4.5)
		return {
			name: t(lang, 'tier_elite_name'),
			e: t(lang, 'icon_tier_elite'),
			mult: 2.0,
			weight: 1.5,
		};

	if (score >= 3.5)
		return {
			name: t(lang, 'tier_trusted_name'),
			e: t(lang, 'icon_tier_trusted'),
			mult: 1.5,
			weight: 1.0,
		};

	if (score >= 2.5)
		return {
			name: t(lang, 'tier_neutral_name'),
			e: t(lang, 'icon_tier_neutral'),
			mult: 1.0,
			weight: 1.0,
		};

	return {
		name: t(lang, 'tier_warning_name'),
		e: t(lang, 'icon_tier_warning'),
		mult: 0.0,
		weight: 0.0,
	};
}

export async function applyDailyStreak(env, chatId, user, token) {
	const today = Math.floor(Date.now() / 86400000);
	if (user.streak.last === today) return;
	if (await (await import('./wallet.js')).isBotAccount(env, user.id)) return; // bots get no free coins

	if (user.streak.last === today - 1) {
		user.streak.count += 1;
	} else {
		user.streak.count = 1;
	}
	user.streak.last = today;

	// FIXED: Double daily streaks baseline for Premium users
	const baseBonus = user.wallet.isPremium ? 20 : 10;
	const bonus = baseBonus + Math.min(user.streak.count - 1, STREAK_CAP_DAYS) * STREAK_BONUS;
	user.wallet.coins += bonus;

	const { trackEconomy } = await import('../lib/db.js');
	await trackEconomy(env, bonus, 'econ_gen_daily');
	await trackEconomy(env, bonus, 'faucet');
	const { logTransaction } = await import('../lib/db.js');
	await logTransaction(env, chatId, bonus, 'daily_streak_bonus');
	await saveUser(env, chatId, user);

	const lang = user.profile.botLang || 'en';
	await sendMessageHTML(chatId, t(lang, 'daily_bonus', { bonus, streak: user.streak.count }), token);
}

export async function processReferral(env, newUserTID, referralCode) {
	if (!referralCode) return;
	const inviterTID = await resolveTID(env, referralCode); // Relational lookup
	if (!inviterTID || inviterTID === newUserTID.toString()) return;

	const u = await getUser(env, newUserTID); // Relational lookup
	if (u && !u.referredBy) {
		u.referredBy = inviterTID;
		await saveUser(env, newUserTID, u); // Relational save
		console.log(`[REF] Linked new user ${newUserTID} to inviter ${inviterTID}`);
	}
}

export async function rewardInviter(env, newUser, token) {
	if (!newUser.referredBy) return;

	const inviterTID = newUser.referredBy;
	let inviter = await getUser(env, inviterTID); // Relational lookup
	if (!inviter) return;

	inviter = migrateUser(inviter, inviterTID, env.ADMIN_ID?.toString());
	const wallet = await import('./wallet.js');
	if ((await wallet.isBotAccount(env, inviter.id)) || (await wallet.isBotAccount(env, newUser.id))) return; // no rewards for bots

	// 🎯 DYNAMIC REWARD CALCULATION
	let rewardAmount = 100; // Standard campaign reward (replaces the old 25-coin default)
	const isInviterFemale = inviter.profile?.gender === 'w';
	const isNewUserFemale = newUser.profile?.gender === 'w';

	if (isInviterFemale && isNewUserFemale) {
		rewardAmount = 500; // Women bringing in women
	}

	inviter.wallet.coins = (inviter.wallet.coins || 0) + rewardAmount;
	inviter.referrals = (inviter.referrals || 0) + 1;

	const { trackEconomy, logTransaction } = await import('../lib/db.js');
	await trackEconomy(env, rewardAmount, 'faucet');
	await logTransaction(env, inviterTID, rewardAmount, `referral_reward_${newUser.id}`);

	await saveUser(env, inviterTID, inviter); // Relational save
	await checkAchievements(env, inviterTID, inviter, token);

	const invLang = inviter.profile?.botLang || 'en';
	const myName = newUser.profile.nickname === 'identity_anon' || !newUser.profile.nickname ? newUser.tempName : newUser.profile.nickname;

	// Notify the inviter dynamically of their exact reward
	const notifyMsg =
		isInviterFemale && isNewUserFemale
			? `🌸 <b>Referral Success!</b> Your friend <b>${esc(myName)}</b> has completed onboarding! Because they are female, you have been awarded the campaign bonus: <b>+500 🪙 PureCoins</b>!`
			: `🎉 <b>Referral Success!</b> Your friend <b>${esc(myName)}</b> has completed onboarding! You have been awarded: <b>+100 🪙 PureCoins</b>!`;

	await sendMessageHTML(inviterTID, notifyMsg, token).catch(() => {});

	newUser.referredBy = 'rewarded';
}

export async function checkAchievements(env, chatId, user, token) {
	const { ACHIEVEMENTS } = await import('../config/shop.js');
	const lang = user.profile.botLang || 'en';
	let changed = false;
	const s = user.stats || {};
	const { trackEconomy } = await import('../lib/db.js');

	for (const [key, a] of Object.entries(ACHIEVEMENTS)) {
		if (user.achievements.includes(key)) continue;

		let earned = false;
		if (key === 'first_match' && s.matches >= 1) earned = true;
		if (key === 'social_5' && s.matches >= 5) earned = true;
		if (key === 'social_25' && s.matches >= 25) earned = true;
		if (key === 'streak_3' && user.streak?.count >= 3) earned = true;
		if (key === 'streak_7' && user.streak?.count >= 7) earned = true;
		if (key === 'generous' && s.gifts >= 10) earned = true;
		if (key === 'liked' && s.fiveStarCount >= 10) earned = true;
		if (key === 'referrer' && user.referrals >= 3) earned = true;

		if (earned) {
			user.achievements.push(key);
			user.wallet.coins += a.reward;
			await trackEconomy(env, a.reward, 'faucet');

			if (a.unlocksTitle && !user.titles.includes(a.unlocksTitle)) user.titles.push(a.unlocksTitle);
			changed = true;

			await sendMessageHTML(
				chatId,
				t(lang, 'achievement_unlocked', {
					emoji: t(lang, `icon_ach_${key}`),
					name: t(lang, a.name),
					desc: t(lang, a.desc),
					reward: a.reward,
				}),
				token,
			);
		}
	}
	if (changed) await saveUser(env, chatId, user);
}

/**
 * At most RATE_LIMIT_MSGS messages per RATE_LIMIT_WINDOW seconds per user.
 * The counter lives in the database so it holds across requests and isolates.
 */
export async function checkRateLimit(env, user) {
	const windowStart = Math.floor(Date.now() / 1000 / RATE_LIMIT_WINDOW) * RATE_LIMIT_WINDOW;
	try {
		const row = await env.DB.prepare(
			`INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)
			 ON CONFLICT(key) DO UPDATE SET
				count = CASE WHEN rate_limits.window_start = excluded.window_start THEN rate_limits.count + 1 ELSE 1 END,
				window_start = excluded.window_start
			 RETURNING count`,
		)
			.bind(`msg:${user.id}`, windowStart)
			.first();
		return (row?.count || 1) <= RATE_LIMIT_MSGS;
	} catch (e) {
		console.error('[RATE-LIMIT-FAIL]', e?.message || e);
		return true; // never block chat because the limiter is down
	}
}

export async function destroyUser(env, chatId) {
	const cidStr = chatId.toString();
	if (globalThis.cleaningLocks.has(cidStr)) return;
	globalThis.cleaningLocks.add(cidStr); // Atomic in-memory concurrency lock

	try {
		const u = await getUser(env, chatId); // Relational profile lookup
		if (u) {
			// If already deactivated, skip to prevent duplicate admin alerts
			if (u.state === 'deactivated') return;

			const hasRealNick = u.profile?.nickname && u.profile.nickname !== 'identity_anon' && u.profile.nickname !== 'Anon';
			const name = hasRealNick ? u.profile.nickname : u.tempName || 'Anon';

			// Disconnect active 1v1 partners cleanly
			if (u.partnerId) {
				const pId = u.partnerId;
				const pData = await getUser(env, pId); // Relational profile lookup
				if (pData && pData.partnerId === chatId.toString()) {
					pData.state = 'idle';
					pData.partnerId = null;
					await saveUser(env, pId, pData);
					const pLang = pData.profile?.botLang || 'en';
					await sendMessageHTML(pId, t(pLang, 'msg_partner_deleted_account'), env.BOT_TOKEN).catch(() => {});
				}
			}

			// Leave active groups cleanly
			if (u.groupId) {
				const { leaveGroup } = await import('./groups.js');
				await leaveGroup(env, chatId, u, env.BOT_TOKEN).catch(() => {});
			}

			// Remove from search queues
			const { dequeue } = await import('./matching.js');
			await dequeue(env, chatId);

			// FIXED: Mark state as deactivated instead of deleting the database rows
			u.state = 'deactivated';
			u.groupId = null;
			u.partnerId = null;
			u.lastActionTs = Date.now(); // 🎯 Save precise deactivation timestamp
			await saveUser(env, chatId, u);

			console.log(`[SOFT-DELETE] Successfully deactivated user ${chatId}`);

			// Send notification to Admin
			const adminId = env.ADMIN_ID?.toString();
			if (adminId) {
				const alertMsg =
					`⚠️ <b>User Blocked Bot:</b>\n` +
					`• Name: <b>${esc(name)}</b> (<code>${u.botId}</code>)\n` +
					`• TG ID: <code>${chatId}</code>\n` +
					`• Profile: <code>/admin user ${u.botId}</code>\n` +
					`<i>Their account state has been safely set to DEACTIVATED. No data was deleted.</i>`;
				await sendMessageHTML(adminId, alertMsg, env.BOT_TOKEN).catch(() => {});
			}
		}
	} finally {
		globalThis.cleaningLocks.delete(cidStr); // Safe release
	}
}

export function getBadge(user) {
	if (user.activeTitle) {
		if (user.activeTitle.startsWith('title_')) {
			return `icon_${user.activeTitle}`;
		}
		const match = user.activeTitle.match(/\p{Emoji}/u);
		if (match) return match[0];
		return user.activeTitle;
	}
	if (user.isAdmin) return 'icon_admin';
	if (user.isMod) return 'icon_mod';
	return 'icon_user';
}

export async function checkProfileBonus(env, chatId, user, token) {
	const isAnon = user.profile.gender === 'a';
	const noAge = user.profile.age === '?';
	const alreadyClaimed = user.wallet.profileBonusClaimed === true;

	if (!alreadyClaimed && !isAnon && !noAge) {
		if (await (await import('./wallet.js')).isBotAccount(env, user.id)) return; // bots get no free coins
		user.wallet.coins = (user.wallet.coins ?? 0) + 50;
		user.wallet.profileBonusClaimed = true;

		const { logTransaction, trackEconomy } = await import('../lib/db.js');
		await trackEconomy(env, 50, 'econ_gen_profile_bonus');
		await trackEconomy(env, 50, 'faucet');
		await logTransaction(env, chatId, 50, 'profile_bonus');

		await saveUser(env, chatId, user);
		const lang = user.profile.botLang || 'en';
		await sendMessageHTML(chatId, t(lang, 'msg_profile_bonus_unlocked'), token);
		return true;
	}
	return false;
}

export function calculateTrustScore(u) {
	const stats = u.stats || {};
	const count = stats.ratingCount || 0;
	let score = count > 0 ? stats.ratingSum / stats.ratingCount : 3.5;
	const giftBonus = (stats.repPoints || 0) / 200;
	return Math.min(5.0, Math.max(1.0, score + giftBonus)).toFixed(2);
}

export async function addWeightedRating(env, sourceUser, targetUser, targetId, stars) {
	const { VOTE_WEIGHTS } = await import('../config/constants.js');
	const { getKarmaTier } = await import('./user.js');

	const tier = getKarmaTier(sourceUser);
	let weight = VOTE_WEIGHTS.new;
	if (sourceUser.isAdmin) weight = VOTE_WEIGHTS.admin;
	else if (sourceUser.isMod) weight = VOTE_WEIGHTS.mod;
	else if (tier.name === 'tier_elite_name') weight = VOTE_WEIGHTS.elite;
	else if (tier.name === 'tier_trusted_name') weight = VOTE_WEIGHTS.trusted;
	else if (tier.name === 'tier_neutral_name') weight = VOTE_WEIGHTS.neutral;

	if (!targetUser.stats) targetUser.stats = {};
	targetUser.stats.ratingSum = (targetUser.stats.ratingSum || 0) + stars * weight;
	targetUser.stats.ratingCount = (targetUser.stats.ratingCount || 0) + weight;

	if (stars === 5) {
		targetUser.stats.fiveStarCount = (targetUser.stats.fiveStarCount || 0) + 1;
	}

	// Resolve the voter's ID with fallbacks to prevent inserting generic 'anon' records
	const voterId = sourceUser.id || sourceUser.botId || 'anon';

	// Record rating history directly in the relational rating_cooldowns table
	await env.DB.prepare('INSERT OR REPLACE INTO rating_cooldowns (voter_id, target_id, created_at) VALUES (?, ?, ?)')
		.bind(voterId.toString(), targetId.toString(), Date.now())
		.run();

	await saveUser(env, targetId, targetUser);
}

export async function executeBan(env, targetId, reason, bannedBy, token) {
	const { banUser, getUser, saveUser } = await import('../lib/db.js');
	const { leaveGroup } = await import('./groups.js');
	const { dequeue } = await import('./matching.js');
	const { sendMessageHTML } = await import('../lib/telegram.js');
	const { t } = await import('../config/locales.js');

	// 1. Record ban directly in SQLite banned_users table
	await banUser(env, targetId, reason, bannedBy);

	// 2. Fetch target profile
	let target = await getUser(env, targetId);
	if (target) {
		target = migrateUser(target, targetId, env.ADMIN_ID?.toString());

		// 3. Disconnect 1v1 partner cleanly and refresh their bottom keyboard
		if (target.state === 'in_1v1' && target.partnerId) {
			const pId = target.partnerId;
			let pData = await getUser(env, pId);
			if (pData && pData.partnerId === targetId.toString()) {
				pData.state = 'idle';
				pData.partnerId = null;
				await saveUser(env, pId, pData);

				const pLang = pData.profile?.botLang || 'en';
				const disconnectMsg = `⚠️ <b>${t(pLang, 'msg_partner_removed_staff', { default: 'Your partner was removed by a moderator.' })}</b>`;
				await sendMessageHTML(pId, disconnectMsg, token).catch(() => {});

				// Instantly update their physical keyboard layout back to the Idle menu
				const { getReplyKeyboard } = await import('../ui/chat.js');
				await sendMessageHTML(pId, `⚡ ${t(pLang, 'status_idle', { default: 'Returned to Main Menu' })}`, token, {
					reply_markup: getReplyKeyboard(pData, pLang),
					disable_notification: true,
				}).catch(() => {});
			}
		}

		// 4. Leave active group/lobby cleanly
		if (target.groupId) {
			await leaveGroup(env, targetId, target, token).catch(() => {});
		}

		// 5. Clear search queues
		await dequeue(env, targetId);

		// 6. Reset target state to prevent phantom relays
		target.state = 'idle';
		target.groupId = null;
		target.partnerId = null;
		await saveUser(env, targetId, target);
	}
}
