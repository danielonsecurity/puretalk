// src/handlers/admin/users.js
import { getUser, saveUser, resolveIdentity, banUser, unbanUser, isUserBanned } from '../../lib/db.js';
import { sendMessage, sendMessageHTML } from './send.js';
import { migrateUser, getKarmaTier, karmaOf } from '../../core/user.js';
import { esc } from '../../lib/utils.js';
import { t } from '../../config/locales.js';

const getAdminVisibleName = (u) => {
	if (!u) return 'Unknown';
	const p = u.profile || {};
	const hasRealNick = p.nickname && p.nickname !== 'Anon' && p.nickname !== 'identity_anon';
	return hasRealNick ? p.nickname : u.tempName || 'Anon';
};

/**
 * Address for outbound notifications. tg() routes user ids to Telegram or web,
 * so this falls back to the user id for web-only accounts.
 */
async function getTelegramId(env, uuid) {
	if (!uuid) return null;
	const row = await env.DB.prepare('SELECT telegram_id FROM identities WHERE id = ?').bind(uuid).first();
	return row?.telegram_id || uuid;
}

async function getRealTelegramId(env, uuid) {
	const row = await env.DB.prepare('SELECT telegram_id FROM identities WHERE id = ?').bind(uuid).first();
	return row ? row.telegram_id : null;
}

export async function handleUserAdmin(cmd, args, chatId, env, token) {
	const targetQuery = args[2];

	// 🎯 UNIVERSAL RESOLUTION: Handles TG ID, UUID, or Legacy Aliases (u_xxx) seamlessly
	const uuid = await resolveIdentity(env, targetQuery);

	switch (cmd) {
		case 'user': {
			if (!uuid) return sendMessage(chatId, 'Usage: /admin user [id/alias/uuid]', token);
			let u = await getUser(env, uuid); // Mapped relational getUser
			if (!u) return sendMessage(chatId, '❌ Not found.', token);
			u = migrateUser(u, uuid, env.ADMIN_ID.toString());

			const isBanned = await isUserBanned(env, uuid);
			const statusLabel = isBanned
				? '🔨 <b>BANNED (PERMANENT)</b>'
				: u.state === 'deactivated'
					? '❌ <b>DEACTIVATED (Blocked Bot)</b>'
					: '🟢 <b>Active</b>';

			const name = getAdminVisibleName(u);
			const k = karmaOf(u);
			const tier = getKarmaTier(u);
			const regDate = new Date(u.createdAt).toLocaleDateString('en-GB');
			const lastSeen = u.lastActionTs ? new Date(u.lastActionTs).toLocaleString('en-GB', { hour: '2-digit', minute: '2-digit' }) : 'Never';

			const lang = 'en';
			const interests = u.profile.interests?.map((i) => t(lang, `int_${i}`)).join(', ') || 'None';
			const mood = t(lang, `mood_${u.profile.mood || 'chill'}`);
			const languages = u.profile.languages?.length > 0 ? u.profile.languages.join(', ') : 'Default only';

			const targetTelegramId = await getRealTelegramId(env, uuid);

			let report =
				`🆔 <b>Identity & History</b>\n` +
				`├ UUID: <code>${uuid}</code>\n` +
				`├ TG ID: <code>${targetTelegramId || 'N/A (Web/Federated)'}</code>\n` +
				`├ Registered: <b>${regDate}</b>\n` +
				`├ Status: ${statusLabel}\n` +
				`└ Last Active: <b>${lastSeen}</b>\n\n` +
				`👤 <b>Profile Details</b>\n` +
				`├ Nick: <b>${esc(name)}</b> (${u.profile.gender.toUpperCase()}, ${u.profile.age})\n` +
				`├ Country: ${u.profile.country || 'Not set'}\n` +
				`├ Mood: ${mood}\n` +
				`├ App Lang: <b>${(u.profile.botLang || 'en').toUpperCase()}</b>\n` +
				`├ Spoken Langs: ${languages}\n` +
				`└ NSFW Mode: ${u.profile.nsfwEnabled ? '🔞 <b>YES</b>' : '🟢 No'}\n\n` +
				`📝 <b>Bio:</b>\n<i>${esc(u.profile.bio || 'No bio set.')}</i>\n\n` +
				`❤️ <b>Interests:</b>\n<i>${esc(interests)}</i>\n\n` +
				`💰 <b>Economy & Status</b>\n` +
				`├ Coins: <b>${u.wallet.coins} 🪙</b>\n` +
				`├ Streak: <b>${u.streak.count}d</b>\n` +
				`├ Premium: ${u.wallet.isPremium ? '🌟 <b>YES</b>' : 'No'}\n` +
				`├ Rating Count: <b>${u.stats?.ratingCount || 0} votes</b>\n` +
				`└ Karma: <b>${k ?? '—'}</b> (${tier.e} ${tier.name})\n\n` +
				`📊 <b>Statistics</b>\n` +
				`├ 1v1 Matches: ${u.stats.matches || 0}\n` +
				`├ Msgs Sent: ${u.stats.msgSent || 0}\n` +
				`├ Gifts Sent: ${u.stats.gifts || 0}\n` +
				`└ Reports Recv: 🚨 <b>${u.stats.reportedBy?.length || 0}</b>\n\n` +
				`🦋 <b>Social Graph</b>\n` +
				`├ Friends: <b>${u.friends?.length || 0}</b>\n` +
				`├ Blocked: <b>${u.blocked?.length || 0}</b>\n` +
				`└ Referred By: <code>${u.referredBy || 'Organic'}</code>\n\n` +
				`📍 <b>Current State:</b> <code>${u.state}</code>\n` +
				`🏠 <b>Current Room:</b> <code>${u.groupId || 'none'}</code>`;

			return sendMessageHTML(chatId, report, token);
		}

		case 'summon': {
			const targetQuery = args[2];
			const adminId = chatId.toString();
			if (!targetQuery) return sendMessageHTML(chatId, 'Usage: /admin summon [id/alias/uuid]', token);

			if (!uuid) return sendMessageHTML(chatId, '❌ User not found.', token);

			let u = await getUser(env, uuid);
			if (!u) return sendMessageHTML(chatId, `❌ <b>Failed:</b> The user no longer exists in the database.`, token);
			u = migrateUser(u, uuid, env.ADMIN_ID?.toString());

			const adminUuid = await resolveIdentity(env, adminId);
			let me = await getUser(env, adminUuid);
			me = migrateUser(me, adminUuid, env.ADMIN_ID?.toString());

			const usersToClean = [
				{ id: uuid, data: u },
				{ id: adminUuid, data: me },
			];
			const { leaveGroup } = await import('../../core/groups.js');
			const { dequeue } = await import('../../core/matching.js');

			for (const item of usersToClean) {
				if (item.data.partnerId) {
					const pId = item.data.partnerId;
					const pData = await getUser(env, pId);
					if (pData && pData.partnerId === item.id) {
						const partnerTelegramId = await getTelegramId(env, pId);
						if (partnerTelegramId) {
							await sendMessageHTML(
								partnerTelegramId,
								'⚠️ <b>Chat ended:</b> Your partner was summoned for an Admin session.',
								token,
							).catch(() => {});
						}
						pData.state = 'idle';
						pData.partnerId = null;
						await saveUser(env, pId, pData);
					}
				}
				if (item.data.groupId) await leaveGroup(env, item.id, item.data, token).catch(() => {});
				await dequeue(env, item.id);
			}

			u.state = 'in_1v1';
			u.partnerId = adminUuid;
			u.groupId = null;
			me.state = 'in_1v1';
			me.partnerId = uuid;
			me.groupId = null;

			await Promise.all([saveUser(env, uuid, u), saveUser(env, adminUuid, me)]);

			const { sendMatchedCard } = await import('../../ui/chat.js');

			const targetTelegramId = await getTelegramId(env, uuid);
			if (targetTelegramId) {
				await sendMessageHTML(
					targetTelegramId,
					'🛎 <b>Admin Summon:</b> You have been pulled into a private session with the Admin.',
					token,
				).catch(() => {});
				await sendMatchedCard(targetTelegramId, u, me, token, 'Direct Admin Support 👑');
			}

			await sendMessageHTML(chatId, `✅ <b>Summoned:</b> Chatting with user.`, token);
			return sendMatchedCard(chatId, me, u, token, 'User Investigation 🔍');
		}

		case 'users': {
			// Query all IDs sorted by creation timestamp (newest first)
			const allIdsRows = await env.DB.prepare('SELECT id FROM users ORDER BY created_at DESC').all();
			const allIds = (allIdsRows.results || []).map((r) => r.id);
			const total = allIds.length;

			const pageSize = 8;
			let page = parseInt(args[2], 10);
			if (isNaN(page) || page < 1) page = 1;
			const maxPage = Math.ceil(total / pageSize) || 1;
			if (page > maxPage) page = maxPage;

			const start = (page - 1) * pageSize;
			const pageIds = allIds.slice(start, start + pageSize);

			const users = await Promise.all(
				pageIds.map(async (id) => {
					const data = await getUser(env, id);
					return data ? { ...data, _tid: id } : null;
				}),
			);

			let txt = `👥 <b>Recent Registrations</b> (Total: ${total} | Pg ${page}/${maxPage})\n\n`;

			users.filter(Boolean).forEach((u) => {
				const p = u.profile || {};

				const hasRealNick = p.nickname && p.nickname !== 'Anon' && p.nickname !== 'identity_anon';
				const name = hasRealNick ? p.nickname : u.tempName || 'Anon';

				const joinedDate = new Date(u.createdAt).toLocaleDateString('en-GB', {
					day: '2-digit',
					month: 'short',
				});

				const vibe = p.nsfwEnabled ? '🔞' : '🟢';
				const gender = (p.gender || 'a').toUpperCase();
				const age = p.age || '?';

				const isRecentlyActive = u.lastActionTs && Date.now() - u.lastActionTs < 86400000;
				const activeDot = u.state === 'deactivated' ? '❌' : isRecentlyActive ? '⚡' : '💤';

				// 🎯 GHOST SHIELD: Replaced u.botId with u.id (UUID)
				txt += `• <code>${joinedDate}</code> ${activeDot} <b>${esc(name)}</b> (UUID: <code>${u.id}</code>)\n`;
				txt += `  └ [${vibe} ${gender} ${age}] <code>/admin user ${u.id}</code>\n\n`;
			});

			txt += `<i>Legend: ⚡ Active (24h) | 💤 Idle</i>`;

			const buttons = [];
			const navRow = [];
			if (page > 1) navRow.push({ text: '⬅️ Previous', callback_data: `admin_users_page_${page - 1}` });
			if (page < maxPage) navRow.push({ text: 'Next ➡️', callback_data: `admin_users_page_${page + 1}` });

			if (navRow.length > 0) buttons.push(navRow);
			buttons.push([{ text: '🔄 Refresh Page', callback_data: `admin_users_page_${page}` }]);

			const { sendMenuOrEdit } = await import('./send.js');
			return sendMenuOrEdit(chatId, txt, buttons, token, null, 'HTML');
		}

		case 'search':
		case 'find': {
			const query = args.slice(2).join(' ').trim();
			if (!query || query.length < 2) return sendMessageHTML(chatId, '❌ Please enter at least 2 characters.', token);

			const lowerQuery = query.toLowerCase();
			const results = [];

			if (uuid) {
				const directUser = await getUser(env, uuid);
				if (directUser) {
					results.push({ id: uuid, u: directUser });
				}
			}

			const searchRows = await env.DB.prepare(
				`SELECT id FROM users 
				 WHERE LOWER(nickname) LIKE ? 
				    OR LOWER(temp_name) LIKE ? 
				    OR LOWER(bot_id) LIKE ? 
				 LIMIT 10`,
			)
				.bind(`%${lowerQuery}%`, `%${lowerQuery}%`, `%${lowerQuery}%`)
				.all();

			for (const r of searchRows.results || []) {
				if (results.some((res) => res.id === r.id)) continue;
				const u = await getUser(env, r.id);
				if (u) {
					results.push({ id: r.id, u });
				}
			}

			if (results.length === 0) {
				return sendMessageHTML(chatId, `❌ No users found matching "<b>${esc(query)}</b>".`, token);
			}

			let txt = `🔍 <b>Search Results (${results.length}):</b>\n\n`;
			results.forEach(({ u }) => {
				const name = getAdminVisibleName(u);
				// 🎯 GHOST SHIELD: Replaced u.botId with u.id (UUID)
				txt += `• <b>${esc(name)}</b> (UUID: <code>${u.id}</code>)\n  └ <code>/admin user ${u.id}</code>\n\n`;
			});

			return sendMessageHTML(chatId, txt, token);
		}

		case 'active':
		case 'ghosts':
		case 'monitoring': {
			await sendMessageHTML(chatId, '🔎 <i>Compiling active database timelines and resolving ghost states...</i>', token);

			try {
				const { results } = await env.DB.prepare(
					`
					SELECT id, bot_id, nickname, temp_name, state, group_id, last_action_ts, ghost_until, ghost_enabled, is_premium, ghost_salt
					FROM users
					WHERE state != 'deactivated'
					  AND last_action_ts > 0
					ORDER BY last_action_ts DESC
					LIMIT 15
				`,
				).all();

				if (!results || results.length === 0) {
					return sendMessageHTML(chatId, '📭 No active users found in database.', token);
				}

				let txt = `👻 <b>LIVE GHOST & ACTIVE USER MONITORING</b>\n`;
				txt += `──────────────────────\n`;
				txt += `<i>Tracking the top 15 most recently active accounts.</i>\n`;
				txt += `──────────────────────\n\n`;

				const now = Date.now();

				for (const row of results) {
					const hasRealNick = row.nickname && row.nickname !== 'identity_anon' && row.nickname !== 'Anon';
					const name = hasRealNick ? row.nickname : row.temp_name || 'Anon';

					const diffMs = now - row.last_action_ts;
					let timeAgoStr = '';
					if (diffMs < 60000) {
						timeAgoStr = 'Just now ⚡';
					} else {
						const mins = Math.floor(diffMs / 60000);
						timeAgoStr = mins < 60 ? `${mins}m ago` : `${Math.floor(mins / 60)}h ago`;
					}

					const isPremium = row.is_premium === 1;
					const hasGhostPass = isPremium || (row.ghost_until && row.ghost_until > now);
					const isEnabled = row.ghost_enabled === 1;
					const isLurking = hasGhostPass && isEnabled && row.state === 'in_group' && row.group_id;

					let passStatus = '❌ No Pass';
					if (isPremium) {
						passStatus = '🌟 Active (Premium Unlimited)';
					} else if (row.ghost_until && row.ghost_until > now) {
						const expMs = row.ghost_until - now;
						const h = Math.floor(expMs / 3600000);
						const m = Math.floor((expMs % 3600000) / 60000);
						passStatus = `✅ Active (Expires: ${h}h ${m}m)`;
					}

					let lurkingStatus = '🔴 No';
					if (isLurking) {
						const { getObserverGhostIndex } = await import('../../lib/db/rooms.js');
						const gIdx = getObserverGhostIndex(row.group_id, row.id, chatId, row.ghost_salt || 0);
						lurkingStatus = `👤 <b>YES (Lurking as Ghost_${gIdx})</b>`;
					}

					txt += `• <b>${esc(name)}</b> (UUID: <code>${row.id}</code>)\n`;
					txt += `  ├ State: <code>${row.state}</code> | Room: <code>${row.group_id || 'None'}</code>\n`;
					txt += `  ├ Last Active: <b>${timeAgoStr}</b>\n`;
					txt += `  └ 👻 <b>Ghost Forensics:</b>\n`;
					txt += `    ├ Pass Owned: <i>${passStatus}</i>\n`;
					txt += `    ├ Toggle State: ${isEnabled ? '🟢 <b>ENABLED</b>' : '🔴 Disabled'}\n`;
					txt += `    └ Masked Now: ${lurkingStatus}\n\n`;
				}

				txt += `<i>Command: <code>/admin user [UUID]</code> to inspect, <code>/admin summon [UUID]</code> to pull.</i>`;
				return sendMessageHTML(chatId, txt, token);
			} catch (err) {
				console.error('[MONITORING-CRASH]', err);
				return sendMessageHTML(
					chatId,
					`❌ <b>Monitoring Error:</b> Failed to compile live diagnostics.\n<pre>${esc(err.message)}</pre>`,
					token,
				);
			}
		}

		case 'rewardpendingrefs': {
			const { results } = await env.DB.prepare(
				`SELECT id FROM users 
				 WHERE referred_by IS NOT NULL 
				   AND referred_by != 'rewarded' 
				   AND referred_by != '' 
				   AND setup_completed = 1`,
			).all();

			if (!results || results.length === 0) {
				return sendMessageHTML(chatId, '🎉 No pending referrals to process.', token);
			}

			await sendMessageHTML(
				chatId,
				`⚙️ <b>Processing ${results.length} pending referrals...</b>\n<i>Distributing back-rewards and updating standings...</i>`,
				token,
			);

			const { rewardInviter } = await import('../../core/user.js');
			let processed = 0;

			for (const r of results) {
				const rid = r.id;
				let newUser = await getUser(env, rid);
				if (newUser) {
					newUser = migrateUser(newUser, rid, env.ADMIN_ID?.toString());
					await rewardInviter(env, newUser, token);
					await saveUser(env, rid, newUser);
					processed++;
				}
			}

			return sendMessageHTML(chatId, `✅ <b>Success!</b> Automatically processed and rewarded <b>${processed}</b> back-referrals.`, token);
		}

		case 'linkref': {
			const queryA = args[2];
			const queryB = args[3];

			if (!queryA || !queryB) {
				return sendMessageHTML(chatId, 'Usage: <code>/admin linkref [userA_id/alias] [userB_id/alias]</code>', token);
			}

			const uuidA = await resolveIdentity(env, queryA);
			const uuidB = await resolveIdentity(env, queryB);

			if (!uuidA || !uuidB) {
				return sendMessageHTML(chatId, '❌ One or both users were not found in D1.', token);
			}

			if (uuidA === uuidB) {
				return sendMessageHTML(chatId, '❌ A user cannot refer themselves.', token);
			}

			let userA = await getUser(env, uuidA);
			let userB = await getUser(env, uuidB);

			if (!userA || !userB) {
				return sendMessageHTML(chatId, '❌ Failed to load user profiles from database.', token);
			}

			userA = migrateUser(userA, uuidA, env.ADMIN_ID?.toString());
			userB = migrateUser(userB, uuidB, env.ADMIN_ID?.toString());

			let actualInviter, actualRecruit;
			let inviterId, recruitId;

			if (userA.createdAt < userB.createdAt) {
				actualInviter = userA;
				inviterId = uuidA;
				actualRecruit = userB;
				recruitId = uuidB;
			} else {
				actualInviter = userB;
				inviterId = uuidB;
				actualRecruit = userA;
				recruitId = uuidA;
			}

			if (actualRecruit.referredBy === 'rewarded') {
				const recName = actualRecruit.profile?.nickname !== 'identity_anon' ? actualRecruit.profile?.nickname : actualRecruit.tempName;
				return sendMessageHTML(
					chatId,
					`❌ The recruit <b>${esc(recName)}</b> (<code>${actualRecruit.id}</code>) has already been processed and rewarded.`,
					token,
				);
			}

			actualRecruit.referredBy = inviterId;

			const { rewardInviter } = await import('../../core/user.js');
			await rewardInviter(env, actualRecruit, token);
			await saveUser(env, recruitId, actualRecruit);

			const invName = actualInviter.profile?.nickname !== 'identity_anon' ? actualInviter.profile?.nickname : actualInviter.tempName;
			const recName = actualRecruit.profile?.nickname !== 'identity_anon' ? actualRecruit.profile?.nickname : actualRecruit.tempName;

			return sendMessageHTML(
				chatId,
				`✅ <b>Manual Referral Linked!</b>\n\n` +
					`• <b>Older (Inviter):</b> <b>${esc(invName)}</b> (<code>${actualInviter.id}</code>)\n` +
					`• <b>Newer (Recruit):</b> <b>${esc(recName)}</b> (<code>${actualRecruit.id}</code>)\n\n` +
					`<i>The system detected the correct roles by comparing account registration ages.</i>`,
				token,
			);
		}

		case 'grant': {
			const targetQuery = args[2];
			const amount = parseInt(args[3], 10);

			if (!targetQuery || isNaN(amount)) {
				return sendMessageHTML(chatId, 'Usage: <code>/admin grant [id/alias] [amount]</code>', token);
			}

			if (!uuid) return sendMessageHTML(chatId, '❌ User not found.', token);

			let u = await getUser(env, uuid);
			if (!u) return sendMessageHTML(chatId, '❌ Record missing.', token);

			u.wallet.coins = (u.wallet.coins || 0) + amount;
			await saveUser(env, uuid, u);

			const { trackEconomy } = await import('../../lib/db.js');

			if (amount > 0) {
				await trackEconomy(env, amount, 'econ_gen_grant');
				await trackEconomy(env, amount, 'faucet');

				const { logTransaction } = await import('../../lib/db.js');
				await logTransaction(env, uuid, amount, 'admin_grant');

				const targetTelegramId = await getTelegramId(env, uuid);
				if (targetTelegramId) {
					await sendMessageHTML(
						targetTelegramId,
						`🎁 <b>Admin Gift!</b>\nYou have been granted <b>${amount} 🪙 PureCoins</b> by the team. Enjoy!`,
						token,
					).catch(() => {});
				}
			} else if (amount < 0) {
				const burnAmount = Math.abs(amount);
				await trackEconomy(env, burnAmount, 'econ_spend_adminburn');
				await trackEconomy(env, burnAmount, 'sink');
			}

			return sendMessageHTML(
				chatId,
				`✅ <b>Transaction Successful:</b>\n Adjusted <b>${amount} 🪙</b> for <b>${esc(getAdminVisibleName(u))}</b>(<code>${targetQuery}</code>).`,
				token,
			);
		}

		case 'ban': {
			if (!uuid) return sendMessage(chatId, 'Usage: /admin ban [id/alias]', token);

			const { executeBan } = await import('../../core/user.js');
			await executeBan(env, uuid, 'ADMIN_BAN', chatId, token);

			const targetTelegramId = await getTelegramId(env, uuid);
			if (targetTelegramId) {
				await sendMessageHTML(targetTelegramId, '⛔️ <b>You have been permanently banned.</b>', token).catch(() => {});
			}
			return sendMessage(chatId, `🔨 Banned ${uuid}`, token);
		}

		case 'unban': {
			if (!uuid) return sendMessage(chatId, 'Usage: /admin unban [id/alias]', token);

			await unbanUser(env, uuid);
			return sendMessage(chatId, `✅ Unbanned ${uuid}`, token);
		}

		case 'forgive': {
			const targetQuery = args[2];
			if (!targetQuery) return sendMessageHTML(chatId, 'Usage: <code>/admin clearreports [id/alias]</code>', token);

			if (!uuid) return sendMessageHTML(chatId, '❌ User not found.', token);

			let u = await getUser(env, uuid);
			if (!u) return sendMessageHTML(chatId, '❌ Record missing.', token);

			u.stats.reportedBy = [];
			u.stats.reports = 0;
			await saveUser(env, uuid, u);

			await env.DB.prepare('DELETE FROM user_reports WHERE target_id = ?').bind(uuid).run();

			return sendMessageHTML(
				chatId,
				`✅ <b>Record Cleared:</b>\nAll reports have been purged from <b>${esc(getAdminVisibleName(u))}</b> (<code>${targetQuery}</code>).`,
				token,
			);
		}

		case 'bans': {
			const { getBannedUsers } = await import('../../lib/db.js');
			const bannedResults = await getBannedUsers(env, 20);

			if (bannedResults.length === 0) {
				return sendMessageHTML(chatId, '🔨 <b>No users are currently banned.</b>', token);
			}

			await sendMessageHTML(chatId, `⏳ <i>Fetching ban forensic records for ${bannedResults.length} users...</i>`, token);

			let txt = `🔨 <b>Banned Users Directory</b> (Total: ${bannedResults.length})\n\n`;

			for (const r of bannedResults) {
				const id = r.user_id;
				const uData = await getUser(env, id);

				const reason = r.reason || 'UNKNOWN';
				const bannedBy = r.banned_by ? `by <code>${r.banned_by}</code>` : '';
				const banDate = r.banned_at ? new Date(r.banned_at).toLocaleDateString('en-GB') : 'Unknown Date';

				let name = 'Anon';
				let alias = 'no_alias';
				if (uData) {
					const hasRealNick = uData.profile?.nickname && uData.profile.nickname !== 'identity_anon' && uData.profile.nickname !== 'Anon';
					name = hasRealNick ? uData.profile.nickname : uData.tempName || 'Anon';
					alias = uData.botId || 'no_alias';
				}

				txt += `• <b>${esc(name)}</b> (Alias: <code>${alias}</code> | ID: <code>${id}</code>)\n`;
				txt += `  ├ 📅 ${banDate} | Reason: <b>${reason}</b> ${bannedBy}\n`;
				txt += `  └ <i>Action: <code>/admin unban ${id}</code></i>\n\n`;
			}

			return sendMessageHTML(chatId, txt, token);
		}

		case 'badges': {
			const targetQuery = args[2];

			if (targetQuery) {
				if (!uuid) return sendMessage(chatId, '❌ User not found.', token);

				let u = await getUser(env, uuid);
				if (!u) return sendMessage(chatId, '❌ Database record missing.', token);
				u = migrateUser(u, uuid, env.ADMIN_ID?.toString());

				const owned = u.titles || [];
				const active = u.activeTitle || 'None';

				let txt = `👤 <b>Unlocked Badges for: <code>${u.id}</code></b>\n`;
				txt += `Active/Equipped: <b>${active}</b>\n\n`;

				if (owned.length === 0) {
					txt += `<i>(No badges unlocked yet)</i>`;
				} else {
					owned.forEach((tKey) => {
						const locName = t('en', tKey);
						const emoji = t('en', tKey.startsWith('title_') ? `icon_${tKey}` : tKey);
						const isActive = tKey === active ? ' 🌟 (Active)' : '';

						txt += `• <code>${tKey}</code> — ${emoji} ${locName}${isActive}\n`;
					});
				}

				return sendMessageHTML(chatId, txt, token);
			} else {
				const { SHOP_CATEGORIES, ACHIEVEMENTS } = await import('../../config/shop.js');
				let txt = `🏷️ <b>SYSTEM BADGES & TITLES</b>\n\n`;

				txt += `🛒 <b>Shop Titles (Buyable):</b>\n`;
				SHOP_CATEGORIES.TITLES.forEach((tObj) => {
					const locName = t('en', tObj.name);
					const emoji = t('en', `icon_${tObj.name}`);
					txt += `├ <code>${tObj.name}</code> — ${emoji} ${locName} (Cost: ${tObj.price} 🪙)\n`;
				});

				txt += `\n🏆 <b>Achievement Titles (Unlockable):</b>\n`;
				Object.entries(ACHIEVEMENTS).forEach(([key, ach]) => {
					if (ach.unlocksTitle) {
						const locName = t('en', ach.unlocksTitle);
						const emoji = t('en', `icon_${ach.unlocksTitle}`);
						txt += `├ <code>${ach.unlocksTitle}</code> — ${emoji} ${locName} (Via: ${t('en', ach.name)})\n`;
					}
				});

				txt += `\n🛡️ <b>Staff Titles:</b>\n`;
				txt += `├ <code>title_admin</code> — 👑 Admin\n`;
				txt += `└ <code>title_mod</code> — 🛡️ Moderator\n\n`;

				txt += `✍️ <i>Usage:</i>\n`;
				txt += `• Grant: <code>/admin givebadge [id/alias] [key]</code>\n`;
				txt += `• Revoke: <code>/admin rembadge [id/alias] [key]</code>\n`;
				txt += `• Audit: <code>/admin badges [id/alias]</code>`;

				return sendMessageHTML(chatId, txt, token);
			}
		}

		case 'release':
		case 'unjail': {
			if (!uuid) return sendMessageHTML(chatId, 'Usage: <code>/admin unjail [id/alias/uuid]</code>', token);
			const { release } = await import('../../core/jail.js');
			const r = await release(env, uuid);
			if (!r.wasJailed) return sendMessageHTML(chatId, '❌ That user is not currently jailed.', token);
			return sendMessageHTML(chatId, `✅ Released <code>${uuid}</code> from jail.`, token);
		}

		case 'jailed': {
			const { getJailedSentences } = await import('../../lib/db.js');
			const sentences = await getJailedSentences(env);

			if (sentences.length === 0) {
				return sendMessageHTML(chatId, '🔒 <b>No users are currently jailed.</b>', token);
			}

			let txt = `🔒 <b>Active Jail Sentences Directory</b> (Total: ${sentences.length})\n\n`;
			const now = Date.now();

			for (const r of sentences) {
				const id = r.user_id;
				const expiresAt = r.expires_at;
				const left = expiresAt - now;

				if (expiresAt > 0 && left <= 0) {
					await env.DB.prepare('DELETE FROM jail_sentences WHERE user_id = ?').bind(id).run();
					continue;
				}

				const uData = await getUser(env, id);
				let name = 'Anon';
				let alias = 'no_alias';
				if (uData) {
					const hasRealNick = uData.profile?.nickname && uData.profile.nickname !== 'identity_anon' && uData.profile.nickname !== 'Anon';
					name = hasRealNick ? uData.profile.nickname : uData.tempName || 'Anon';
					alias = uData.botId || 'no_alias';
				}

				const formatRemaining = (ms) => {
					const mins = Math.floor(ms / 60000);
					const secs = Math.floor((ms % 60000) / 1000);
					return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
				};

				const jailLabel = r.jail_id === 'nsfw_jail' ? 'Horny Jail 🔞' : 'SFW Jail 🔒';
				const timeRemainingLabel = expiresAt === 0 ? '♾️ <b>Indefinite (Until Released)</b>' : `<b>${formatRemaining(left)}</b>`;

				txt += `• <b>${esc(name)}</b> (Alias: <code>${alias}</code> | ID: <code>${id}</code>)\n`;
				txt += `  ├ Jail: <b>${jailLabel}</b>\n`;
				txt += `  ├ Time remaining: ${timeRemainingLabel}\n`;
				txt += `  ├ Original Room: <code>${r.original_group_id || 'unknown'}</code>\n`;
				txt += `  └ <i>Action: <code>/admin unjail ${id}</code></i>\n\n`;
			}

			return sendMessageHTML(chatId, txt, token);
		}

		case 'blockcheck': {
			const queryA = args[2];
			const queryB = args[3];

			if (!queryA || !queryB) {
				return sendMessageHTML(chatId, 'Usage: <code>/admin blockcheck [userA_alias/id] [userB_alias/id]</code>', token);
			}

			const uuidA = await resolveIdentity(env, queryA);
			const uuidB = await resolveIdentity(env, queryB);

			if (!uuidA || !uuidB) {
				return sendMessageHTML(chatId, '❌ One or both users were not found.', token);
			}

			const uA = await getUser(env, uuidA);
			const uB = await getUser(env, uuidB);

			if (!uA || !uB) {
				return sendMessageHTML(chatId, '❌ Failed to load user data from database.', token);
			}

			const getCleanName = (u) => {
				const hasRealNick = u.profile?.nickname && u.profile.nickname !== 'Anon' && u.profile.nickname !== 'identity_anon';
				return hasRealNick ? u.profile.nickname : u.tempName || 'Anon';
			};

			const nameA = getCleanName(uA);
			const nameB = getCleanName(uB);

			const aBlockedBRow = await env.DB.prepare('SELECT 1 FROM blocks WHERE user_id = ? AND blocked_id = ?').bind(uuidA, uuidB).first();
			const aBlockedB = !!aBlockedBRow;

			const bBlockedARow = await env.DB.prepare('SELECT 1 FROM blocks WHERE user_id = ? AND blocked_id = ?').bind(uuidB, uuidA).first();
			const bBlockedA = !!bBlockedARow;

			const mutualGroup = uA.groupId && uA.groupId === uB.groupId ? uA.groupId : null;

			let report = `⚖️ <b>BLOCK CONFLICT DIAGNOSTIC</b>\n\n`;
			report += `👤 <b>User A:</b> <b>${esc(nameA)}</b> (UUID: <code>${uuidA}</code>)\n`;
			report += `👤 <b>User B:</b> <b>${esc(nameB)}</b> (UUID: <code>${uuidB}</code>)\n\n`;

			report += `🚩 <b>Block Status:</b>\n`;
			report += `├ User A blocked User B: ${aBlockedB ? '❌ <b>YES (Blocked)</b>' : '🟢 No'}\n`;
			report += `└ User B blocked User A: ${bBlockedA ? '❌ <b>YES (Blocked)</b>' : '🟢 No'}\n\n`;

			report += `🌐 <b>Group Delivery Status:</b>\n`;
			if (mutualGroup) {
				report += `├ Shared Room: <code>${mutualGroup}</code>\n`;
				if (aBlockedB || bBlockedA) {
					report += `└ Status: 🔇 <b>Muted</b>. Messages between A and B will <b>not</b> be delivered in this group due to mutual block conflicts.`;
				} else {
					report += `└ Status: 🔊 <b>Active</b>. Messages between A and B are being delivered.`;
				}
			} else {
				report += `└ Status: 🚶 Not in the same group room.`;
			}

			return sendMessageHTML(chatId, report, token);
		}

		case 'blocks': {
			const targetQuery = args[2];
			if (!targetQuery) return sendMessageHTML(chatId, 'Usage: <code>/admin blocks [id/alias/uuid]</code>', token);

			if (!uuid) return sendMessageHTML(chatId, '❌ User not found.', token);

			const u = await getUser(env, uuid);
			if (!u) return sendMessageHTML(chatId, '❌ Database record missing.', token);

			const getCleanName = (usr) => {
				const hasRealNick = usr.profile?.nickname && usr.profile.nickname !== 'Anon' && usr.profile.nickname !== 'identity_anon';
				return hasRealNick ? usr.profile.nickname : usr.tempName || 'Anon';
			};

			const targetName = getCleanName(u);

			const blockedByMeRows = await env.DB.prepare('SELECT blocked_id FROM blocks WHERE user_id = ?').bind(uuid).all();
			const blockedByMe = blockedByMeRows.results || [];

			const blockedMeRows = await env.DB.prepare('SELECT user_id FROM blocks WHERE blocked_id = ?').bind(uuid).all();
			const blockedMe = blockedMeRows.results || [];

			let txt = `🚫 <b>BLOCKS AUDIT: <code>${u.id}</code></b>\n`;
			txt += `User: <b>${esc(targetName)}</b> (ID: <code>${uuid}</code>)\n\n`;

			txt += `🚷 <b>Users Blocked by this account (${blockedByMe.length}):</b>\n`;
			if (blockedByMe.length === 0) {
				txt += `└ <i>No users blocked.</i>\n\n`;
			} else {
				for (const r of blockedByMe) {
					const bId = r.blocked_id;
					const bUser = await getUser(env, bId);
					const bName = bUser ? getCleanName(bUser) : 'Deleted User';
					txt += `├ <b>${esc(bName)}</b> (UUID: <code>${bId}</code>)\n`;
				}
				txt += `└ <i>End of blocked list.</i>\n\n`;
			}

			txt += `🛡️ <b>Users who blocked this account (${blockedMe.length}):</b>\n`;
			if (blockedMe.length === 0) {
				txt += `└ <i>No users have blocked them.</i>\n`;
			} else {
				for (const r of blockedMe) {
					const bId = r.user_id;
					const bUser = await getUser(env, bId);
					const bName = bUser ? getCleanName(bUser) : 'Deleted User';
					txt += `├ <b>${esc(bName)}</b> (UUID: <code>${bId}</code>)\n`;
				}
				txt += `└ <i>End of blocker list.</i>\n`;
			}

			return sendMessageHTML(chatId, txt, token);
		}

		case 'ledger': {
			const targetQuery = args[2];
			if (!targetQuery) return sendMessageHTML(chatId, 'Usage: <code>/admin ledger [id/alias/uuid]</code>', token);

			if (!uuid) return sendMessageHTML(chatId, '❌ User not found.', token);

			const u = await getUser(env, uuid);
			if (!u) return sendMessageHTML(chatId, '❌ Database record missing.', token);

			const { results } = await env.DB.prepare(
				`SELECT amount, type, target_id, created_at FROM user_transactions 
				 WHERE user_id = ? 
				 ORDER BY created_at DESC 
				 LIMIT 15`,
			)
				.bind(uuid)
				.all();

			const getCleanName = (usr) => {
				const hasRealNick = usr.profile?.nickname && usr.profile.nickname !== 'Anon' && usr.profile.nickname !== 'identity_anon';
				return hasRealNick ? usr.profile.nickname : usr.tempName || 'Anon';
			};

			let txt = `📊 <b>TRANSACTION LEDGER: <code>${u.id}</code></b>\n`;
			txt += `User: <b>${esc(getCleanName(u))}</b> | Balance: <b>${u.wallet?.coins || 0} 🪙</b>\n\n`;

			if (!results || results.length === 0) {
				txt += `<i>No transaction history recorded yet.</i>`;
			} else {
				for (const tx of results) {
					const dateStr = new Date(tx.created_at).toLocaleString('en-GB', {
						hour: '2-digit',
						minute: '2-digit',
						day: '2-digit',
						month: 'short',
					});
					const sign = tx.amount >= 0 ? '➕' : '➖';
					const amtColor = tx.amount >= 0 ? `+${tx.amount}` : `${tx.amount}`;

					let targetLabel = '';
					if (tx.target_id) {
						let targetUser = await getUser(env, tx.target_id);
						if (targetUser) {
							const tName = getCleanName(targetUser);
							const labelPrefix = tx.amount >= 0 ? 'from' : 'to';
							targetLabel = ` (${labelPrefix} <b>${esc(tName)}</b> UUID: <code>${targetUser.id}</code>)`;
						} else {
							targetLabel = ` (ID: <code>${tx.target_id}</code>)`;
						}
					}

					txt += `• <code>${dateStr}</code> ${sign} <b>${amtColor} 🪙</b> — <code>${tx.type}</code>${targetLabel}\n`;
				}
			}

			return sendMessageHTML(chatId, txt, token);
		}

		case 'mods': {
			const { getModUserIds } = await import('../../lib/db.js');
			const mods = await getModUserIds(env);

			let modTxt = '🛡️ <b>Moderator Team:</b>\n\n';
			for (const mid of mods) {
				const mu = await getUser(env, mid);
				const mName = mu ? getAdminVisibleName(mu) : 'Unknown';
				modTxt += `• <b>${esc(mName)}</b> (UUID: <code>${mid}</code>)\n`;
			}
			return sendMessageHTML(chatId, modTxt, token);
		}

		case 'makemod':
		case 'promote': {
			if (!uuid) return sendMessage(chatId, 'Usage: /admin makemod [id/alias/uuid]', token);
			let u = await getUser(env, uuid);
			if (u) {
				u.isMod = true;
				if (!u.titles) u.titles = [];
				if (!u.titles.includes('🛡️ Moderator')) u.titles.push('🛡️ Moderator');
				await saveUser(env, uuid, u);
				return sendMessage(chatId, `✅ Promoted ${uuid} to Moderator.`, token);
			}
			return sendMessage(chatId, '❌ User not found.', token);
		}

		case 'removemod': {
			if (!uuid) return sendMessage(chatId, 'Usage: /admin removemod [id/alias/uuid]', token);
			let u = await getUser(env, uuid);
			if (u) {
				u.isMod = false;
				await saveUser(env, uuid, u);
				return sendMessage(chatId, `✅ Removed moderator privileges from ${uuid}.`, token);
			}
			return sendMessage(chatId, '❌ User not found.', token);
		}

		case 'givebadge': {
			const badge = args.slice(3).join(' ');
			if (!uuid || !badge) return sendMessage(chatId, 'Usage: /admin givebadge [id/uuid] [Emoji Name]', token);
			let target = await getUser(env, uuid);
			if (target) {
				if (!target.titles) target.titles = [];
				if (!target.titles.includes(badge)) target.titles.push(badge);
				target.activeTitle = badge;
				await saveUser(env, uuid, target);
				return sendMessage(chatId, `✅ Granted ${badge} to ${uuid}`, token);
			}
			return sendMessage(chatId, '❌ User not found.', token);
		}

		case 'rembadge': {
			const badge = args.slice(3).join(' ');
			if (!uuid || !badge) return sendMessage(chatId, 'Usage: /admin rembadge [id/uuid] [Emoji Name]', token);
			let target = await getUser(env, uuid);
			if (target) {
				if (target.titles) target.titles = target.titles.filter((b) => b !== badge);
				if (target.activeTitle === badge) target.activeTitle = null;
				await saveUser(env, uuid, target);
				return sendMessage(chatId, `✅ Removed ${badge} from ${uuid}`, token);
			}
			return sendMessage(chatId, '❌ User not found.', token);
		}

		case 'resetname': {
			if (!uuid) return sendMessage(chatId, 'Usage: /admin resetname [id/alias/uuid]', token);
			let u = await getUser(env, uuid);
			if (u) {
				u = migrateUser(u, uuid, env.ADMIN_ID?.toString());

				u.profile.nickname = 'identity_anon';

				const { ensureTempName } = await import('../../core/user.js');
				u.tempName = null;
				ensureTempName(u);

				await saveUser(env, uuid, u);

				const uLang = u.profile?.botLang || 'en';
				const alertMsg = t(uLang, 'msg_admin_reset_name_alert', {
					default:
						'⚠️ <b>Nickname Reset:</b> Your nickname was reset by an admin because it did not meet our community guidelines.\n\nIf you want to set a custom nickname, please go to your <b>/profile</b> and click <b>Set Nickname</b> to enter a valid name!',
				});

				const targetTelegramId = await getTelegramId(env, uuid);
				if (targetTelegramId) {
					await sendMessageHTML(targetTelegramId, alertMsg, token).catch(() => {});
				}

				return sendMessageHTML(
					chatId,
					`✅ <b>Name Reset:</b> Successfully reset user <code>${uuid}</code> back to anonymous (<b>${u.tempName}</b>) and notified them privately.`,
					token,
				);
			}
			return sendMessage(chatId, '❌ User not found.', token);
		}

		case 'locate': {
			if (!uuid) return sendMessage(chatId, 'Usage: /admin locate [id/alias/uuid]', token);
			const locUser = await getUser(env, uuid);
			return sendMessageHTML(
				chatId,
				`🔎 <b>Location:</b> <code>${uuid}</code>\nState: ${locUser?.state}\nRoom: ${locUser?.groupId || 'NONE'}\nPartner: ${locUser?.partnerId || 'NONE'}`,
				token,
			);
		}

		case 'jail': {
			if (!uuid) return sendMessageHTML(chatId, 'Usage: <code>/admin jail [id/alias/uuid]</code>', token);
			const { isUserJailed } = await import('../../lib/db.js');
			if (await isUserJailed(env, uuid)) return sendMessageHTML(chatId, '❌ That user is already jailed.', token);
			const { imprison } = await import('../../core/jail.js');
			const r = await imprison(env, uuid, { durationMs: 0, reason: 'Sent by an admin' });
			if (!r.ok) return sendMessageHTML(chatId, r.error === 'staff' ? '❌ You cannot jail a staff member!' : '❌ User not found.', token);
			return sendMessageHTML(chatId, `✅ Jailed <code>${uuid}</code> until released.`, token);
		}

		case 'reputation': {
			await sendMessageHTML(chatId, '⚖️ <i>Analyzing global trust and reputation data...</i>', token);

			const allIdsRows = await env.DB.prepare('SELECT id FROM users').all();
			const allIds = (allIdsRows.results || []).map((r) => r.id);
			const { calculateTrustScore, getKarmaTier } = await import('../../core/user.js');

			let ratedUsers = [];
			let totalRepPoints = 0;

			const tiers = { Elite: 0, Trusted: 0, Neutral: 0, Warning: 0, Unrated: 0 };

			for (const id of allIds.slice(-1000)) {
				const u = await getUser(env, id);
				if (!u) continue;

				const scoreStr = calculateTrustScore(u);
				const score = parseFloat(scoreStr);
				const tier = getKarmaTier(u, 'en');

				if (tier.name.includes('Elite')) tiers.Elite++;
				else if (tier.name.includes('Trusted')) tiers.Trusted++;
				else if (tier.name.includes('Neutral') && u.stats?.ratingCount > 0) tiers.Neutral++;
				else if (tier.name.includes('Warning')) tiers.Warning++;
				else tiers.Unrated++;

				totalRepPoints += u.stats?.repPoints || 0;

				if (u.stats?.ratingCount > 0) {
					ratedUsers.push({
						id,
						name: u.profile?.nickname || u.tempName,
						alias: u.id, // 🎯 GHOST SHIELD: Replaced u.botId with u.id
						score: score,
						weight: u.stats.ratingCount,
						reports: u.stats?.reports || 0,
					});
				}
			}

			if (ratedUsers.length === 0) {
				return sendMessageHTML(chatId, '📭 <b>No ratings cast in the system yet.</b>', token);
			}

			const avgScore = (ratedUsers.reduce((sum, u) => sum + u.score, 0) / ratedUsers.length).toFixed(2);
			const pct = (val) => ((val / allIds.length) * 100).toFixed(1);

			ratedUsers.sort((a, b) => b.score - a.score || b.weight - a.weight);

			const reliableUsers = ratedUsers.filter((u) => u.weight >= 2);

			const top10 = reliableUsers.slice(0, 10);
			const bottom10 = reliableUsers.slice().reverse().slice(0, 10);

			let txt = `⚖️ <b>GLOBAL REPUTATION AUDIT</b>\n\n`;

			txt += `📊 <b>System Overview:</b>\n`;
			txt += `├ Total Rated Users: <b>${ratedUsers.length}</b>\n`;
			txt += `├ Global Average Score: <b>${avgScore} ⭐</b>\n`;
			txt += `└ Total Gift RepPoints: <b>${totalRepPoints} pts</b>\n\n`;

			txt += `🎭 <b>Social Stratification:</b>\n`;
			txt += `├ 🌟 Elite (4.5+): <b>${pct(tiers.Elite)}%</b>\n`;
			txt += `├ 🟢 Trusted (3.5+): <b>${pct(tiers.Trusted)}%</b>\n`;
			txt += `├ ⚪ Neutral (Rated): <b>${pct(tiers.Neutral)}%</b>\n`;
			txt += `├ ⚠️ Warning (&lt;2.5): <b>${pct(tiers.Warning)}%</b>\n`;
			txt += `└ 🌱 Unrated: <b>${pct(tiers.Unrated)}%</b>\n\n`;

			txt += `🏆 <b>Hall of Fame (Top 10):</b>\n`;
			if (top10.length === 0) txt += `<i>No users with enough ratings yet.</i>\n`;
			top10.forEach((u, i) => {
				txt += `${i + 1}. <b>${esc(u.name)}</b>: <b>${u.score.toFixed(2)}</b> <i>(W: ${u.weight})</i>\n`;
			});

			txt += `\n🚨 <b>Red-List (Bottom 10):</b>\n`;
			if (bottom10.length === 0) {
				txt += `<i>No poorly rated users found.</i>\n`;
			} else {
				bottom10.forEach((u, i) => {
					const warn = u.reports > 0 ? `🚩${u.reports}` : '';
					// 🎯 GHOST SHIELD: Replaced u.alias with u.id
					txt += `${i + 1}. <b>${esc(u.name)}</b>: <b>${u.score.toFixed(2)}</b> ${warn} \n   └ <code>/admin forensic ${u.id}</code>\n`;
				});
			}

			return sendMessageHTML(chatId, txt, token);
		}

		case 'forensic': {
			const targetQuery = args[2];
			if (!uuid) return sendMessage(chatId, '❌ User not found.', token);

			const u = await getUser(env, uuid);
			const { calculateTrustScore } = await import('../../core/user.js');

			let txt = `🔍 <b>Reputation Forensic:</b> <code>${u.id}</code>\n`;
			txt += `Current Score: <b>${calculateTrustScore(u)}</b>\n`;
			txt += `Total Weight: <b>${u.stats?.ratingCount || 0}</b>\n`;
			txt += `Gifts RepPoints: <b>${u.stats?.repPoints || 0}</b>\n\n`;

			txt += `<i>Note: To reset a score, use /admin resetrep [id]</i>`;
			return sendMessageHTML(chatId, txt, token);
		}

		case 'checkblocked': {
			const { results } = await env.DB.prepare("SELECT id FROM users WHERE state = 'deactivated'").all();
			const total = results ? results.length : 0;

			if (total === 0) {
				return sendMessageHTML(chatId, '📭 <b>No deactivated users</b> currently recorded in the database.', token);
			}

			await sendMessageHTML(
				chatId,
				`⚡ <b>Audit Initiated:</b> Scanning <b>${total}</b> deactivated accounts in the background...\n` +
					`<i>Executing silent chat actions to safely verify Block statuses. You will be notified upon completion.</i>`,
				token,
			);

			const uids = results.map((r) => r.id);

			globalThis.ctx.waitUntil(
				(async () => {
					let reactivated = [];
					let stillBlocked = 0;
					let processed = 0;

					const { chunkArray, sleep } = await import('../../lib/utils.js');
					const { tg } = await import('../../lib/telegram.js');
					const { getUser, saveUser } = await import('../../lib/db.js');

					const batches = chunkArray(uids, 20);

					for (const batch of batches) {
						const promises = batch.map(async (uid) => {
							const res = await tg('sendChatAction', { chat_id: uid, action: 'typing' }, token);
							processed++;

							if (res && res.ok) {
								let u = await getUser(env, uid);
								if (u) {
									u.state = 'idle';
									await saveUser(env, uid, u);

									const name = u.profile?.nickname !== 'identity_anon' ? u.profile?.nickname : u.tempName || 'Anon';
									reactivated.push(`• <b>${esc(name)}</b> (UUID: <code>${u.id}</code>)`);
								}
							} else {
								stillBlocked++;
							}
						});

						await Promise.allSettled(promises);
						await sleep(1000);
					}

					let summary = `🏁 <b>Block Audit Completed!</b>\n\n`;
					summary += `├ Total Scanned: <b>${processed}</b>\n`;
					summary += `├ Still Blocked: <b>${stillBlocked}</b>\n`;
					summary += `└ Re-activated: 🎉 <b>${reactivated.length}</b>\n\n`;

					if (reactivated.length > 0) {
						summary += `<b>Re-activated Users:</b>\n` + reactivated.join('\n');
					} else {
						summary += `<i>No users had unblocked the bot since their last deactivation event.</i>`;
					}

					await sendMessageHTML(chatId, summary, token).catch(() => {});
				})(),
			);
			return;
		}

		default:
			return sendMessageHTML(chatId, `❌ Action not found or not yet implemented.`, token);
	}
}
