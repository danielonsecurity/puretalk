// src/lib/db/users.js
import { upsert } from './upsert.js';

const getCleanId = (id) => (id !== null && id !== undefined ? id.toString() : '');

/**
 * 🎯 IDENTITY RESOLVER: Transparently bridges Telegram IDs/Aliases to System UUIDs.
 */
export async function resolveIdentity(env, input) {
	if (!input) return null;
	const inputStr = input.toString();

	// 1. Check if input is already a UUID (v4)
	if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(inputStr)) {
		return inputStr;
	}

	// 2. Check the mapping table
	const row = await env.DB.prepare('SELECT id FROM identities WHERE telegram_id = ? OR web_id = ? OR federated_handle = ?')
		.bind(inputStr, inputStr, inputStr)
		.first();

	if (row) return row.id;

	// 3. FALLBACK: Resolve via u_ prefix (bot_id / alias) in users table [1]
	if (inputStr.startsWith('u_')) {
		const uRow = await env.DB.prepare('SELECT id FROM users WHERE bot_id = ?').bind(inputStr).first();
		return uRow ? uRow.id : null;
	}

	// 4. FALLBACK: Resolve via r_ prefix (referral) or ibx_ prefix (inbox)
	if (inputStr.startsWith('r')) {
		const refRow = await env.DB.prepare('SELECT id FROM users WHERE referral_code = ?').bind(inputStr).first();
		return refRow ? refRow.id : null;
	}
	if (inputStr.startsWith('ibx')) {
		const ibxRow = await env.DB.prepare('SELECT id FROM users WHERE inbox_code = ?').bind(inputStr).first();
		return ibxRow ? ibxRow.id : null;
	}

	// 5. FALLBACK: Direct unmigrated check (Numeric Telegram ID)
	if (/^\d{7,}$/.test(inputStr)) {
		const fallbackRow = await env.DB.prepare('SELECT id FROM users WHERE telegram_id = ? OR id = ?').bind(inputStr, inputStr).first();
		return fallbackRow ? fallbackRow.id : null;
	}

	return null;
}

// The balance as it was read, kept on the wallet. saveUser adds the difference since then, so
// coins that moved meanwhile (another tab, a tip, a prize) aren't overwritten. A symbol: copies keep it, JSON doesn't.
const COINS_READ = Symbol('coins read');

/** Sets an in-memory balance to what the database says. */
export function setBalance(user, coins) {
	user.wallet.coins = coins;
	user.wallet[COINS_READ] = coins;
}

function webStateSig(u) {
	return [u.state, u.partnerId || '', u.groupId || '', u.wallet?.coins || 0, u.account_status || '', u.profile?.nickname || ''].join('|');
}

export async function getUser(env, userId) {
	try {
		const uuid = await resolveIdentity(env, userId);
		if (!uuid) return null;

		// 1. Fetch core user info using UUID
		const row = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(uuid).first();
		if (!row) return null;

		// 2. Fetch related sub-tables in parallel using UUID
		const results = await env.DB.batch([
			env.DB.prepare('SELECT language_code FROM user_languages WHERE user_id = ?').bind(uuid),
			env.DB.prepare('SELECT interest FROM user_interests WHERE user_id = ?').bind(uuid),
			env.DB.prepare('SELECT boundary FROM user_boundaries WHERE user_id = ?').bind(uuid),
			env.DB.prepare('SELECT title FROM user_titles WHERE user_id = ?').bind(uuid),
			env.DB.prepare('SELECT friend_id FROM friendships WHERE user_id = ?').bind(uuid),
			env.DB.prepare('SELECT blocked_id FROM blocks WHERE user_id = ?').bind(uuid),
			env.DB.prepare('SELECT target_id FROM user_no_trans WHERE user_id = ?').bind(uuid),
			env.DB.prepare('SELECT gift_id, count FROM user_gifts WHERE user_id = ?').bind(uuid),
		]);

		const user = {
			id: uuid,
			createdAt: row.created_at,
			isMod: !!row.is_mod,
			isAdmin: !!row.is_admin,
			state: row.state,
			partnerId: row.partner_id,
			groupId: row.group_id,
			tempName: row.temp_name,
			awaitingInput: row.awaiting_input,
			awaitingInputTs: row.awaiting_input_ts,
			lastPartner: row.last_partner,
			lookingSince: row.looking_since || 0,
			friendAlerts: row.friend_alerts === undefined || row.friend_alerts === null ? true : !!row.friend_alerts,
			hidePresence: !!row.hide_presence,
			groupOnly: !!row.group_only,
			tzOffset: row.tz_offset ?? null,
			flair: row.flair || null,
			flairUntil: row.flair_until || 0,
			entryStyle: row.entry_style || null,
			entryUntil: row.entry_until || 0,
			returnRoom: row.return_room || null,
			lastActionTs: row.last_action_ts,
			botId: row.bot_id, // 🎯 TYPO FIXED: Restored camelCase 'botId' [1]
			referralCode: row.referral_code,
			inboxCode: row.inbox_code,
			pendingPoll: row.pending_poll ? JSON.parse(row.pending_poll) : null,
			pendingParty: row.pending_party ? JSON.parse(row.pending_party) : null,
			pendingShoutoutText: row.pending_shoutout_text,
			pendingPayload: row.pending_payload,
			arcadeMultiplier: row.arcade_multiplier || 1,
			account_status: row.account_status || 'registered',
			activeTransport: row.active_transport || null,
			profile: {
				setupCompleted: !!row.setup_completed,
				nickname: row.nickname,
				bio: row.bio,
				age: row.age,
				gender: row.gender,
				genderPref: row.gender_pref ? JSON.parse(row.gender_pref) : ['m', 'w', 'd', 'a'],
				ageMin: row.age_min,
				ageMax: row.age_max,
				botLang: row.bot_lang,
				languages: results[0].results.map((r) => r.language_code),
				country: row.country,
				location: row.location ? JSON.parse(row.location) : null,
				nsfwEnabled: !!row.nsfw_enabled,
				interests: results[1].results.map((r) => r.interest),
				mood: row.mood,
				boundaries: results[2].results.map((r) => r.boundary),
			},
			wallet: {
				coins: row.coins,
				isPremium: !!row.is_premium,
				premiumUntil: row.premium_until,
				boostUntil: row.boost_until,
				oneShotFilter: !!row.one_shot_filter,
				welcomeClaimed: !!row.welcome_claimed,
				profileBonusClaimed: !!row.profile_bonus_claimed,
				[COINS_READ]: row.coins || 0,
			},
			stats: {
				matches: row.matches,
				groups: row.groups_joined,
				gifts: row.gifts_count,
				msgSent: row.msg_sent,
				reports: row.reports_count,
				ratingSum: row.rating_sum,
				ratingCount: row.rating_count,
				fiveStarCount: row.five_star_count,
				repPoints: row.rep_points || 0,
				greets: row.greets || 0,
			},
			streak: { last: row.streak_last, count: row.streak_count },
			achievements: JSON.parse(row.achievements || '[]'),
			referrals: row.referrals,
			referredBy: row.referred_by,
			friends: results[4].results.map((r) => r.friend_id),
			blocked: results[5].results.map((r) => r.blocked_id),
			noTransUsers: results[6].results.map((r) => r.target_id),
			titles: results[3].results.map((r) => r.title),
			activeTitle: row.active_title,
			ghostUntil: row.ghost_until || 0,
			ghostEnabled: !!row.ghost_enabled,
			ghostSalt: row.ghost_salt || 0,
			receivedGifts: results[7].results.reduce((acc, r) => {
				acc[r.gift_id] = r.count;
				return acc;
			}, {}),
		};
		// Remember what the web shell shows, so saveUser can push changes to web clients.
		Object.defineProperty(user, '_webStateSig', { value: webStateSig(user), writable: true, enumerable: false, configurable: true });
		return user;
	} catch (e) {
		console.error(`getUser failed for ${userId}:`, e);
		return null;
	}
}

export async function saveUser(env, userId, user) {
	try {
		if (String(userId).startsWith('fedfed')) {
			// A stand-in for someone on another server: tell their server when the chat ends.
			import('../../platform/federation/match.js').then((m) => m.standInSaved(env, String(userId), user)).catch(() => {});
		}
		let uuid = await resolveIdentity(env, userId);
		if (!uuid) {
			uuid = crypto.randomUUID();
			await env.DB.prepare('INSERT INTO identities (id, telegram_id, created_at) VALUES (?, ?, ?)')
				.bind(uuid, userId.toString(), Date.now())
				.run();
		}

		const p = user.profile || {};
		// A bot has no age, and 18+ only as far as its owner does, whatever its program asks for.
		const { getBot, botNsfwAllowed } = await import('../../platform/bots/index.js');
		if (await getBot(env, uuid)) {
			p.age = null;
			if (p.nsfwEnabled && !(await botNsfwAllowed(env, uuid))) p.nsfwEnabled = false;
		}
		const w = user.wallet || {};
		const s = user.stats || {};
		const st = user.streak || {};

		const flatUser = {
			id: uuid,
			bot_id: user.botId,
			temp_name: user.tempName,
			state: user.state,
			partner_id: user.partnerId,
			group_id: user.groupId,
			awaiting_input: user.awaitingInput,
			awaiting_input_ts: user.awaitingInputTs || 0,
			last_partner: user.lastPartner,
			looking_since: user.lookingSince || 0,
			friend_alerts: user.friendAlerts === false ? 0 : 1,
			hide_presence: user.hidePresence ? 1 : 0,
			group_only: user.groupOnly ? 1 : 0,
			tz_offset: user.tzOffset ?? null,
			flair: user.flair || null,
			flair_until: user.flairUntil || 0,
			entry_style: user.entryStyle || null,
			entry_until: user.entryUntil || 0,
			return_room: user.returnRoom || null,
			last_action_ts: user.lastActionTs || 0,
			created_at: user.createdAt,
			is_mod: user.isMod ? 1 : 0,
			is_admin: user.isAdmin ? 1 : 0,
			setup_completed: p.setupCompleted ? 1 : 0,
			account_status: user.account_status || 'registered',
			nickname: p.nickname,
			bio: p.bio,
			age: p.age,
			gender: p.gender,
			gender_pref: JSON.stringify(p.genderPref || []),
			age_min: p.ageMin || 13,
			age_max: p.ageMax || 99,
			bot_lang: p.botLang,
			country: p.country,
			location: p.location ? JSON.stringify(p.location) : null,
			nsfw_enabled: p.nsfwEnabled ? 1 : 0,
			mood: p.mood,
			active_title: user.activeTitle,
			coins: w.coins || 0,
			is_premium: w.isPremium ? 1 : 0,
			premium_until: w.premiumUntil || 0,
			boost_until: w.boostUntil || 0,
			one_shot_filter: w.oneShotFilter ? 1 : 0,
			welcome_claimed: w.welcomeClaimed ? 1 : 0,
			profile_bonus_claimed: w.profileBonusClaimed ? 1 : 0,
			matches: s.matches || 0,
			groups_joined: s.groups || 0,
			gifts_count: s.gifts || 0,
			msg_sent: s.msgSent || 0,
			reports_count: s.reports || 0,
			rating_sum: s.ratingSum || 0,
			rating_count: s.ratingCount || 0,
			five_star_count: s.fiveStarCount || 0,
			rep_points: s.repPoints || 0,
			greets: s.greets || 0,
			streak_last: st.last || 0,
			streak_count: st.count || 0,
			referrals: user.referrals || 0,
			referred_by: user.referredBy,
			achievements: JSON.stringify(user.achievements || []),
			referral_code: user.referralCode,
			inbox_code: user.inboxCode,
			pending_poll: user.pendingPoll ? JSON.stringify(user.pendingPoll) : null,
			pending_party: user.pendingParty ? JSON.stringify(user.pendingParty) : null,
			pending_shoutout_text: user.pendingShoutoutText || null,
			pending_payload: user.pendingPayload || null,
			arcade_multiplier: user.arcadeMultiplier || 1,
			ghost_until: user.ghostUntil || 0,
			ghost_enabled: user.ghostEnabled ? 1 : 0,
			ghost_salt: user.ghostSalt || 0,
		};

		const batchQueries = [
			env.DB.prepare('DELETE FROM user_languages WHERE user_id = ?').bind(uuid),
			env.DB.prepare('DELETE FROM user_interests WHERE user_id = ?').bind(uuid),
			env.DB.prepare('DELETE FROM user_boundaries WHERE user_id = ?').bind(uuid),
			env.DB.prepare('DELETE FROM user_titles WHERE user_id = ?').bind(uuid),
			env.DB.prepare('DELETE FROM friendships WHERE user_id = ?').bind(uuid),
			env.DB.prepare('DELETE FROM blocks WHERE user_id = ?').bind(uuid),
			env.DB.prepare('DELETE FROM user_no_trans WHERE user_id = ?').bind(uuid),
		];
		// Out of a 1-on-1: the ids bots knew it by stop working (platform/bots/private.js).
		if (user.state !== 'in_1v1') batchQueries.push(env.DB.prepare('DELETE FROM bot_private_chats WHERE user_a = ? OR user_b = ?').bind(uuid, uuid));

		(p.languages || []).forEach((l) =>
			batchQueries.push(env.DB.prepare('INSERT INTO user_languages (user_id, language_code) VALUES (?, ?)').bind(uuid, l)),
		);
		(p.interests || []).forEach((i) =>
			batchQueries.push(env.DB.prepare('INSERT INTO user_interests (user_id, interest) VALUES (?, ?)').bind(uuid, i)),
		);
		(p.boundaries || []).forEach((b) =>
			batchQueries.push(env.DB.prepare('INSERT INTO user_boundaries (user_id, boundary) VALUES (?, ?)').bind(uuid, b)),
		);
		(user.titles || []).forEach((t) =>
			batchQueries.push(env.DB.prepare('INSERT INTO user_titles (user_id, title) VALUES (?, ?)').bind(uuid, t)),
		);
		(user.friends || []).forEach((f) =>
			batchQueries.push(env.DB.prepare('INSERT INTO friendships (user_id, friend_id) VALUES (?, ?)').bind(uuid, f)),
		);
		(user.blocked || []).forEach((b) =>
			batchQueries.push(env.DB.prepare('INSERT INTO blocks (user_id, blocked_id, blocked_at) VALUES (?, ?, ?)').bind(uuid, b, Date.now())),
		);
		(user.noTransUsers || []).forEach((t) =>
			batchQueries.push(env.DB.prepare('INSERT INTO user_no_trans (user_id, target_id) VALUES (?, ?)').bind(uuid, t)),
		);

		const read = w[COINS_READ];
		// Read from the database, but gone since: deleted meanwhile (core/delete-account.js). Don't bring it back.
		if (read !== undefined && !(await env.DB.prepare('SELECT 1 FROM users WHERE id = ?').bind(uuid).first())) return;
		if (read !== undefined) delete flatUser.coins;
		await upsert(env.DB, 'users', 'id', flatUser);
		const change = Math.trunc((w.coins || 0) - (read ?? w.coins ?? 0));
		if (change) {
			const row = await env.DB.prepare('UPDATE users SET coins = MAX(0, coins + ?) WHERE id = ? RETURNING coins').bind(change, uuid).first();
			if (row) setBalance(user, row.coins);
		} else if (read === undefined && user.wallet) setBalance(user, w.coins || 0);
		await env.DB.batch(batchQueries);

		// A member's bots follow their NSFW setting and age (cheap no-op for everyone else).
		const bots = await import('../../platform/bots/index.js');
		if (await bots.ownsBots(env, uuid)) {
			await bots.syncBotsWithOwner(env, { ...user, id: uuid }).catch((e) => console.error('[BOT-SYNC-FAIL]', e));
		}

		const sig = webStateSig(user);
		if (user._webStateSig !== sig) {
			Object.defineProperty(user, '_webStateSig', { value: sig, writable: true, enumerable: false, configurable: true });
			const { pushWebState } = await import('../../platform/web/inbound.js');
			await pushWebState(env, uuid).catch((e) => console.error('[WEB-STATE-PUSH-FAIL]', e));
		}
	} catch (e) {
		console.error(`saveUser failed:`, e);
	}
}

export async function resolveTID(env, input) {
	if (!input) return null;
	const inputStr = input.toString();

	if (inputStr.startsWith('u_')) {
		const row = await env.DB.prepare('SELECT id FROM users WHERE bot_id = ?').bind(inputStr).first();
		return row ? row.id : null;
	}
	if (inputStr.startsWith('r')) {
		const row = await env.DB.prepare('SELECT id FROM users WHERE referral_code = ?').bind(inputStr).first();
		return row ? row.id : null;
	}
	if (inputStr.startsWith('ibx')) {
		const row = await env.DB.prepare('SELECT id FROM users WHERE inbox_code = ?').bind(inputStr).first();
		return row ? row.id : null;
	}

	// If it's a numeric Telegram ID, fetch the migrated UUIDv4 primary key
	if (/^\d{7,}$/.test(inputStr)) {
		const row = await env.DB.prepare('SELECT id FROM users WHERE telegram_id = ?').bind(inputStr).first();
		if (!row) {
			// Fallback for unmigrated entries where primary key is still the Telegram ID
			const fallbackRow = await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(inputStr).first();
			return fallbackRow ? fallbackRow.id : null;
		}
		return row.id;
	}

	// Default: It is already a UUIDv4 primary key
	return inputStr;
}

export async function linkAlias(env, alias, tid) {
	try {
		const cleanAlias = alias !== undefined ? alias : null;
		await env.DB.prepare('UPDATE users SET bot_id = ? WHERE id = ?').bind(cleanAlias, getCleanId(tid)).run();
	} catch (e) {
		console.error('linkAlias failed:', e);
	}
}

export async function getAllUserIds(env, limit = 1000) {
	try {
		const { results } = await env.DB.prepare('SELECT id FROM users ORDER BY created_at DESC LIMIT ?').bind(limit).all();
		return results.map((r) => r.id);
	} catch (e) {
		console.error('getAllUserIds failed:', e);
		return [];
	}
}

export async function getModUserIds(env) {
	try {
		const { results } = await env.DB.prepare('SELECT id FROM users WHERE is_mod = 1').all();
		return results.map((r) => r.id);
	} catch (e) {
		console.error('getModUserIds failed:', e);
		return [];
	}
}

export async function getActiveGroupIds(env) {
	try {
		const { results } = await env.DB.prepare("SELECT id FROM rooms WHERE status != 'ended'").all();
		return results.map((r) => r.id);
	} catch (e) {
		console.error('getActiveGroupIds failed:', e);
		return [];
	}
}
