// Replace the contents of src/lib/db/jail.js with this:

import { getUser, saveUser } from './users.js';
import { joinRoom, getRoomRoster } from './rooms.js';
import { t } from '../../config/locales.js';
import { sendMessageHTML } from '../telegram.js';
import { JAIL_DURATION_MS, JAIL_VOTES_REQUIRED, JAIL_VOTE_EXPIRY_MS } from '../../config/constants.js';
import { resolveIdentity } from '../../lib/db.js';

let tablesInitialized = false;

async function ensureJailTables(db) {
	if (tablesInitialized) return;
	try {
		await db.prepare('ALTER TABLE users ADD COLUMN arcade_multiplier INTEGER DEFAULT 1').run();
	} catch (e) {}
	try {
		await db.prepare('ALTER TABLE users ADD COLUMN ghost_until INTEGER DEFAULT 0').run();
	} catch (e) {}
	try {
		await db.prepare('ALTER TABLE users ADD COLUMN ghost_enabled INTEGER DEFAULT 0').run();
	} catch (e) {}
	try {
		// 🎯 Schema Update: Added dynamic entry salt
		await db.prepare('ALTER TABLE users ADD COLUMN ghost_salt INTEGER DEFAULT 0').run();
	} catch (e) {}
	try {
		// 🎯 Schema Update: Added missing rep_points column
		await db.prepare('ALTER TABLE users ADD COLUMN rep_points INTEGER DEFAULT 0').run();
	} catch (e) {}

	try {
		await db.batch([
			db.prepare(`
				CREATE TABLE IF NOT EXISTS clubs (
					id TEXT PRIMARY KEY,
					owner_id TEXT,
					title TEXT,
					balance INTEGER DEFAULT 0,
					price_day INTEGER DEFAULT 5,
					price_week INTEGER DEFAULT 25,
					price_month INTEGER DEFAULT 75,
					price_lifetime INTEGER DEFAULT 500,
					created_at INTEGER
				)
			`),
			db.prepare(`
				CREATE TABLE IF NOT EXISTS club_employees (
					club_id TEXT,
					user_id TEXT,
					salary INTEGER DEFAULT 100,
					last_paid_at INTEGER DEFAULT 0,
					PRIMARY KEY(club_id, user_id)
				)
			`),
			db.prepare(`
				CREATE TABLE IF NOT EXISTS club_memberships (
					club_id TEXT,
					user_id TEXT,
					expires_at INTEGER,
					PRIMARY KEY(club_id, user_id)
				)
			`),
			db.prepare(`
				CREATE TABLE IF NOT EXISTS club_messages_count (
					club_id TEXT,
					user_id TEXT,
					msg_count INTEGER DEFAULT 0,
					PRIMARY KEY(club_id, user_id)
				)
			`),
		]);
	} catch (e) {
		console.error('[CLUBS-TABLES-INIT-FAIL]', e);
	}

	try {
		// 🎯 Schema Update: Added dynamic gift-specific counter table
		await db
			.prepare(
				`
			CREATE TABLE IF NOT EXISTS user_gifts (
				user_id TEXT,
				gift_id TEXT,
				count INTEGER,
				PRIMARY KEY(user_id, gift_id)
			)
		`,
			)
			.run();
	} catch (e) {}

	try {
		await db.batch([
			db.prepare(`
				CREATE TABLE IF NOT EXISTS jail_sentences (
					user_id TEXT PRIMARY KEY,
					jail_id TEXT,
					expires_at INTEGER,
					original_group_id TEXT
				)
			`),
			db.prepare(`
				CREATE TABLE IF NOT EXISTS jail_votes (
					group_id TEXT,
					target_id TEXT,
					voter_id TEXT,
					created_at INTEGER,
					PRIMARY KEY(group_id, target_id, voter_id)
				)
			`),
			// 🎯 RELATIONAL REPORTS: Schema definition for detailed moderator forensics [4]
			db.prepare(`
				CREATE TABLE IF NOT EXISTS user_reports (
					target_id TEXT,
					reporter_id TEXT,
					reason TEXT,
					created_at INTEGER,
					PRIMARY KEY(target_id, reporter_id)
				)
			`),
		]);
		tablesInitialized = true;
	} catch (e) {
		console.error('[JAIL-TABLES-INIT-FAIL]', e);
	}
}

export async function getJailSentence(env, userId) {
	if (userId === undefined || userId === null) return null; // a brand-new user has no id yet
	await ensureJailTables(env.DB);
	try {
		const row = await env.DB.prepare('SELECT * FROM jail_sentences WHERE user_id = ?').bind(userId.toString()).first();
		if (!row) return null;

		// 🎯 INDEFINITE SENTENCES: Only automatically delete/expire the record if expires_at is greater than 0
		if (row.expires_at > 0 && Date.now() >= row.expires_at) {
			await env.DB.prepare('DELETE FROM jail_sentences WHERE user_id = ?').bind(userId.toString()).run();
			return null;
		}
		return {
			userId: row.user_id,
			jailId: row.jail_id,
			expiresAt: row.expires_at,
			originalGroupId: row.original_group_id,
		};
	} catch (e) {
		console.error(`getJailSentence failed for ${userId}:`, e);
		return null;
	}
}

export async function isUserJailed(env, userId) {
	const sentence = await getJailSentence(env, userId);
	return !!sentence;
}

// src/lib/db/jail.js

export async function jailUser(env, userId, jailId, durationMs, originalGroupId = null) {
	await ensureJailTables(env.DB);

	// 🎯 FIXED: If durationMs is 0 (indefinite), expiresAt is written as 0. Otherwise, calculate expiry.
	const expiresAt = durationMs === 0 ? 0 : Date.now() + durationMs;

	try {
		await env.DB.prepare(
			`INSERT OR REPLACE INTO jail_sentences (user_id, jail_id, expires_at, original_group_id)
			 VALUES (?, ?, ?, ?)`,
		)
			.bind(userId.toString(), jailId, expiresAt, originalGroupId)
			.run();
	} catch (e) {
		console.error(`jailUser failed for ${userId}:`, e);
	}
}

export async function releaseUser(env, userId) {
	await ensureJailTables(env.DB);
	try {
		await env.DB.prepare('DELETE FROM jail_sentences WHERE user_id = ?').bind(userId.toString()).run();
	} catch (e) {
		console.error(`releaseUser failed for ${userId}:`, e);
	}
}

export async function getJailVotesCount(env, groupId, targetId) {
	await ensureJailTables(env.DB);
	const expiryWindow = JAIL_VOTE_EXPIRY_MS || 2 * 60 * 60 * 1000; // Fallback to 2 hours
	const threshold = Date.now() - expiryWindow;

	try {
		// 🎯 CLEAN ON THE FLY: Purge any expired votes across the table to keep SQLite clean
		await env.DB.prepare('DELETE FROM jail_votes WHERE created_at <= ?')
			.bind(threshold)
			.run()
			.catch(() => {});

		// Query only active votes cast within the last 2 hours
		const row = await env.DB.prepare('SELECT COUNT(*) as count FROM jail_votes WHERE group_id = ? AND target_id = ? AND created_at > ?')
			.bind(groupId, targetId.toString(), threshold)
			.first();

		return row ? row.count : 0;
	} catch (e) {
		console.error('getJailVotesCount failed:', e);
		return 0;
	}
}

export async function castJailVote(env, groupId, targetId, voterId) {
	await ensureJailTables(env.DB);
	try {
		const res = await env.DB.prepare(
			`INSERT OR IGNORE INTO jail_votes (group_id, target_id, voter_id, created_at)
			 VALUES (?, ?, ?, ?)`,
		)
			.bind(groupId, targetId.toString(), voterId.toString(), Date.now())
			.run();

		const isNew = res && res.meta && res.meta.changes > 0;
		const count = await getJailVotesCount(env, groupId, targetId);
		return { isNew, count };
	} catch (e) {
		console.error('castJailVote failed:', e);
		return { isNew: false, count: 0 };
	}
}

export async function clearJailVotes(env, groupId, targetId) {
	await ensureJailTables(env.DB);
	try {
		await env.DB.prepare('DELETE FROM jail_votes WHERE group_id = ? AND target_id = ?').bind(groupId, targetId.toString()).run();
	} catch (e) {
		console.error('clearJailVotes failed:', e);
	}
}

export async function getOriginalSenderOfMsg(env, roomId, globalId) {
	try {
		const row = await env.DB.prepare('SELECT user_id FROM message_maps WHERE room_id = ? AND global_id = ? LIMIT 1')
			.bind(roomId, globalId)
			.first();
		return row ? row.user_id : null;
	} catch (e) {
		console.error('getOriginalSenderOfMsg failed:', e);
		return null;
	}
}

export async function getJailedSentences(env) {
	await ensureJailTables(env.DB);
	try {
		const { results } = await env.DB.prepare('SELECT user_id, jail_id, expires_at, original_group_id FROM jail_sentences').all();
		return results || [];
	} catch (e) {
		console.error('getJailedSentences failed:', e);
		return [];
	}
}

export async function executeJailVote(env, chatId, user, targetId, token, lang) {
	const senderUuid = await resolveIdentity(env, chatId);
	const targetUuid = await resolveIdentity(env, targetId);

	if (senderUuid === targetUuid) {
		return {
			success: false,
			err: 'err_jail_self',
			msg: t(lang, 'err_jail_self') === 'err_jail_self' ? '❌ You cannot send yourself to jail!' : t(lang, 'err_jail_self'),
		};
	}
	if (targetId.toString() === chatId.toString()) {
		return {
			success: false,
			err: 'err_jail_self',
			msg: t(lang, 'err_jail_self') === 'err_jail_self' ? '❌ You cannot send yourself to jail!' : t(lang, 'err_jail_self'),
		};
	}

	let targetUser = await getUser(env, targetId);
	if (!targetUser || targetUser.groupId !== user.groupId) {
		return {
			success: false,
			err: 'err_jail_target_not_in_room',
			msg:
				t(lang, 'err_jail_target_not_in_room') === 'err_jail_target_not_in_room'
					? '❌ That user is not in this room.'
					: t(lang, 'err_jail_target_not_in_room'),
		};
	}

	if (targetUser.isAdmin || targetUser.isMod) {
		// 🛡️ STAFF GHOST IMMUNITY: If they are staff AND in Ghost Mode, we trigger a FAKE jail payout!
		const isGhost = targetUser.ghostEnabled && (targetUser.wallet?.isPremium || (targetUser.ghostUntil || 0) > Date.now());
		if (isGhost) {
			const votesNeeded = JAIL_VOTES_REQUIRED || 3;
			const { isNew, count: currentVotes } = await castJailVote(env, user.groupId, targetUuid, senderUuid);

			if (!isNew) {
				return {
					success: false,
					err: 'err_jail_already_voted',
					msg: '❌ You have already voted to jail this user!',
				};
			}

			const { getObserverGhostIndex } = await import('./rooms.js');
			const gIdx = getObserverGhostIndex(user.groupId, targetId, chatId, targetUser.ghostSalt || 0); // 🎯 Passed targetUser.ghostSalt
			const ghostName = `Ghost_${gIdx}`;

			if (currentVotes >= votesNeeded) {
				await clearJailVotes(env, user.groupId, targetUuid);

				// Send private warning notice to the staff member to maintain their cover
				const warning =
					`⚠️ <b>Jail Deception Triggered:</b>\n\n` +
					`Users in your room have voted to jail your Ghost identity (<b>${ghostName}</b>).\n\n` +
					`We have announced to the room that you got jailed to protect your identity, but because you are staff, you are immune and were NOT actually moved to jail. Please refrain from sending messages in that room to maintain your cover!`;

				await sendMessageHTML(targetId, warning, token).catch(() => {});

				return {
					success: true,
					sentenced: true,
					targetId,
					targetName: ghostName,
					jailId: 'sfw_jail',
					oldGroupId: user.groupId,
					targetUser,
					isFakeJail: true,
				};
			} else {
				const voterName =
					user.profile?.nickname !== 'identity_anon' && user.profile?.nickname !== 'Anon' ? user.profile.nickname : user.tempName;
				return { success: true, sentenced: false, targetName: ghostName, voterName, currentVotes, votesNeeded };
			}
		}

		return {
			success: false,
			err: 'err_jail_staff',
			msg: t(lang, 'err_jail_staff') === 'err_jail_staff' ? '❌ You cannot jail a staff member!' : t(lang, 'err_jail_staff'),
		};
	}

	const votesNeeded = JAIL_VOTES_REQUIRED || 3;
	// Votes are per account (a voter on Telegram and web is still one voter).
	const { isNew, count: currentVotes } = await castJailVote(env, user.groupId, targetUuid, senderUuid);

	if (!isNew) {
		return {
			success: false,
			err: 'err_jail_already_voted',
			msg:
				t(lang, 'err_jail_already_voted') === 'err_jail_already_voted'
					? '❌ You have already voted to jail this user!'
					: t(lang, 'err_jail_already_voted'),
		};
	}

	const targetName =
		targetUser.profile?.nickname !== 'identity_anon' && targetUser.profile?.nickname !== 'Anon'
			? targetUser.profile.nickname
			: targetUser.tempName;
	const voterName = user.profile?.nickname !== 'identity_anon' && user.profile?.nickname !== 'Anon' ? user.profile.nickname : user.tempName;

	if (currentVotes >= votesNeeded) {
		// 🎯 FIXED: Direct, robust SQL lookup for any room type (Lobbies, Parties, Clubs, Groups)
		const roomMeta = await env.DB.prepare('SELECT type FROM rooms WHERE id = ?').bind(user.groupId).first();
		const isNsfw = roomMeta ? roomMeta.type === 'nsfw' : false;
		const jailId = isNsfw ? 'nsfw_jail' : 'sfw_jail';

		await clearJailVotes(env, user.groupId, targetUuid);
		const { imprison } = await import('../../core/jail.js');
		const done = await imprison(env, targetUuid, {
			durationMs: jailDurationMs(jailId),
			jailId,
			reason: `${votesNeeded} people in the room voted to jail you`,
		});
		if (!done.ok) return { success: false, err: 'err_jail_staff', msg: '❌ That user cannot be jailed.' };

		return { success: true, sentenced: true, alreadyMoved: true, targetId: targetUuid, targetName, jailId, oldGroupId: user.groupId, targetUser };
	} else {
		return { success: true, sentenced: false, targetName, voterName, currentVotes, votesNeeded };
	}
}

function jailDurationMs(jailId) {
	return JAIL_DURATION_MS || 30 * 60 * 1000;
}
