// src/handlers/admin/system.js
import { sendMessageHTML } from './send.js';
import { saveUser, migrateUser, getUser } from '../../core/user.js';
import { getRoom, saveRoom, getRoomRoster, joinRoom } from '../../lib/db.js';
import { t } from '../../config/locales.js';
import { esc } from '../../lib/utils.js';

export async function handleSystemAdmin(cmd, args, chatId, env, token) {
	switch (cmd) {
		case 'migrateuuids': {
			let batchSize = parseInt(args[2], 10);
			if (isNaN(batchSize) || batchSize <= 0) batchSize = 15;

			await sendMessageHTML(chatId, `🚜 <b>Scanning database for numeric Telegram IDs...</b>`, token);

			const { results: candidates } = await env.DB.prepare(
				`SELECT id, created_at FROM users 
				 WHERE length(id) < 15 
				   AND id NOT LIKE '%-%'
				 LIMIT ?`,
			)
				.bind(batchSize)
				.all();

			if (!candidates || candidates.length === 0) {
				return sendMessageHTML(
					chatId,
					'🎉 <b>Migration Complete!</b> Every active account has been fully converted to a secure UUIDv4! 🏆',
					token,
				);
			}

			await sendMessageHTML(
				chatId,
				`⚙️ <b>Found ${candidates.length} candidates.</b>\n<i>Compiling atomic relational update batches...</i>`,
				token,
			);

			let processedCount = 0;
			const now = Date.now();

			for (const cand of candidates) {
				const oldId = cand.id.toString();
				const newUuid = crypto.randomUUID();
				const createdAt = cand.created_at || now;

				// 🎯 DEFERRAL INITIATOR: Suspends foreign key checks until transaction commits
				const transactionBatch = [
					env.DB.prepare('PRAGMA defer_foreign_keys = ON'),

					// A. Map in identities table
					env.DB.prepare('INSERT OR REPLACE INTO identities (id, telegram_id, created_at) VALUES (?, ?, ?)').bind(
						newUuid,
						oldId,
						createdAt,
					),

					// B. Update primary users table
					env.DB.prepare('UPDATE users SET id = ? WHERE id = ?').bind(newUuid, oldId),

					// C. Update all profile / configuration sub-tables
					env.DB.prepare('UPDATE user_languages SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE user_interests SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE user_boundaries SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE user_titles SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),

					// D. Update social tables (handles both self and target columns)
					env.DB.prepare('UPDATE friendships SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE friendships SET friend_id = ? WHERE friend_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE blocks SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE blocks SET blocked_id = ? WHERE blocked_id = ?').bind(newUuid, oldId),

					// E. Update rooms & rosters
					env.DB.prepare('UPDATE rooms SET host_id = ? WHERE host_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE rooms SET last_victim_id = ? WHERE last_victim_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE room_members SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),

					// F. Update inbox & messaging layers
					env.DB.prepare('UPDATE inbox_messages SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE inbox_messages SET from_id = ? WHERE from_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE room_messages SET sender_id = ? WHERE sender_id = ?').bind(newUuid, oldId),

					// G. Update gamification & feedback logs
					env.DB.prepare('UPDATE rating_cooldowns SET voter_id = ? WHERE voter_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE rating_cooldowns SET target_id = ? WHERE target_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE room_game_states SET last_victim_id = ? WHERE last_victim_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE poke_cooldowns SET sender_id = ? WHERE sender_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE poke_cooldowns SET target_id = ? WHERE target_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE match_skips SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE match_skips SET skipped_id = ? WHERE skipped_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE group_skips SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),

					// H. Update Werewolf session tables
					env.DB.prepare('UPDATE werewolf_games SET host_id = ? WHERE host_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE werewolf_players SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE werewolf_actions SET voter_id = ? WHERE voter_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE werewolf_actions SET target_id = ? WHERE target_id = ?').bind(newUuid, oldId),

					// I. Update Blackjack session tables
					env.DB.prepare('UPDATE blackjack_games SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE blackjack_tables SET host_id = ? WHERE host_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE blackjack_players SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),

					// J. Update Polls tables
					env.DB.prepare('UPDATE polls SET creator_id = ? WHERE creator_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE poll_votes SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE poll_messages SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),

					// K. Update Gifts & Shop
					env.DB.prepare('UPDATE pending_gifts SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE pending_gifts SET target_id = ? WHERE target_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE user_gifts SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),

					// L. Update Jails, RSvPs, and Penalties
					env.DB.prepare('UPDATE jail_sentences SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE jail_votes SET target_id = ? WHERE target_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE jail_votes SET voter_id = ? WHERE voter_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE party_bans SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE party_mutes SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE party_rsvps SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),

					// M. Update Ledger & Financial transactions
					env.DB.prepare('UPDATE user_transactions SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE user_transactions SET target_id = ? WHERE target_id = ?').bind(newUuid, oldId),

					// N. Update Support, Poker, and Translation exemptions
					env.DB.prepare('UPDATE support_tickets SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE poker_tables SET host_id = ? WHERE host_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE poker_tables SET turn_user_id = ? WHERE turn_user_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE poker_players SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE user_no_trans SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE user_no_trans SET target_id = ? WHERE target_id = ?').bind(newUuid, oldId),

					// O. Update Masquerade session tables
					env.DB.prepare('UPDATE masquerade_games SET host_id = ? WHERE host_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE masquerade_games SET current_target_id = ? WHERE current_target_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE masquerade_players SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE masquerade_votes SET voter_id = ? WHERE voter_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE masquerade_votes SET guessed_user_id = ? WHERE guessed_user_id = ?').bind(newUuid, oldId),

					// P. Update Betting & Vault events
					env.DB.prepare('UPDATE bet_events SET creator_id = ? WHERE creator_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE user_bets SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),

					// Q. Update Clubs & Businesses
					env.DB.prepare('UPDATE clubs SET owner_id = ? WHERE owner_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE club_employees SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE club_memberships SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE club_messages_count SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),

					// R. Update Reports and Active Sessions
					env.DB.prepare('UPDATE user_reports SET target_id = ? WHERE target_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE user_reports SET reporter_id = ? WHERE reporter_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE user_sessions SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),
					env.DB.prepare('UPDATE banned_users SET user_id = ? WHERE user_id = ?').bind(newUuid, oldId),

					env.DB.prepare('PRAGMA defer_foreign_keys = OFF'),
				];

				await env.DB.batch(transactionBatch);
				processedCount++;
			}

			let txt = `✅ <b>Batch Migration Successful!</b>\n\n`;
			txt += `• Standardized: <b>${processedCount}</b> users to UUIDv4\n\n`;
			txt += `👉 Run <code>/admin migrateuuids ${batchSize}</code> to process the next batch!`;

			return sendMessageHTML(chatId, txt, token);
		}

		case 'detox': {
			await sendMessageHTML(
				chatId,
				'🧹 <b>De-duplicating database rows & purging phantom rosters...</b>\n<i>Running global sweeps...</i>',
				token,
			);

			// 1. Fetch all legacy numeric IDs currently in the users table
			const { results: legacyUsers } = await env.DB.prepare(
				`SELECT id FROM users 
				 WHERE length(id) < 15 
				   AND id NOT LIKE '%-%'`,
			).all();

			let deletedCount = 0;
			let migratedCount = 0;

			for (const row of legacyUsers) {
				const oldId = row.id.toString();

				const mapping = await env.DB.prepare('SELECT id FROM identities WHERE telegram_id = ?').bind(oldId).first();

				if (mapping) {
					const uuid = mapping.id;

					const uuidRowExists = await env.DB.prepare('SELECT 1 FROM users WHERE id = ?').bind(uuid).first();

					if (uuidRowExists) {
						// 🎯 DUPLICATE DETECTED: Delete old row safely using deferred foreign keys [1.2.2]
						await env.DB.batch([
							env.DB.prepare('PRAGMA defer_foreign_keys = ON'),
							env.DB.prepare('DELETE FROM users WHERE id = ?').bind(oldId),
							env.DB.prepare('DELETE FROM room_members WHERE user_id = ?').bind(oldId),
							env.DB.prepare('DELETE FROM user_languages WHERE user_id = ?').bind(oldId),
							env.DB.prepare('DELETE FROM user_interests WHERE user_id = ?').bind(oldId),
							env.DB.prepare('DELETE FROM user_boundaries WHERE user_id = ?').bind(oldId),
							env.DB.prepare('DELETE FROM user_titles WHERE user_id = ?').bind(oldId),
							env.DB.prepare('DELETE FROM friendships WHERE user_id = ?').bind(oldId),
							env.DB.prepare('DELETE FROM blocks WHERE user_id = ?').bind(oldId),
							env.DB.prepare('PRAGMA defer_foreign_keys = OFF'),
						]);
						deletedCount++;
					} else {
						// 🎯 ORPHAN DETECTED: Migrate old row safely using deferred foreign keys [1.2.2]
						const transactionBatch = [
							env.DB.prepare('PRAGMA defer_foreign_keys = ON'),
							env.DB.prepare('UPDATE users SET id = ? WHERE id = ?').bind(uuid, oldId),
							env.DB.prepare('UPDATE user_languages SET user_id = ? WHERE user_id = ?').bind(uuid, oldId),
							env.DB.prepare('UPDATE user_interests SET user_id = ? WHERE user_id = ?').bind(uuid, oldId),
							env.DB.prepare('UPDATE user_boundaries SET user_id = ? WHERE user_id = ?').bind(uuid, oldId),
							env.DB.prepare('UPDATE user_titles SET user_id = ? WHERE user_id = ?').bind(uuid, oldId),
							env.DB.prepare('UPDATE friendships SET user_id = ? WHERE user_id = ?').bind(uuid, oldId),
							env.DB.prepare('UPDATE friendships SET friend_id = ? WHERE friend_id = ?').bind(uuid, oldId),
							env.DB.prepare('UPDATE blocks SET user_id = ? WHERE user_id = ?').bind(uuid, oldId),
							env.DB.prepare('UPDATE blocks SET blocked_id = ? WHERE blocked_id = ?').bind(uuid, oldId),
							env.DB.prepare('UPDATE rooms SET host_id = ? WHERE host_id = ?').bind(uuid, oldId),
							env.DB.prepare('UPDATE room_members SET user_id = ? WHERE user_id = ?').bind(uuid, oldId),
							env.DB.prepare('UPDATE inbox_messages SET user_id = ? WHERE user_id = ?').bind(uuid, oldId),
							env.DB.prepare('UPDATE inbox_messages SET from_id = ? WHERE from_id = ?').bind(uuid, oldId),
							env.DB.prepare('UPDATE room_messages SET sender_id = ? WHERE sender_id = ?').bind(uuid, oldId),
							env.DB.prepare('UPDATE user_sessions SET user_id = ? WHERE user_id = ?').bind(uuid, oldId),
							env.DB.prepare('PRAGMA defer_foreign_keys = OFF'),
						];
						await env.DB.batch(transactionBatch);
						migratedCount++;
					}
				}
			}

			// 🎯 GLOBAL SWEEP: Clears out any orphaned relations [3]
			await env.DB.batch([
				env.DB.prepare('PRAGMA defer_foreign_keys = ON'),
				env.DB.prepare('DELETE FROM room_members WHERE user_id NOT IN (SELECT id FROM users)'),
				env.DB.prepare('DELETE FROM friendships WHERE user_id NOT IN (SELECT id FROM users) OR friend_id NOT IN (SELECT id FROM users)'),
				env.DB.prepare('DELETE FROM blocks WHERE user_id NOT IN (SELECT id FROM users) OR blocked_id NOT IN (SELECT id FROM users)'),
				env.DB.prepare('PRAGMA defer_foreign_keys = OFF'),
			]);

			let report = `🏁 <b>Database Detox Complete!</b>\n\n`;
			report += `├ Purged duplicate legacy records: <b>${deletedCount}</b>\n`;
			report += `├ Migrated orphaned records: <b>${migratedCount}</b>\n`;
			report += `└ 🧹 <b>Relational Sweep:</b> Successfully cleared all phantom room rosters and social links.`;

			return sendMessageHTML(chatId, report, token);
		}

		case 'recover': {
			await sendMessageHTML(
				chatId,
				'⚙️ <b>Initiating Ban Recovery Scan...</b>\n<i>Scanning D1 SQL kv_store and any bound Cloudflare KV namespaces...</i>',
				token,
			);

			let recovered = [];
			const now = Date.now();

			// 1. SCAN D1 SQLITE kv_store TABLE
			try {
				// A. Check for legacy array keys
				const legacyKeys = ['banned_users', 'banned_list', 'banned', 'bannedList'];
				for (const key of legacyKeys) {
					const row = await env.DB.prepare('SELECT value FROM kv_store WHERE key = ?').bind(key).first();
					if (row && row.value) {
						try {
							const parsed = JSON.parse(row.value);
							if (Array.isArray(parsed)) {
								for (const id of parsed) {
									recovered.push({ id: id.toString(), reason: 'RECOVERED_FROM_KV_ARRAY', by: 'SYSTEM_RECOVERY' });
								}
							}
						} catch (e) {}
					}
				}

				// B. Check for individual key prefixes (e.g. ban:12345)
				const individualRows = await env.DB.prepare("SELECT key, value FROM kv_store WHERE key LIKE 'ban:%' OR key LIKE 'banned:%'").all();

				for (const r of individualRows.results || []) {
					const parts = r.key.split(':');
					const potentialId = parts[1];
					if (potentialId && /^\d+$/.test(potentialId)) {
						let reason = 'RECOVERED_FROM_KV_KEY';
						try {
							const parsedVal = JSON.parse(r.value);
							if (parsedVal && typeof parsedVal === 'object') {
								reason = parsedVal.reason || reason;
							} else if (typeof parsedVal === 'string') {
								reason = parsedVal;
							}
						} catch (e) {}
						recovered.push({ id: potentialId, reason, by: 'SYSTEM_RECOVERY' });
					}
				}
			} catch (err) {
				console.error('[RECOVER-SQL-FAIL]', err);
			}

			// 2. SCAN BOUND CLOUDFLARE KV NAMESPACES (if any exist)
			try {
				for (const [bindingName, bindingVal] of Object.entries(env)) {
					// Dynamically identify any Cloudflare KV namespace bound to env
					if (bindingVal && typeof bindingVal === 'object' && typeof bindingVal.list === 'function') {
						const keysList = await bindingVal.list();
						for (const keyObj of keysList.keys || []) {
							const keyName = keyObj.name;

							// Individual ban key format (ban:12345 or banned:12345)
							if (keyName.startsWith('ban:') || keyName.startsWith('banned:')) {
								const parts = keyName.split(':');
								const potentialId = parts[1];
								if (potentialId && /^\d+$/.test(potentialId)) {
									const rawVal = await bindingVal.get(keyName);
									let reason = 'RECOVERED_FROM_CF_KV_KEY';
									try {
										const parsedVal = JSON.parse(rawVal);
										if (parsedVal && typeof parsedVal === 'object') {
											reason = parsedVal.reason || reason;
										} else if (typeof parsedVal === 'string') {
											reason = parsedVal;
										}
									} catch (e) {}
									recovered.push({ id: potentialId, reason, by: `CF_KV_${bindingName}` });
								}
							}

							// Legacy ban array format
							if (['banned_users', 'banned_list', 'banned', 'bannedList'].includes(keyName)) {
								const rawVal = await bindingVal.get(keyName);
								if (rawVal) {
									try {
										const parsed = JSON.parse(rawVal);
										if (Array.isArray(parsed)) {
											for (const id of parsed) {
												recovered.push({ id: id.toString(), reason: 'RECOVERED_FROM_CF_KV_ARRAY', by: `CF_KV_${bindingName}` });
											}
										}
									} catch (e) {}
								}
							}
						}
					}
				}
			} catch (err) {
				console.error('[RECOVER-CF-KV-FAIL]', err);
			}

			// 3. PERSIST RECOVERED BANS TO SQL BANNED_USERS TABLE
			let added = 0;
			const deduplicated = [];
			const seen = new Set();

			for (const item of recovered) {
				if (!seen.has(item.id)) {
					seen.add(item.id);
					deduplicated.push(item);
				}
			}

			for (const item of deduplicated) {
				// Check if they are already in the relational banned_users table
				const alreadyBannedRow = await env.DB.prepare('SELECT 1 FROM banned_users WHERE user_id = ?').bind(item.id).first();

				if (!alreadyBannedRow) {
					// Insert cleanly into relational SQLite table
					await env.DB.prepare('INSERT INTO banned_users (user_id, reason, banned_by, banned_at) VALUES (?, ?, ?, ?)')
						.bind(item.id, item.reason.substring(0, 100), item.by, now)
						.run();

					added++;
				}
			}

			let txt = `🔨 <b>Ban Recovery Complete!</b>\n\n`;
			txt += `├ Total Candidate Records Found: <b>${recovered.length}</b>\n`;
			txt += `├ Unique Identities Scanned: <b>${seen.size}</b>\n`;
			txt += `└ Successfully Restored to SQL: 🎉 <b>+${added} bans</b>\n\n`;
			txt += `Type <code>/admin bans</code> to audit your updated banned directory.`;

			return sendMessageHTML(chatId, txt, token);
		}

		case 'repair': {
			const targetId = args[2];
			if (!targetId) return sendMessageHTML(chatId, 'Usage: /admin repair [id/alias]', token);

			const { resolveTID } = await import('../../lib/db.js');
			const tid = await resolveTID(env, targetId);
			if (!tid) return sendMessageHTML(chatId, '❌ User not found.', token);

			let u = await getUser(env, tid);
			if (u) {
				if (u.groupId) {
					const { leaveGroup } = await import('../../core/groups.js');
					await leaveGroup(env, tid, u, token).catch(() => {});
				}

				const { dequeue } = await import('../../core/matching.js');
				await dequeue(env, tid);

				u.state = 'idle';
				u.groupId = null;
				u.partnerId = null;
				u.awaitingInput = null;

				await saveUser(env, tid, u);

				await sendMessageHTML(tid, '🔧 <b>System Repair:</b> Your session has been reset by an admin. Type /menu to resume.', token).catch(
					() => {},
				);

				return sendMessageHTML(chatId, `✅ <b>Deep Repair Complete:</b> <code>${tid}</code> has been fully reset to IDLE.`, token);
			}
			return sendMessageHTML(chatId, '❌ Database record missing.', token);
		}

		case 'fixrooms': {
			await sendMessageHTML(chatId, '⚙️ <b>Scanning rooms schema to restore rosters...</b>', token);

			const roomsRows = await env.DB.prepare('SELECT id FROM rooms').all();
			const activeRooms = roomsRows.results || [];

			let membersMigrated = 0;

			for (const room of activeRooms) {
				const gId = room.id;
				const members = await env.DB.prepare('SELECT id, bot_lang FROM users WHERE group_id = ?').bind(gId).all();
				for (const r of members.results || []) {
					await joinRoom(env, gId, r.id, r.bot_lang || 'en');
					membersMigrated++;
				}
			}

			return sendMessageHTML(
				chatId,
				`✅ <b>Relational Rooms Rebuilt:</b>\n\n` +
					`• Active Rooms: <b>${activeRooms.length}</b>\n` +
					`• Roster Members Linked: <b>${membersMigrated}</b>\n\n` +
					`All rosters are now fully active on SQL!`,
				token,
			);
		}

		case 'migratelocations': {
			const allUsersRows = await env.DB.prepare('SELECT id FROM users').all();
			const allUsers = (allUsersRows.results || []).map((r) => r.id);
			const totalUsers = allUsers.length;

			const batchSize = 10;
			let page = parseInt(args[2], 10) || 1;
			if (page < 1) page = 1;

			const startIdx = (page - 1) * batchSize;
			const endIdx = startIdx + batchSize;

			if (startIdx >= totalUsers) {
				return sendMessageHTML(chatId, `🏁 <b>All batches are complete!</b> Total registered users scanned: <b>${totalUsers}</b>.`, token);
			}

			const batchUsers = allUsers.slice(startIdx, endIdx);

			await sendMessageHTML(
				chatId,
				`🚜 <b>Starting Location AI Migration (Batch ${page})</b>\nScanning users <code>${startIdx + 1}</code> to <code>${Math.min(endIdx, totalUsers)}</code> of <code>${totalUsers}</code>...`,
				token,
			);

			const { parseLocationWithAI } = await import('../../core/location.js');
			const { getCountryEmoji, sleep } = await import('../../lib/utils.js');

			let migratedCount = 0;
			let skippedCount = 0;
			let failedCount = 0;

			for (const uid of batchUsers) {
				let u = await getUser(env, uid);

				if (!u || !u.profile?.country) {
					skippedCount++;
					continue;
				}

				if (u.profile.location && u.profile.location.countryCode) {
					skippedCount++;
					continue;
				}

				const rawInput = u.profile.country;
				const locData = await parseLocationWithAI(env, rawInput);

				if (locData && locData.country) {
					u.profile.location = locData;
					const flag = getCountryEmoji(locData.countryCode);
					u.profile.country = `${locData.country} ${flag}`;
					await saveUser(env, uid, u);
					migratedCount++;
				} else {
					failedCount++;
				}

				await sleep(250);
			}

			const nextBatchCmd = `/admin migratelocations ${page + 1}`;
			let txt = `✅ <b>Batch ${page} Complete!</b>\n\n`;
			txt += `├ Standardized: <b>${migratedCount}</b> users\n`;
			txt += `├ Skipped (no data or already migrated): <b>${skippedCount}</b> users\n`;
			txt += `└ Unresolved fallback: <b>${failedCount}</b> users\n\n`;

			if (endIdx < totalUsers) {
				txt += `👉 To continue, run: <code>${nextBatchCmd}</code>`;
			} else {
				txt += `🏁 <b>Migration Finished!</b> All <b>${totalUsers}</b> profiles processed.`;
			}

			return sendMessageHTML(chatId, txt, token);
		}

		case 'sick': {
			await sendMessageHTML(chatId, '🩺 <b>Running System Diagnostics...</b>', token);

			const activeRoomsRows = await env.DB.prepare('SELECT id FROM rooms').all();
			const activeGroups = (activeRoomsRows.results || []).map((r) => r.id);

			const { getLobbyIds } = await import('../../config/lobbies.js');
			const lobbyIds = getLobbyIds();

			let ghosts = 0;
			let missingMeta = 0;
			let emptyLobbies = [];

			for (const gId of activeGroups) {
				const roster = await getRoomRoster(env, gId);
				const meta = await getRoom(env, gId);

				if (!meta) missingMeta++;
				if (roster.length === 0 && !lobbyIds.includes(gId)) ghosts++;
				if (roster.length === 0 && lobbyIds.includes(gId)) emptyLobbies.push(gId);
			}

			let report = `🩺 <b>Health Report</b>\n\n`;
			report += `📁 Active Rooms: <b>${activeGroups.length}</b>\n`;
			report += `👻 Ghost Groups (Empty): <b>${ghosts}</b>\n`;
			report += `❗ Missing Metadata: <b>${missingMeta}</b>\n`;
			report += `🏛️ Empty Lobbies: <b>${emptyLobbies.length}</b>\n\n`;

			if (ghosts > 0 || missingMeta > 0) {
				report += `<i>Tip: Use <code>/admin clean</code> to purge ghosts.</i>`;
			} else {
				report += `✅ <b>System is Healthy.</b>`;
			}

			return sendMessageHTML(chatId, report, token);
		}

		case 'clean': {
			const { cleanGroups } = await import('../../core/groups.js');
			const res = await cleanGroups(env);
			return sendMessageHTML(chatId, `✅ <b>Cleanup Complete</b>\nPurged ${res.removed} empty groups.`, token);
		}

		case 'recalc': {
			const totalMatchesRow = await env.DB.prepare('SELECT SUM(matches) as sum FROM users').first();
			const totalMatches = totalMatchesRow ? totalMatchesRow.sum || 0 : 0;

			await env.DB.prepare('INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES (?, ?)')
				.bind('stats_1v1', Math.floor(totalMatches / 2))
				.run();

			const fSum = await env.DB.prepare("SELECT SUM(amount) as sum FROM economy_logs WHERE type = 'faucet'").first();
			const sSum = await env.DB.prepare("SELECT SUM(amount) as sum FROM economy_logs WHERE type = 'sink'").first();

			await env.DB.prepare('INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES (?, ?)')
				.bind('econ_total_faucet', fSum ? fSum.sum || 0 : 0)
				.run();

			await env.DB.prepare('INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES (?, ?)')
				.bind('econ_total_sink', sSum ? sSum.sum || 0 : 0)
				.run();

			return sendMessageHTML(chatId, '✅ <b>Economy Recalculated.</b> Financial indices synchronized.', token);
		}

		case 'audit': {
			await sendMessageHTML(chatId, '🔍 <b>Deep Audit Started...</b>\n<i>Scanning rosters and user states.</i>', token);

			const { getLobbyIds } = await import('../../config/lobbies.js');
			const lobbyIds = getLobbyIds();
			const activeRoomsRows = await env.DB.prepare('SELECT id FROM rooms').all();
			const activeGroups = (activeRoomsRows.results || []).map((r) => r.id);

			let fixedUsers = 0;
			let fixedGroups = 0;

			for (const gid of activeGroups) {
				if (lobbyIds.includes(gid)) continue;

				const roster = await getRoomRoster(env, gid);
				const meta = await getRoom(env, gid);

				if (roster.length < 2 && !meta?.isParty) {
					for (const entry of roster) {
						const uid = entry.split('|')[0];
						const u = await getUser(env, uid);
						if (u && u.groupId === gid) {
							u.state = 'idle';
							u.groupId = null;
							await saveUser(env, uid, u);
							fixedUsers++;
							await sendMessageHTML(
								uid,
								'🧹 <b>System Audit:</b> You were in an inactive group search. You have been returned to the Main Menu.',
								token,
							).catch(() => {});
						}
					}
					await env.DB.prepare('DELETE FROM rooms WHERE id = ?').bind(gid).run();
					await env.DB.prepare('DELETE FROM room_members WHERE room_id = ?').bind(gid).run();
					fixedGroups++;
				}
			}

			const inconsistentUsersRows = await env.DB.prepare(`SELECT id FROM users WHERE state IN ('in_1v1', 'in_group')`).all();

			for (const r of inconsistentUsersRows.results || []) {
				const uid = r.id;
				const u = await getUser(env, uid);
				if (!u) continue;

				let changed = false;

				// 🎯 MUTUAL 1v1 CHECK: Verifies that both users in the pair point to each other cleanly
				if (u.state === 'in_1v1') {
					let invalid = false;
					if (!u.partnerId) {
						invalid = true;
					} else {
						const pData = await getUser(env, u.partnerId);
						if (!pData || pData.state !== 'in_1v1' || pData.partnerId !== uid) {
							invalid = true;
						}
					}

					if (invalid) {
						u.state = 'idle';
						u.partnerId = null;
						changed = true;
					}
				}

				if (u.state === 'in_group' && u.groupId) {
					const roomExists = activeGroups.includes(u.groupId);
					if (!roomExists) {
						u.state = 'idle';
						u.groupId = null;
						changed = true;
					} else {
						const roster = await getRoomRoster(env, u.groupId);
						if (!roster.some((entry) => entry.startsWith(uid))) {
							u.state = 'idle';
							u.groupId = null;
							changed = true;
						}
					}
				}

				if (changed) {
					await saveUser(env, uid, u);
					fixedUsers++;
				}
			}
			return sendMessageHTML(
				chatId,
				`✅ <b>Audit Complete</b>\n\n` +
					`🛠 Fixed Users: <b>${fixedUsers}</b>\n` +
					`🗑 Purged Groups: <b>${fixedGroups}</b>\n\n` +
					`<i>The system is now synchronized.</i>`,
				token,
			);
		}

		// Append this case handler inside handleSystemAdmin() in src/handlers/admin/system.js:

		case 'vacuum': {
			await sendMessageHTML(
				chatId,
				'🧹 <b>Defragmenting database...</b>\n<i>Running SQL VACUUM to reclaim disk space. Please wait...</i>',
				token,
			);
			try {
				await env.DB.prepare('VACUUM').run();
				return sendMessageHTML(
					chatId,
					'✅ <b>Database Vacuum Complete:</b> Stale SQLite pages have been released, and the production file has been compacted.',
					token,
				);
			} catch (e) {
				return sendMessageHTML(chatId, `❌ <b>Vacuum Failed:</b> <code>${esc(e.message)}</code>`, token);
			}
		}

		// src/handlers/admin/system.js (Append this case block)

		case 'clean_economy': {
			await sendMessageHTML(
				chatId,
				'🏦 <b>Initiating Economy Audit & Self-Gifting Purge...</b>\n<i>Scanning transaction ledgers for self-gifting exploits...</i>',
				token,
			);

			try {
				// Clean up any self-friendships that were established via the exploit
				await env.DB.prepare('DELETE FROM friendships WHERE user_id = friend_id').run();

				// Locate all transactions where a user successfully sent coins to themselves
				const { results } = await env.DB.prepare(
					`
					SELECT ut.user_id, SUM(ut.amount) as exploited_amount
					FROM user_transactions ut
					LEFT JOIN identities i ON ut.target_id = i.telegram_id OR ut.target_id = i.id
					WHERE ut.type LIKE 'gift_coins_received%'
					  AND (ut.user_id = ut.target_id OR i.id = ut.user_id)
					GROUP BY ut.user_id
				`,
				).all();

				if (!results || results.length === 0) {
					return sendMessageHTML(chatId, '✅ <b>All Clear!</b> No self-gifting exploits detected in the transaction history.', token);
				}

				let auditReport = `🏦 <b>ECONOMY PURGE REPORT</b>\n`;
				auditReport += `──────────────────────\n\n`;
				let totalReclaimed = 0;

				for (const row of results) {
					const userId = row.user_id;
					const exploited = row.exploited_amount;

					const u = await getUser(env, userId);
					const name = u ? u.profile?.nickname || u.tempName : 'Unknown';

					// Claw back the exploited amount from their current balance (cannot drop below 0)
					await env.DB.prepare('UPDATE users SET coins = MAX(0, coins - ?) WHERE id = ?').bind(exploited, userId).run();

					// Record a ledger correction record to keep transaction logs straight
					await env.DB.prepare('INSERT INTO user_transactions (user_id, amount, type, created_at) VALUES (?, ?, ?, ?)')
						.bind(userId, -exploited, 'economy_correction_self_gift_purge', Date.now())
						.run();

					auditReport += `• <b>${esc(name)}</b> (UUID: <code>${userId}</code>)\n`;
					auditReport += `  └ Deducted: <b>-${exploited} 🪙</b> (Wallet corrected)\n\n`;
					totalReclaimed += exploited;
				}

				// Synchronize the total sink metrics in the economy logger
				const { trackEconomy } = await import('../../lib/db.js');
				await trackEconomy(env, totalReclaimed, 'sink');
				await trackEconomy(env, totalReclaimed, 'econ_spend_adminburn');

				auditReport += `🏁 <b>Purge Complete!</b>\nReclaimed a total of <b>${totalReclaimed} 🪙</b> back from circulation.`;
				return sendMessageHTML(chatId, auditReport, token);
			} catch (e) {
				console.error('[CLEAN-ECONOMY-FAIL]', e);
				return sendMessageHTML(chatId, `❌ <b>Purge Failed:</b> <code>${esc(e.message)}</code>`, token);
			}
		}
	}
}
