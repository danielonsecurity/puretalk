// src/handlers/admin/stats.js
import { sendMessageHTML } from './send.js';
import { lobbySnapshot, prefMatches, ageInRange } from '../../core/matching.js';
import { chunkArray, esc } from '../../lib/utils.js';
import { t } from '../../config/locales.js';
import { getRoomRoster, getUser, getRoom } from '../../lib/db.js';

// Helper: Safely fetches active users in parallel batches
async function getSampledUsers(env, limit = 300) {
	const allIdsRows = await env.DB.prepare('SELECT id FROM users ORDER BY created_at DESC LIMIT ?').bind(limit).all();
	const sampleIds = (allIdsRows.results || []).map((r) => r.id);
	const totalUsers = sampleIds.length;

	const sampleUsers = [];
	const chunks = chunkArray(sampleIds, 50);
	for (const chunk of chunks) {
		const results = await Promise.all(
			chunk.map(async (id) => {
				const u = await getUser(env, id);
				if (u) {
					u._tid = id;
					return u;
				}
				return null;
			}),
		);
		sampleUsers.push(...results.filter(Boolean));
	}
	return { sampleUsers, totalUsers };
}

export async function handleStatsAdmin(cmd, args, chatId, env, token) {
	switch (cmd) {
		case 'stats': {
			// 🛡️ SECURITY SAFEGUARD: Retrieve all database counts in a single parallel batch
			const results = await env.DB.batch([
				// 1. Total Registered Accounts (Lifetime rows)
				env.DB.prepare('SELECT COUNT(*) as count FROM users'),

				// 2. Soft-Deleted / Deactivated Users (Blocked bot)
				env.DB.prepare("SELECT COUNT(*) as count FROM users WHERE state = 'deactivated'"),

				// 3. Banned Users
				env.DB.prepare('SELECT COUNT(*) as count FROM banned_users'),

				// 4. Incomplete Onboardings (Not set up, not banned, not deactivated)
				env.DB.prepare(`
					SELECT COUNT(*) as count FROM users 
					WHERE setup_completed = 0 
					  AND state != 'deactivated' 
					  AND id NOT IN (SELECT user_id FROM banned_users)
				`),

				// 5. Full Clean Onboarded Users (Completed onboarding, not banned, not deactivated)
				env.DB.prepare(`
					SELECT COUNT(*) as count FROM users 
					WHERE setup_completed = 1 
					  AND state != 'deactivated' 
					  AND id NOT IN (SELECT user_id FROM banned_users)
				`),

				// 6. Weekly Active Users (Interacted in the last 7 days, not banned, not deactivated)
				env.DB.prepare(
					`
					SELECT COUNT(*) as count FROM users 
					WHERE last_action_ts > ? 
					  AND state != 'deactivated' 
					  AND id NOT IN (SELECT user_id FROM banned_users)
				`,
				).bind(Date.now() - 7 * 24 * 60 * 60 * 1000),

				// 7. Active Group Rooms (Excluding lobbies and parties)
				env.DB.prepare('SELECT COUNT(*) as count FROM rooms WHERE is_lobby = 0 AND is_party = 0'),

				// 8. Users currently in a active 1v1 chat
				env.DB.prepare("SELECT COUNT(*) as count FROM users WHERE state = 'in_1v1'"),
			]);

			const totalRegistered = results[0].results[0].count;
			const totalDeactivated = results[1].results[0].count;
			const totalBanned = results[2].results[0].count;
			const totalIncomplete = results[3].results[0].count;
			const totalFullClean = results[4].results[0].count;
			const totalWeeklyActive = results[5].results[0].count;
			const totalGroups = results[6].results[0].count;
			const total1v1 = Math.floor(results[7].results[0].count / 2);

			const lobbies = await lobbySnapshot(env);

			// 🎯 MILESTONE PROGRESS MATH (Target: 500 Full Clean Users)
			const targetGoal = 500;
			const progressPercent = Math.min(100, Math.round((totalFullClean / targetGoal) * 100));
			const filledBarsCount = Math.round((progressPercent / 100) * 10);
			const progressBar = '▓'.repeat(filledBarsCount) + '░'.repeat(10 - filledBarsCount);

			let txt =
				`👑 <b>PureTalk Global System Stats</b>\n` +
				`──────────────────────\n\n` +
				`👥 <b>User Demographics:</b>\n` +
				`├ Total Accounts: <b>${totalRegistered}</b> (Lifetime signups)\n` +
				`├ 🟢 Full Clean Users: <b>${totalFullClean}</b> (Onboarded, clean)\n` +
				`├ ⚡ Weekly Active (7d): <b>${totalWeeklyActive}</b>\n` +
				`├ ⏳ Incomplete Onboarding: <b>${totalIncomplete}</b>\n` +
				`├ ❌ Deactivated: <b>${totalDeactivated}</b> (Blocked bot)\n` +
				`└ 🔨 Banned: <b>${totalBanned}</b>\n\n` +
				`🎯 <b>Milestone (Goal: 500 Full Clean Users):</b>\n` +
				`<code>${progressBar}</code> ${progressPercent}% (<b>${totalFullClean}</b> / ${targetGoal})\n\n` +
				`🤝 <b>Active Traffic:</b>\n` +
				`├ 1-on-1 Sessions: <b>${total1v1}</b> active pairs\n` +
				`├ Active Temporary Groups: <b>${totalGroups}</b> rooms\n` +
				`└ Searching Queues:\n` +
				`  ├ M: ${lobbies.m || 0} | W: ${lobbies.w || 0}\n` +
				`  └ D: ${lobbies.d || 0} | A: ${lobbies.a || 0}`;

			return sendMessageHTML(chatId, txt, token);
		}

		case 'velocity': {
			await sendMessageHTML(chatId, '📈 <i>Calculating database growth velocity and timelines...</i>', token);

			try {
				const now = Date.now();
				const oneDayAgo = now - 24 * 60 * 60 * 1000;
				const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;
				const thirtyDaysAgo = now - 30 * 24 * 60 * 60 * 1000;

				// 1. Fetch consolidated summaries in a single high-performance D1 batch
				const batchResults = await env.DB.batch([
					// Batch 0: New Registrations
					env.DB.prepare(
						`
						SELECT
							COUNT(*) as total,
							SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) as day_count,
							SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) as week_count,
							SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) as month_count
						FROM users
					`,
					).bind(oneDayAgo, sevenDaysAgo, thirtyDaysAgo),

					// Batch 1: Soft-Deactivations (Users Leaving)
					env.DB.prepare(
						`
						SELECT
							COUNT(*) as total,
							SUM(CASE WHEN state = 'deactivated' AND last_action_ts >= ? THEN 1 ELSE 0 END) as day_count,
							SUM(CASE WHEN state = 'deactivated' AND last_action_ts >= ? THEN 1 ELSE 0 END) as week_count,
							SUM(CASE WHEN state = 'deactivated' AND last_action_ts >= ? THEN 1 ELSE 0 END) as month_count
						FROM users
					`,
					).bind(oneDayAgo, sevenDaysAgo, thirtyDaysAgo),

					// Batch 2: Banned Users
					env.DB.prepare(
						`
						SELECT
							COUNT(*) as total,
							SUM(CASE WHEN banned_at >= ? THEN 1 ELSE 0 END) as day_count,
							SUM(CASE WHEN banned_at >= ? THEN 1 ELSE 0 END) as week_count,
							SUM(CASE WHEN banned_at >= ? THEN 1 ELSE 0 END) as month_count
						FROM banned_users
					`,
					).bind(oneDayAgo, sevenDaysAgo, thirtyDaysAgo),

					// Batch 3: Recent daily trend (7 days registrations)
					env.DB.prepare(
						`
						SELECT
							date(created_at / 1000, 'unixepoch') as reg_date,
							COUNT(*) as count
						FROM users
						WHERE created_at >= ?
						GROUP BY reg_date
						ORDER BY reg_date DESC
						LIMIT 7
					`,
					).bind(sevenDaysAgo),
				]);

				const regs = batchResults[0].results[0] || { total: 0, day_count: 0, week_count: 0, month_count: 0 };
				const leaves = batchResults[1].results[0] || { total: 0, day_count: 0, week_count: 0, month_count: 0 };
				const bans = batchResults[2].results[0] || { total: 0, day_count: 0, week_count: 0, month_count: 0 };
				const timelineRows = batchResults[3].results || [];

				// Calculate Net Growth Index (New Users minus churn)
				const netDaily = regs.day_count - leaves.day_count - bans.day_count;
				const netWeekly = regs.week_count - leaves.week_count - bans.week_count;
				const netMonthly = regs.month_count - leaves.month_count - bans.month_count;

				const getSign = (val) => (val >= 0 ? '+' : '');

				let txt = `📈 <b>USER REGISTRATION & CHURN VELOCITY</b>\n`;
				txt += `──────────────────────\n\n`;

				txt += `🌱 <b>New Registrations:</b>\n`;
				txt += `├ Total Accounts: <b>${regs.total}</b>\n`;
				txt += `├ Today (24h): <b>+${regs.day_count}</b>\n`;
				txt += `├ Weekly (7d): <b>+${regs.week_count}</b>\n`;
				txt += `└ Monthly (30d): <b>+${regs.month_count}</b>\n\n`;

				txt += `🚶 <b>Churn (Users Leaving):</b>\n`;
				txt += `├ Total Deactivated: <b>${leaves.total}</b>\n`;
				txt += `├ Today (24h): <b>-${leaves.day_count}</b>\n`;
				txt += `├ Weekly (7d): <b>-${leaves.week_count}</b>\n`;
				txt += `└ Monthly (30d): <b>-${leaves.month_count}</b>\n\n`;

				txt += `🔨 <b>Bans (Forced Churn):</b>\n`;
				txt += `├ Total Banned: <b>${bans.total}</b>\n`;
				txt += `├ Today (24h): <b>-${bans.day_count}</b>\n`;
				txt += `├ Weekly (7d): <b>-${bans.week_count}</b>\n`;
				txt += `└ Monthly (30d): <b>-${bans.month_count}</b>\n\n`;

				txt += `⚖️ <b>Net Growth (Regs - Leaves - Bans):</b>\n`;
				txt += `├ Net Daily (24h): <b>${getSign(netDaily)}${netDaily} users</b>\n`;
				txt += `├ Net Weekly (7d): <b>${getSign(netWeekly)}${netWeekly} users</b>\n`;
				txt += `└ Net Monthly (30d): <b>${getSign(netMonthly)}${netMonthly} users</b>\n\n`;

				txt += `📅 <b>Daily Registration Trend (7 Days):</b>\n`;
				if (timelineRows.length === 0) {
					txt += `└ <i>No signups recorded in the last 7 days.</i>\n`;
				} else {
					timelineRows.forEach((row, i) => {
						const joint = i === timelineRows.length - 1 ? '└' : '├';
						const dateObj = new Date(row.reg_date);
						const formattedDate = dateObj.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });

						const barLen = Math.min(10, Math.ceil(row.count / 5) || 1);
						const bar = '■'.repeat(barLen);

						txt += `${joint} <code>${formattedDate}</code>: <b>+${row.count}</b> <code>${bar}</code>\n`;
					});
				}

				return sendMessageHTML(chatId, txt, token);
			} catch (err) {
				console.error('[VELOCITY-CRASH]', err);
				return sendMessageHTML(chatId, `❌ <b>Velocity Error:</b> Failed to compile timeline statistics.`, token);
			}
		}

		case 'behavior': {
			await sendMessageHTML(chatId, '🏦 <i>Analyzing demographic wagers and spending behaviors...</i>', token);

			try {
				const now = Date.now();
				const thirtyDaysAgo = now - 30 * 24 * 60 * 60 * 1000;
				const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;

				// 1. Execute an advanced SQLite CTE aggregation query
				const { results: segments } = await env.DB.prepare(
					`
					WITH user_flows AS (
						SELECT 
							u.id,
							u.msg_sent,
							u.coins,
							COALESCE(SUM(CASE WHEN ut.amount > 0 THEN ut.amount ELSE 0 END), 0) as total_earned_30d,
							COALESCE(SUM(CASE WHEN ut.amount < 0 THEN ABS(ut.amount) ELSE 0 END), 0) as total_spent_30d,
							COALESCE(SUM(CASE WHEN ut.created_at >= ? AND ut.amount > 0 THEN ut.amount ELSE 0 END), 0) as total_earned_7d,
							COALESCE(SUM(CASE WHEN ut.created_at >= ? AND ut.amount < 0 THEN ABS(ut.amount) ELSE 0 END), 0) as total_spent_7d
						FROM users u
						LEFT JOIN user_transactions ut ON u.id = ut.user_id AND ut.created_at >= ?
						WHERE u.state != 'deactivated'
						  AND u.id NOT IN (SELECT user_id FROM banned_users)
						GROUP BY u.id
					)
					SELECT 
						CASE 
							WHEN msg_sent <= 10 THEN 'Low (1-10 msgs)'
							WHEN msg_sent <= 100 THEN 'Average (11-100 msgs)'
							ELSE 'High (100+ msgs)'
						END as tier_label,
						COUNT(*) as user_count,
						AVG(coins) as avg_balance,
						AVG(total_earned_30d) as avg_earned_30d,
						AVG(total_spent_30d) as avg_spent_30d,
						AVG(total_earned_7d) as avg_earned_7d,
						AVG(total_spent_7d) as avg_spent_7d
					FROM user_flows
					GROUP BY tier_label;
				`,
				)
					.bind(sevenDaysAgo, sevenDaysAgo, thirtyDaysAgo)
					.all();

				let txt = `🏦 <b>USER SPENDING BEHAVIOR & FLOWS</b>\n`;
				txt += `──────────────────────\n\n`;
				txt += `<i>Analyzes average coin earnings and spendings grouped by active user segments over the last 30 days.</i>\n\n`;

				if (!segments || segments.length === 0) {
					txt += `❌ <i>No financial metrics found in the database.</i>`;
				} else {
					segments.forEach((seg, i) => {
						const earned30 = Math.round(seg.avg_earned_30d);
						const spent30 = Math.round(seg.avg_spent_30d);
						const net30 = earned30 - spent30;
						const net30Sign = net30 >= 0 ? '+' : '';

						const earned7 = Math.round(seg.avg_earned_7d);
						const spent7 = Math.round(seg.avg_spent_7d);
						const net7 = earned7 - spent7;
						const net7Sign = net7 >= 0 ? '+' : '';

						txt += `👥 <b>${esc(seg.tier_label)} Segment:</b>\n`;
						txt += `├ Users in Tier: <b>${seg.user_count}</b>\n`;
						txt += `├ Avg Wallet: <b>${Math.round(seg.avg_balance)} 🪙</b>\n`;
						txt += `├ 📅 <b>Monthly Flow (30d):</b>\n`;
						txt += `│ ├ Avg Earned: <b>+${earned30} 🪙</b>\n`;
						txt += `│ ├ Avg Spent: <b>-${spent30} 🪙</b>\n`;
						txt += `│ └ Net Balance: <b>${net30Sign}${net30} 🪙</b>\n`;
						txt += `└ 📅 <b>Weekly Flow (7d):</b>\n`;
						txt += `  ├ Avg Earned: <b>+${earned7} 🪙</b>\n`;
						txt += `  ├ Avg Spent: <b>-${spent7} 🪙</b>\n`;
						txt += `  └ Net Balance: <b>${net7Sign}${net7} 🪙</b>\n\n`;
					});
				}

				txt += `💡 <i>Insight: If Net Balances are positive, the economy is inflationary (printing too many coins). Increase rakes, title prices, or gift costs to offset!</i>`;
				return sendMessageHTML(chatId, txt, token);
			} catch (err) {
				console.error('[BEHAVIOR-CRASH]', err);
				return sendMessageHTML(chatId, `❌ <b>Behavior Error:</b> Failed to compile spending statistics.`, token);
			}
		}

		case 'waits': {
			// How waiting for a 1-on-1 goes (src/core/greeters.js keeps the numbers for 60 days).
			const days = Math.max(1, Math.min(60, parseInt(args[0], 10) || 7));
			const { waitStats } = await import('../../core/greeters.js');
			const s = await waitStats(env, days);
			const line = (label, x) =>
				`<b>${label}</b>\n├ Searches: <b>${x.searches}</b>\n├ Got a 1-on-1: <b>${x.matched}</b> (${x.searches ? Math.round((100 * x.matched) / x.searches) : 0}%), of which via "Say hi": <b>${x.byGreet}</b>\n├ Median wait when matched: <b>${x.medianWaitS ?? '-'} s</b>\n└ Gave up or timed out: <b>${x.gaveUp}</b>\n`;
			const txt = `⏳ <b>Waiting for a 1-on-1</b> (last ${days} days)\n\n${line('Everyone', s.all)}\n${line('Newcomers (first 3 days)', s.newcomers)}\n<i>/admin waits 30 for a longer window</i>`;
			return sendMessageHTML(chatId, txt, token);
		}

		case 'lobby':
		case 'lobbies': {
			const lobbies = await lobbySnapshot(env);
			const { PERMANENT_LOBBIES } = await import('../../config/lobbies.js');

			let txt = `🔎 <b>Search Queues (1v1)</b>\n`;
			txt += `Men: <b>${lobbies.m || 0}</b> | Women: <b>${lobbies.w || 0}</b>\n`;
			txt += `Div: <b>${lobbies.d || 0}</b> | Anon: <b>${lobbies.a || 0}</b>\n\n`;

			txt += `🏛️ <b>Permanent Lobbies (Hub)</b>\n`;

			const counts = await Promise.all(PERMANENT_LOBBIES.map((l) => getRoomRoster(env, l.id)));

			PERMANENT_LOBBIES.forEach((l, i) => {
				const count = counts[i].length;
				const vibe = l.type === 'nsfw' ? '🔞' : '🟢';
				const name = t('en', l.name_key).replace(/The |Room | Hub| Club| Station/g, '');
				txt += `${vibe} ${name}: <b>${count}</b>\n`;
			});

			return sendMessageHTML(chatId, txt, token);
		}

		// Append this case block inside the handleStatsAdmin() switch in src/handlers/admin/stats.js:

		case 'referrals': {
			await sendMessageHTML(chatId, '👥 <i>Compiling referral network diagnostics...</i>', token);

			// 1. OVERVIEW STATISTICS
			const totalReferralsRow = await env.DB.prepare('SELECT SUM(referrals) as sum FROM users').first();
			const totalReferrals = totalReferralsRow ? totalReferralsRow.sum || 0 : 0;

			const totalReferrersRow = await env.DB.prepare('SELECT COUNT(*) as count FROM users WHERE referrals > 0').first();
			const totalReferrers = totalReferrersRow ? totalReferrersRow.count : 0;

			const avgReferrals = totalReferrers > 0 ? (totalReferrals / totalReferrers).toFixed(1) : '0.0';

			let txt = `👥 <b>REFERRAL NETWORK DIAGNOSTICS</b>\n\n`;
			txt += `📊 <b>Overview:</b>\n`;
			txt += `├ Total Referred Users (Success): <b>${totalReferrals}</b>\n`;
			txt += `├ Total Active Referrers: <b>${totalReferrers}</b>\n`;
			txt += `└ Avg Invites per Referrer: <b>${avgReferrals}</b>\n\n`;

			// 2. TOP REFERRERS LEADERBOARD
			const topRows = await env.DB.prepare(
				'SELECT id, bot_id, nickname, temp_name, referrals FROM users WHERE referrals > 0 ORDER BY referrals DESC LIMIT 8',
			).all();

			const getCleanName = (usr) => {
				if (!usr) return 'Unknown';
				const hasRealNick = usr.profile?.nickname && usr.profile.nickname !== 'Anon' && usr.profile.nickname !== 'identity_anon';
				return hasRealNick ? usr.profile.nickname : usr.temp_name || usr.tempName || 'Anon';
			};

			txt += `🏆 <b>Top Referrers Leaderboard:</b>\n`;
			if (!topRows.results || topRows.results.length === 0) {
				txt += `└ <i>No successful referrals recorded yet.</i>\n\n`;
			} else {
				topRows.results.forEach((row, i) => {
					const name = getCleanName(row);
					txt += `${i + 1}. <b>${esc(name)}</b> (<code>${row.bot_id}</code>) — <b>${row.referrals}</b> successful invites\n`;
				});
				txt += `\n`;
			}

			// 3. RECENT RELATIONSHIPS (Who Referred Whom via Transaction Ledger)
			const { results: txRows } = await env.DB.prepare(
				`SELECT user_id, amount, type, created_at FROM user_transactions
				 WHERE type LIKE 'referral_reward_%'
				 ORDER BY created_at DESC
				 LIMIT 10`,
			).all();

			txt += `🔗 <b>Recent Referrals Ledger (Who Referred Whom):</b>\n`;
			if (!txRows || txRows.length === 0) {
				txt += `└ <i>No recent ledger transactions found. Let the new campaign populate records.</i>`;
			} else {
				for (const r of txRows) {
					const inviterId = r.user_id;
					const referredId = r.type.replace('referral_reward_', '');

					const inviter = await getUser(env, inviterId);
					const referred = await getUser(env, referredId);

					const invName = inviter ? getCleanName(inviter) : 'Deleted';
					const refName = referred ? getCleanName(referred) : 'Deleted';

					const invAlias = inviter ? inviter.botId : 'no_alias';
					const refAlias = referred ? referred.botId : 'no_alias';

					const earned = r.amount;
					const campaignTag = earned === 500 ? ' 🌸 (Female-Invite Bonus)' : '';

					txt += `• <b>${esc(invName)}</b> (<code>${invAlias}</code>) invited <b>${esc(refName)}</b> (<code>${refAlias}</code>)\n`;
					txt += `  └ Reward: <b>+${earned} 🪙</b>${campaignTag}\n\n`;
				}
			}

			return sendMessageHTML(chatId, txt, token);
		}

		// src/handlers/admin/stats.js (Inside handleStatsAdmin switch block)

		// src/handlers/admin/stats.js (Inside handleStatsAdmin under case 'queue':)

		case 'queue': {
			await sendMessageHTML(chatId, '⏳ <i>Analyzing matchmaking queues & alerts...</i>', token);

			// 🎯 OPTIMIZATION 1: Query only the active searchers directly with all their profile columns in 1 trip
			const queuedRows = await env.DB.prepare(
				`SELECT id, bot_id, temp_name, nickname, gender, gender_pref, age, age_min, age_max, last_partner, mood, nsfw_enabled
				 FROM users 
				 WHERE state = 'searching'`,
			).all();

			const queued = (queuedRows.results || []).map((row) => {
				return {
					id: row.id,
					_tid: row.id,
					botId: row.bot_id,
					tempName: row.temp_name,
					state: 'searching',
					profile: {
						nickname: row.nickname,
						age: row.age,
						gender: row.gender,
						genderPref: row.gender_pref ? JSON.parse(row.gender_pref) : ['m', 'w', 'd', 'a'],
						ageMin: row.age_min || 13,
						ageMax: row.age_max || 99,
						nsfwEnabled: !!row.nsfw_enabled,
						mood: row.mood,
					},
					wallet: { one_shot_filter: !!row.one_shot_filter },
					lastPartner: row.last_partner,
				};
			});

			if (queued.length === 0) {
				return sendMessageHTML(chatId, '📭 <b>Matchmaking Queue is currently empty.</b>', token);
			}

			// 🎯 OPTIMIZATION 2: Query skips ONLY between active queue members (highly indexed, extremely fast)
			const activeIds = queued.map((u) => u._tid);
			const placeholders = activeIds.map(() => '?').join(', ');
			const { results: allSkips } = await env.DB.prepare(
				`SELECT user_id, skipped_id FROM match_skips 
				 WHERE user_id IN (${placeholders}) AND skipped_id IN (${placeholders})`,
			)
				.bind(...activeIds, ...activeIds)
				.all();
			const skipSet = new Set((allSkips || []).map((s) => `${s.user_id}:${s.skipped_id}`));

			const now = Date.now();
			let txt = `🔎 <b>Deep Match Diagnostics (${queued.length})</b>\n\n`;
			let shown = 0;

			for (const u of queued) {
				if (shown >= 25) {
					txt += `<i>...and ${queued.length - 25} more.</i>\n`;
					break;
				}

				const p = u.profile;
				const name = p.nickname !== 'Anon' && p.nickname !== 'identity_anon' ? p.nickname : u.tempName || 'Anon';
				const nsfw = p.nsfwEnabled ? '🔞' : '🟢';

				const isTargeted = u.wallet?.one_shot_filter === true;
				const searchType = isTargeted ? '🎯 TARGETED' : '🌍 GLOBAL';

				const campaignRow = await env.DB.prepare('SELECT expires_at FROM cooldowns WHERE key = ?').bind(`last_alert:${u._tid}`).first();
				const campaignTs = campaignRow ? campaignRow.expires_at : null;
				let campaignStr = '';
				if (campaignTs) {
					const cmpSec = Math.floor((now - campaignTs) / 1000);
					campaignStr = cmpSec < 60 ? ` [📢 Campaign: ${cmpSec}s ago]` : ` [📢 Campaign: ${Math.floor(cmpSec / 60)}m ago]`;
				}

				txt += `• <b>${esc(name)}</b> (<code>${u.botId}</code>) [${p.gender.toUpperCase()} ${p.age} ${nsfw}] - <b>${searchType}</b>${campaignStr}\n`;
				txt += `  ├ Wants: [${(p.genderPref || []).map((g) => g.toUpperCase()).join(',')}] ages ${p.ageMin}-${p.ageMax}\n`;

				let possibleMatches = 0;
				let firewallBlocks = 0;
				let mismatches = [];

				for (const cand of queued) {
					if (cand._tid === u._tid) continue;

					const cP = cand.profile;
					const candName = cP.nickname !== 'Anon' && cP.nickname !== 'identity_anon' ? cP.nickname : cand.tempName || 'Anon';

					let blockers = [];

					if (p.nsfwEnabled !== cP.nsfwEnabled) {
						blockers.push(p.nsfwEnabled ? '🔞 vs 🟢' : '🟢 vs 🔞');
					}

					let iAcceptThem = true;
					let theyAcceptMe = true;
					if (isTargeted && !prefMatches(p.genderPref, cP.gender)) {
						iAcceptThem = false;
						blockers.push(`I don't seek ${cP.gender.toUpperCase()}`);
					}
					const candUsesFilters = cand.wallet?.one_shot_filter === true;
					if (candUsesFilters && !prefMatches(cP.genderPref, p.gender)) {
						theyAcceptMe = false;
						blockers.push(`They don't seek ${p.gender.toUpperCase()}`);
					}

					let iAgeOk = true;
					let theyAgeOk = true;
					if (isTargeted && !ageInRange(cP.age, p.ageMin, p.ageMax)) {
						iAgeOk = false;
						blockers.push(`Outside my age range (${p.ageMin}-${p.ageMax})`);
					}
					if (candUsesFilters && !ageInRange(p.age, cand.profile?.ageMin, cand.profile?.ageMax)) {
						theyAgeOk = false;
						blockers.push(`I am outside their age range (${cand.profile?.ageMin}-${cand.profile?.ageMax})`);
					}

					if (iAcceptThem && theyAcceptMe && iAgeOk && theyAgeOk) {
						const iBlockedThem = (u.blocked || []).includes(cand._tid);
						const theyBlockedMe = (cand.blocked || []).includes(u._tid);
						if (iBlockedThem) blockers.push('I blocked them');
						if (theyBlockedMe) blockers.push('They blocked me');

						const justTalked = u.lastPartner === cand._tid || cand.lastPartner === u._tid;
						if (justTalked) blockers.push('Talked recently');

						// Instant in-memory check replacing sequential SQL lookups
						const iSkipped = skipSet.has(`${u._tid}:${cand._tid}`);
						const theySkipped = skipSet.has(`${cand._tid}:${u._tid}`);

						if (iSkipped) blockers.push('I skipped them');
						if (theySkipped) blockers.push('They skipped me');

						if (blockers.length === 0) {
							possibleMatches++;
						} else {
							firewallBlocks++;
						}
					}

					if (blockers.length > 0) {
						mismatches.push(`  ├ ⚠️ <b>${esc(candName)}</b>: ${blockers.join(', ')}`);
					}
				}

				mismatches.slice(0, 3).forEach((m) => (txt += m + '\n'));
				if (mismatches.length > 3) {
					txt += `  ├ ...and ${mismatches.length - 3} other mismatches.\n`;
				}

				if (possibleMatches > 0) {
					txt += `  └ <i>Status: ✅ ${possibleMatches} mutual matches waiting.</i>\n\n`;
				} else if (firewallBlocks > 0) {
					txt += `  └ <i>Status: 🛑 Blocked by Cooldown/History (${firewallBlocks} users)</i>\n\n`;
				} else {
					txt += `  └ <i>Status: ⚠️ Deadlock (No mutual consent)</i>\n\n`;
				}
				shown++;
			}

			const alertWindow = 4 * 60 * 60 * 1000;

			// 🎯 OPTIMIZATION 3: Query recent alert keys first (uses fast indexed lookup on key and expires_at)
			const recentAlertsRows = await env.DB.prepare(
				`SELECT key, expires_at FROM cooldowns 
				 WHERE key LIKE 'last_alert_to:%' 
				   AND CAST(expires_at AS INTEGER) > CAST(? AS INTEGER)
				 ORDER BY CAST(expires_at AS INTEGER) DESC
				 LIMIT 10`,
			)
				.bind(now - alertWindow)
				.all();

			const alertedList = recentAlertsRows.results || [];
			let alertedUsers = [];

			if (alertedList.length > 0) {
				// Extract the user IDs from the keys: 'last_alert_to:12345678' -> '12345678'
				const alertedUserIds = alertedList.map((row) => row.key.split(':')[1]).filter(Boolean);
				const userPlaceholders = alertedUserIds.map(() => '?').join(', ');

				if (alertedUserIds.length > 0) {
					// 🎯 OPTIMIZATION 4: Query users using primary key index lookup on id (extremely fast)
					const { results: alertedUsersRows } = await env.DB.prepare(
						`SELECT id, bot_id, nickname, temp_name, state, group_id FROM users
						 WHERE id IN (${userPlaceholders})`,
					)
						.bind(...alertedUserIds)
						.all();

					const alertedUsersMap = {};
					for (const r of alertedUsersRows || []) {
						alertedUsersMap[r.id.toString()] = r;
					}

					alertedList.forEach((row) => {
						const uid = row.key.split(':')[1];
						const r = alertedUsersMap[uid];
						if (r) {
							const hasRealNick = r.nickname && r.nickname !== 'identity_anon' && r.nickname !== 'Anon';
							const name = hasRealNick ? r.nickname : r.temp_name || 'Anon';

							const secAgo = Math.floor((now - row.expires_at) / 1000);
							const timeStr = secAgo < 60 ? `${secAgo}s ago` : `${Math.floor(secAgo / 60)}m ago`;
							const roomStr = r.state === 'in_group' ? ` [Room: ${r.group_id}]` : '';

							alertedUsers.push({
								name: name,
								alias: r.bot_id || uid,
								state: r.state || 'idle',
								room: r.group_id || 'none',
								timeStr: timeStr,
								roomStr: roomStr,
							});
						}
					});
				}
			}

			txt += `📢 <b>Recent Notification Campaigns (Last 4h):</b>\n`;
			if (alertedUsers.length === 0) {
				txt += `└ <i>No idle/group users were notified recently.</i>\n`;
			} else {
				alertedUsers.forEach((a, i) => {
					const joint = i === alertedUsers.length - 1 ? '└' : '├';
					txt += `${joint} 🔔 <b>${esc(a.name)}</b> (<code>${a.alias}</code>) — state: <code>${a.state}</code>${a.roomStr} (${a.timeStr})\n`;
				});
			}

			return sendMessageHTML(chatId, txt, token);
		}

		case 'chats':
		case '1v1s': {
			await sendMessageHTML(chatId, '⏳ <i>Scanning active 1v1 sessions...</i>', token);

			const chattersRows = await env.DB.prepare("SELECT id FROM users WHERE state = 'in_1v1' AND partner_id IS NOT NULL").all();
			const chatters = chattersRows.results || [];
			const pairs = new Set();
			let pairLines = [];

			const getFormattedIdentity = (u) => {
				if (!u) return `<code>Unknown/Deleted</code>`;
				const p = u.profile || {};
				const hasRealNick = p.nickname && p.nickname !== 'Anon' && p.nickname !== 'identity_anon';
				const name = hasRealNick ? p.nickname : u.tempName || 'Anon';
				const nsfw = p.nsfwEnabled ? '🔞' : '🟢';
				const gender = (p.gender || 'a').toUpperCase();

				const now = Date.now();
				const lastActionMin = Math.floor((now - (u.lastActionTs || u.createdAt || now)) / 60000);
				const activeLabel = lastActionMin < 2 ? '⚡ Active' : `💤 ${lastActionMin}m ago`;

				return `<b>${esc(name)}</b> (<code>${u.botId || 'no_alias'}</code>) [${gender} ${p.age || '?'}${nsfw}] (${activeLabel}, Msgs: ${u.stats.msgSent || 0})`;
			};

			for (const row of chatters) {
				const uid = row.id;
				const u = await getUser(env, uid);
				if (!u || u.state !== 'in_1v1' || !u.partnerId) continue;

				const pairKey = [uid, u.partnerId].sort().join(':');
				if (!pairs.has(pairKey)) {
					const p2Obj = await getUser(env, u.partnerId);
					if (p2Obj && p2Obj.state === 'in_1v1' && p2Obj.partnerId === uid) {
						pairs.add(pairKey);

						const id1 = getFormattedIdentity(u);
						const id2 = getFormattedIdentity(p2Obj);

						const durationMins = Math.floor((Date.now() - (u.lastMatchTs || u.lastActionTs || Date.now())) / 60000);
						const formatDuration = (mins) => {
							if (mins < 60) return `${mins}m`;
							const hrs = Math.floor(mins / 60);
							const days = Math.floor(hrs / 24);
							if (days > 0) return `${days}d ${hrs % 24}h`;
							return `${hrs}h ${mins % 60}m`;
						};

						pairLines.push(`• ${id1}\n  ↔️ ${id2}\n  └ ⏳ Duration: <b>${formatDuration(durationMins)}</b>\n`);
					}
				}
			}

			let txt = `💬 <b>Verified 1-on-1 Chats</b> (${pairs.size})\n\n`;

			if (pairs.size === 0) {
				txt += `<i>No active 1-on-1s found right now.</i>`;
			} else {
				txt += pairLines.slice(0, 40).join('\n');
				if (pairLines.length > 40) txt += `\n\n<i>...and ${pairLines.length - 40} more pairs.</i>`;
			}

			return sendMessageHTML(chatId, txt, token);
		}

		case 'economy': {
			await sendMessageHTML(chatId, '📊 <i>Aggregating financial and active registered data...</i>', token);

			const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
			const now = Date.now();

			// 🎯 FILTER: Select only active users (last 7 days) who are NOT guests
			const activeUsersRows = await env.DB.prepare('SELECT id FROM users WHERE last_action_ts > ? AND account_status != ?')
				.bind(now - SEVEN_DAYS, 'guest')
				.all();

			const activeUsers = [];
			for (const r of activeUsersRows.results || []) {
				const u = await getUser(env, r.id);
				if (u && u.account_status !== 'guest') {
					activeUsers.push(u);
				}
			}

			// Sort richest active registered players
			const richest = [...activeUsers].sort((a, b) => (b.wallet?.coins || 0) - (a.wallet?.coins || 0)).slice(0, 10);

			// 🎯 STATS & DISTRIBUTION ANALYSIS
			let bucketUnder100 = 0;
			let bucket100To1k = 0;
			let bucket1kTo5k = 0;
			let bucket5kTo10k = 0;
			let bucketOver10k = 0;
			let totalCirculating = 0;

			for (const u of activeUsers) {
				const coins = u.wallet?.coins || 0;
				totalCirculating += coins;

				if (coins < 100) bucketUnder100++;
				else if (coins < 1000) bucket100To1k++;
				else if (coins < 5000) bucket1kTo5k++;
				else if (coins < 10000) bucket5kTo10k++;
				else bucketOver10k++;
			}

			const avgCoins = activeUsers.length > 0 ? Math.round(totalCirculating / activeUsers.length) : 0;

			// Calculate wealth concentration (Top 10 Richest share of active capital)
			const richestSum = richest.reduce((acc, u) => acc + (u.wallet?.coins || 0), 0);
			const concentrationPercent = totalCirculating > 0 ? ((richestSum / totalCirculating) * 100).toFixed(1) : '0.0';

			const getMetric = async (type) => {
				const row = await env.DB.prepare('SELECT SUM(amount) as sum FROM economy_logs WHERE type = ?').bind(type).first();
				return row ? row.sum || 0 : 0;
			};

			const inflow = {
				daily: await getMetric('econ_gen_daily'),
				bonuses: await getMetric('econ_gen_profile_bonus'),
				grants: await getMetric('econ_gen_grant'),
				arcade_payouts: await getMetric('econ_gen_arcade_win'),
				megas: await getMetric('econ_gen_mega_jackpots'),
			};

			const outflow = {
				dms: await getMetric('econ_spend_secretdm'),
				shoutouts: await getMetric('econ_spend_shoutout'),
				arcade_bets: await getMetric('econ_spend_arcade_total'),
				burns: await getMetric('econ_spend_adminburn'),
				targeted_matches: await getMetric('econ_spend_targeted_match'),
				gifts: await getMetric('econ_spend_gift'),
			};

			const totalFaucetsRow = await env.DB.prepare(
				"SELECT SUM(amount) as sum FROM economy_logs WHERE type IN ('faucet', 'econ_gen_grant', 'econ_gen_arcade_win', 'econ_gen_mega_jackpots')",
			).first();
			const totalFaucets = totalFaucetsRow ? totalFaucetsRow.sum || 0 : 0;

			const totalSinksRow = await env.DB.prepare(
				"SELECT SUM(amount) as sum FROM economy_logs WHERE type IN ('sink', 'econ_spend_shoutout', 'econ_spend_secretdm', 'econ_spend_gift', 'econ_spend_arcade_total', 'econ_spend_adminburn', 'econ_spend_targeted_match')",
			).first();
			const totalSinks = totalSinksRow ? totalSinksRow.sum || 0 : 0;

			const houseProfit = outflow.arcade_bets - inflow.arcade_payouts;

			const getCleanName = (u) => {
				const hasRealNick = u.profile?.nickname && u.profile.nickname !== 'Anon' && u.profile.nickname !== 'identity_anon';
				return hasRealNick ? u.profile.nickname : u.tempName || 'Anon';
			};

			let txt = `💰 <b>LIFETIME ECONOMY REPORT</b>\n\n`;

			txt += `📥 <b>Faucets (Total: ${totalFaucets} 🪙):</b>\n`;
			txt += `├ Streaks: <b>${inflow.daily}</b>\n`;
			txt += `├ Admin Grants: <b>${inflow.grants}</b>\n`;
			txt += `├ Arcade Payouts: <b>${inflow.arcade_payouts}</b>\n`;
			txt += `└ Mega Jackpots: <b>${inflow.megas}</b> times\n\n`;

			txt += `📤 <b>Sinks (Total: ${totalSinks} 🪙):</b>\n`;
			txt += `├ Arcade Bets: <b>${outflow.arcade_bets} 🪙</b>\n`;
			txt += `├ Secret DMs: <b>${outflow.dms}</b> uses\n`;
			txt += `├ Shoutouts: <b>${outflow.shoutouts}</b> uses\n`;
			txt += `├ Gifts Sent: <b>${outflow.gifts}</b> gifts\n`;
			txt += `├ Targeted Matches: <b>${outflow.targeted_matches} 🪙</b>\n`;
			txt += `└ Admin Burns: <b>${outflow.burns} 🪙</b>\n\n`;

			txt += `⚖️ <b>Arcade Performance:</b>\n`;
			txt += `├ Total Bets: -${outflow.arcade_bets}\n`;
			txt += `├ Total Wins: +${inflow.arcade_payouts}\n`;
			txt += `└ 🏠 House Profit: <b>${houseProfit > 0 ? '+' : ''}${houseProfit} 🪙</b>\n\n`;

			// 🎯 NEW: DETAILED WEALTH METRICS
			txt += `📊 <b>Active Registered Wealth Distribution (Total: ${activeUsers.length}):</b>\n`;
			txt += `├ &lt; 100 🪙 (Poverty): <b>${bucketUnder100}</b> users\n`;
			txt += `├ 100 - 999 🪙 (Lower): <b>${bucket100To1k}</b> users\n`;
			txt += `├ 1,000 - 4,999 🪙 (Middle): <b>${bucket1kTo5k}</b> users\n`;
			txt += `├ 5,000 - 9,999 🪙 (Upper): <b>${bucket5kTo10k}</b> users\n`;
			txt += `└ 10,000+ 🪙 (Elite): <b>${bucketOver10k}</b> users\n\n`;

			txt += `📈 <b>Active Liquidity Statistics:</b>\n`;
			txt += `├ Active Circulating: <b>${totalCirculating} 🪙</b>\n`;
			txt += `├ Average User Balance: <b>${avgCoins} 🪙</b>\n`;
			txt += `└ Wealth Concentration (Top 10): <b>${concentrationPercent}%</b> of active capital\n\n`;

			txt += `🏆 <b>Top 10 Richest (Active):</b>\n`;
			richest.forEach((u, i) => {
				txt += `${i + 1}. ${esc(getCleanName(u))}: <b>${u.wallet?.coins || 0}</b>\n`;
			});

			return sendMessageHTML(chatId, txt, token);
		}

		// src/handlers/admin/stats.js (Add this case to the main switch block)

		case 'ra':
		case 'roomactivity': {
			const action = (args[2] || '').toLowerCase();
			const now = Date.now();

			// --- SUB-COMMAND: MANUAL TEST CAMPAIGN TRIGGER ---
			if (action === 'trigger' || action === 'test') {
				const roomId = args[3];
				if (!roomId) {
					return sendMessageHTML(chatId, 'Usage: <code>/admin roomactivity trigger [room_id]</code>', token);
				}

				const meta = await getRoom(env, roomId);
				if (!meta) {
					return sendMessageHTML(
						chatId,
						`❌ <b>Room Not Found:</b> No active group/lobby with ID <code>${esc(roomId)}</code> exists in D1.`,
						token,
					);
				}

				await sendMessageHTML(
					chatId,
					`🚀 <b>Forcing Manual Alert Campaign for:</b> <code>${esc(roomId)}</code>\n<i>Clearing rate-limits and spawning background broadcaster...</i>`,
					token,
				);

				// Bypass/clear room alert cooldowns for testing
				await env.DB.prepare('DELETE FROM cooldowns WHERE key = ?').bind(`room_alert_cooldown:${roomId}`).run();

				// Spawn the background broadcaster
				const { notifyRoomActivity } = await import('../../core/groups.js');
				globalThis.ctx.waitUntil(
					(async () => {
						await notifyRoomActivity(env, roomId, token);
						await sendMessageHTML(
							chatId,
							`✅ <b>Manual Campaign Dispatched successfully</b> for room <code>${esc(roomId)}</code>. Check recipient logs!`,
							token,
						);
					})(),
				);
				return;
			}

			// --- DEFAULT VIEW: DASHBOARD AUDIT ---
			await sendMessageHTML(chatId, '⚙️ <i>Scanning SQLite and compiling active room-activity alerts...</i>', token);

			// Retrieve all activity-related keys from the cooldowns table
			const { results: rawRows } = await env.DB.prepare(
				`SELECT key, expires_at FROM cooldowns 
				 WHERE key LIKE 'room_activity_start:%' 
				    OR key LIKE 'room_activity_count:%'
				    OR key LIKE 'room_alert_cooldown:%'
				    OR key LIKE 'last_room_alert_to:%'`,
			).all();

			const startTrackers = {};
			const countTrackers = {};
			const roomCooldowns = [];
			const userCooldowns = [];

			for (const r of rawRows) {
				const key = r.key;
				const val = r.expires_at;

				if (key.startsWith('room_activity_start:')) {
					const rid = key.replace('room_activity_start:', '');
					startTrackers[rid] = val;
				} else if (key.startsWith('room_activity_count:')) {
					const rid = key.replace('room_activity_count:', '');
					countTrackers[rid] = val;
				} else if (key.startsWith('room_alert_cooldown:')) {
					const rid = key.replace('room_alert_cooldown:', '');
					roomCooldowns.push({ rid, expiresAt: val });
				} else if (key.startsWith('last_room_alert_to:')) {
					const uid = key.replace('last_room_alert_to:', '');
					userCooldowns.push({ uid, expiresAt: val });
				}
			}

			const formatRemaining = (ms) => {
				if (ms <= 0) return 'expired';
				const mins = Math.floor(ms / 60000);
				const secs = Math.floor((ms % 60000) / 1000);
				return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
			};

			const { ROOM_ACTIVITY_MIN_TIME_MS, ROOM_ACTIVITY_MIN_MSGS } = await import('../../config/constants.js');

			let txt = `📊 <b>ROOM ACTIVITY ALERTS AUDIT</b>\n\n`;

			// 1. ACTIVE ROLLING WINDOWS
			txt += `⏳ <b>Rolling Activity Trackers:</b>\n`;
			const activeRoomIds = Object.keys(startTrackers);

			if (activeRoomIds.length === 0) {
				txt += `└ <i>No rooms are currently building up activity windows.</i>\n\n`;
			} else {
				for (const rid of activeRoomIds) {
					const startTime = startTrackers[rid];
					const count = countTrackers[rid] || 0;
					const elapsed = now - startTime;

					const timePercent = Math.min(100, Math.round((elapsed / ROOM_ACTIVITY_MIN_TIME_MS) * 100));
					const msgPercent = Math.min(100, Math.round((count / ROOM_ACTIVITY_MIN_MSGS) * 100));

					const meta = await getRoom(env, rid);
					const roomName = meta ? meta.topic || rid : rid;

					txt += `• <b>${esc(roomName)}</b> (<code>${rid}</code>)\n`;
					txt += `  ├ Time elapsed: <b>${formatRemaining(elapsed)}</b> / 10m (${timePercent}%)\n`;
					txt += `  └ Messages counted: <b>${count}</b> / 10 msgs (${msgPercent}%)\n\n`;
				}
			}

			// 2. ACTIVE ROOM COOLDOWNS (Sinks blocked from notifying)
			txt += `🚫 <b>Recent Room Cooldowns (Sinks):</b>\n`;
			const activeRoomCDs = roomCooldowns.filter((rcd) => rcd.expiresAt > now);

			if (activeRoomCDs.length === 0) {
				txt += `└ <i>No active room-cooldown restrictions.</i>\n\n`;
			} else {
				for (const rcd of activeRoomCDs) {
					const meta = await getRoom(env, rcd.rid);
					const roomName = meta ? meta.topic || rcd.rid : rcd.rid;
					const left = rcd.expiresAt - now;

					txt += `├ <b>${esc(roomName)}</b> (<code>${rcd.rid}</code>) — blocked for <b>${formatRemaining(left)}</b>\n`;
				}
				txt += `└ Total blocked: <b>${activeRoomCDs.length} rooms</b>\n\n`;
			}

			// 3. RECENT NOTIFIED USERS
			txt += `🔔 <b>Notified Users (6h lock):</b>\n`;
			const activeUserCDs = userCooldowns.filter((ucd) => ucd.expiresAt > now);

			if (activeUserCDs.length === 0) {
				txt += `└ <i>No users are currently on notification cooldown.</i>\n\n`;
			} else {
				activeUserCDs.sort((a, b) => b.expiresAt - a.expiresAt);
				const slice = activeUserCDs.slice(0, 15);

				for (const ucd of slice) {
					const uData = await getUser(env, ucd.uid);
					const nick = uData ? (uData.profile?.nickname !== 'identity_anon' ? uData.profile.nickname : uData.tempName) : 'Unknown';
					const alias = uData ? uData.botId : ucd.uid;
					const left = ucd.expiresAt - now;

					txt += `├ <b>${esc(nick)}</b> (<code>${alias}</code>) — cooldown: <b>${formatRemaining(left)}</b>\n`;
				}
				if (activeUserCDs.length > 15) {
					txt += `└ ...and <b>${activeUserCDs.length - 15}</b> other users on cooldown.\n\n`;
				} else {
					txt += `└ Total on cooldown: <b>${activeUserCDs.length} users</b>\n\n`;
				}
			}

			txt += `🛠 <i>Developer Tools:</i>\n`;
			txt += `• <code>/admin roomactivity trigger [room_id]</code> — Forces a manual alert bypass to test broadcasts instantly.`;

			return sendMessageHTML(chatId, txt, token);
		}

		// src/handlers/admin/stats.js

		// ... inside handleStatsAdmin()

		case 'geo': {
			await sendMessageHTML(chatId, '🌍 <i>Compiling geographical and language distribution statistics...</i>', token);

			// 1. Fetch spoken languages statistics directly in 1 fast SQL query
			const { results: spokenRows } = await env.DB.prepare(
				`SELECT language_code, COUNT(*) as count 
				 FROM user_languages 
				 WHERE user_id NOT IN (SELECT user_id FROM banned_users)
				   AND user_id IN (SELECT id FROM users WHERE state != 'deactivated')
				 GROUP BY language_code 
				 ORDER BY count DESC`,
			).all();

			// 2. Fetch main location and app language columns in 1 fast SQL query
			const { results: usersRows } = await env.DB.prepare(
				`SELECT location, bot_lang 
				 FROM users 
				 WHERE state != 'deactivated' 
				   AND id NOT IN (SELECT user_id FROM banned_users)`,
			).all();

			const total = usersRows.length;
			const continents = {};
			const countries = {};
			const appLangs = {};
			let geocodedCount = 0;

			const { getCountryEmoji } = await import('../../lib/utils.js');
			const { SUPPORTED_LANGUAGES } = await import('../../config/geo.js');

			// Helper to map 2-letter lang code to readable name with flag
			const getLangLabel = (code) => {
				const found = SUPPORTED_LANGUAGES.find((l) => l.id === code);
				return found ? found.label : code.toUpperCase();
			};

			for (const row of usersRows) {
				// A. Process App Language (bot_lang)
				const bLang = row.bot_lang || 'en';
				appLangs[bLang] = (appLangs[bLang] || 0) + 1;

				// B. Process Country / Continent
				if (row.location) {
					try {
						const loc = JSON.parse(row.location);
						if (loc && loc.countryCode) {
							const cont = loc.continent || 'Unknown';
							const country = loc.country || 'Unknown';
							const code = loc.countryCode.toUpperCase();

							continents[cont] = (continents[cont] || 0) + 1;
							countries[code] = {
								name: country,
								flag: getCountryEmoji(code),
								count: (countries[code]?.count || 0) + 1,
							};
							geocodedCount++;
						}
					} catch (e) {}
				}
			}

			const pct = (val, over = total) => (over > 0 ? ((val / over) * 100).toFixed(1) : '0.0');

			let txt = `🌍 <b>GEOGRAPHIC & LINGUISTIC STATS</b>\n`;
			txt += `──────────────────────\n\n`;
			txt += `📊 <b>General Overview:</b>\n`;
			txt += `├ Total Active Users: <b>${total}</b>\n`;
			txt += `├ Location set: <b>${geocodedCount}</b> <i>(${pct(geocodedCount)}%)</i>\n`;
			txt += `└ Pending/Unset: <b>${total - geocodedCount}</b> <i>(${pct(total - geocodedCount)}%)</i>\n\n`;

			// 🧭 CONTINENTS
			txt += `🗺️ <b>Continental Breakdown:</b>\n`;
			if (geocodedCount === 0) {
				txt += `└ <i>No geocoded users yet.</i>\n\n`;
			} else {
				Object.entries(continents)
					.sort((a, b) => b[1] - a[1])
					.forEach(([cont, count]) => {
						txt += `├ ${cont}: <b>${count}</b> <i>(${pct(count, geocodedCount)}%)</i>\n`;
					});
				txt += `└ <i>Total location-verified.</i>\n\n`;

				// 🚩 COUNTRIES
				txt += `🚩 <b>Top Countries:</b>\n`;
				const topCountries = Object.values(countries)
					.sort((a, b) => b.count - a.count)
					.slice(0, 10);

				topCountries.forEach((c, i) => {
					const joint = i === topCountries.length - 1 ? '└' : '├';
					txt += `${joint} ${c.flag} ${c.name}: <b>${c.count}</b> <i>(${pct(c.count, geocodedCount)}%)</i>\n`;
				});
				txt += `\n`;
			}

			// 📱 APP LANGUAGE
			txt += `📱 <b>Bot Display Languages (Client):</b>\n`;
			const sortedAppLangs = Object.entries(appLangs)
				.sort((a, b) => b[1] - a[1])
				.slice(0, 10);

			sortedAppLangs.forEach(([code, count], i) => {
				const joint = i === sortedAppLangs.length - 1 ? '└' : '├';
				txt += `${joint} ${getLangLabel(code)}: <b>${count}</b> <i>(${pct(count)}%)</i>\n`;
			});
			txt += `\n`;

			// 🗣️ SPOKEN PROFILE LANGUAGES
			txt += `🗣️ <b>Spoken Profile Languages (Fluent):</b>\n`;
			if (!spokenRows || spokenRows.length === 0) {
				txt += `└ <i>No spoken languages specified yet.</i>\n`;
			} else {
				spokenRows.forEach((r, i) => {
					const joint = i === spokenRows.length - 1 ? '└' : '├';
					txt += `${joint} ${getLangLabel(r.language_code)}: <b>${r.count}</b> <i>(${pct(r.count)}%)</i>\n`;
				});
			}

			return sendMessageHTML(chatId, txt, token);
		}

		case 'liquidity': {
			await sendMessageHTML(chatId, '⏳ <i>Calculating liquidity statistics...</i>', token);

			const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
			const now = Date.now();
			const activeCoinsRows = await env.DB.prepare('SELECT coins FROM users WHERE last_action_ts > ?')
				.bind(now - SEVEN_DAYS)
				.all();
			const coinsList = (activeCoinsRows.results || []).map((r) => r.coins);

			let activeCoins = coinsList.reduce((sum, c) => sum + c, 0);

			const getMedian = (sorted) => {
				if (!sorted.length) return 0;
				const mid = Math.floor(sorted.length / 2);
				return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
			};

			const avgActiveCoins = coinsList.length ? activeCoins / coinsList.length : 0;
			const medianActiveCoins = getMedian([...coinsList].sort((a, b) => a - b));

			const totalUsersRow = await env.DB.prepare('SELECT COUNT(*) as count FROM users').first();
			const totalUsers = totalUsersRow ? totalUsersRow.count : 0;

			const estimatedTotalActiveLiquidity = Math.floor(avgActiveCoins * coinsList.length);

			let txt = `🏦 <b>Coin Liquidity & Distribution</b>\n\n`;
			txt += `🟢 <b>Active Economy (Last 7 Days)</b>\n`;
			txt += `├ Estimated Active Coins: <b>~${estimatedTotalActiveLiquidity.toLocaleString()} 🪙</b>\n`;
			txt += `├ Active User Average: <b>${Math.floor(avgActiveCoins)} 🪙</b>\n`;
			txt += `└ Active User Median: <b>${medianActiveCoins} 🪙</b> <i>(The Middle Class)</i>\n\n`;

			const date = new Date().toISOString().split('T')[0];
			const dailyFaucetRow = await env.DB.prepare("SELECT amount FROM economy_logs WHERE date = ? AND type = 'faucet'").bind(date).first();
			const dailySinkRow = await env.DB.prepare("SELECT amount FROM economy_logs WHERE date = ? AND type = 'sink'").bind(date).first();

			const dailyFaucet = dailyFaucetRow ? dailyFaucetRow.amount : 0;
			const dailySink = dailySinkRow ? dailySinkRow.amount : 0;
			const ratio = dailySink > 0 ? (dailyFaucet / dailySink).toFixed(2) : dailyFaucet > 0 ? '∞' : '0.00';

			txt += `📈 <b>Today's Market (24h)</b>\n`;
			txt += `├ Coins Printed: <b>${dailyFaucet} 🪙</b>\n`;
			txt += `├ Coins Destroyed: <b>${dailySink} 🪙</b>\n`;
			txt += `└ Faucet/Sink Ratio: <b>${ratio}:1</b> <i>(Target: ~1.2:1)</i>\n`;

			return sendMessageHTML(chatId, txt, token);
		}

		case 'leaderboard': {
			await sendMessageHTML(chatId, '⏳ <i>Generating leaderboards...</i>', token);

			const richestRows = await env.DB.prepare('SELECT id, coins FROM users ORDER BY coins DESC LIMIT 5').all();
			const highestKarmaRows = await env.DB.prepare(
				'SELECT id, rating_sum, rating_count FROM users WHERE rating_count >= 5 ORDER BY (rating_sum / rating_count) DESC LIMIT 5',
			).all();

			const getCleanName = (u) => {
				const hasRealNick = u.profile?.nickname && u.profile.nickname !== 'Anon' && u.profile.nickname !== 'identity_anon';
				return hasRealNick ? u.profile.nickname : u.tempName || 'Anon';
			};

			let txt = `🏆 <b>Leaderboards (Recent Users)</b>\n\n💰 <b>Richest Users:</b>\n`;
			for (let i = 0; i < (richestRows.results || []).length; i++) {
				const u = await getUser(env, richestRows.results[i].id);
				if (u) txt += `${i + 1}. ${esc(getCleanName(u))} - <b>${u.wallet.coins} 🪙</b>\n`;
			}

			txt += `\n⭐ <b>Highest Karma:</b>\n`;
			if ((highestKarmaRows.results || []).length === 0) {
				txt += `<i>No rated users found.</i>\n`;
			} else {
				for (let i = 0; i < (highestKarmaRows.results || []).length; i++) {
					const row = highestKarmaRows.results[i];
					const u = await getUser(env, row.id);
					if (u) {
						const karma = (row.rating_sum / row.rating_count).toFixed(1);
						txt += `${i + 1}. ${esc(getCleanName(u))} - <b>${karma} ⭐</b>\n`;
					}
				}
			}

			return sendMessageHTML(chatId, txt, token);
		}

		case 'gender': {
			await sendMessageHTML(chatId, '🧬 <i>Analyzing active supply and demand demographics...</i>', token);

			const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
			const cutoff = Date.now() - SEVEN_DAYS;

			// 🎯 FILTER: Query gender and vibe split for active non-guest users
			const statsRows = await env.DB.prepare(
				`SELECT gender, nsfw_enabled, COUNT(*) as count 
				 FROM users 
				 WHERE last_action_ts > ? AND account_status != ?
				 GROUP BY gender, nsfw_enabled`,
			)
				.bind(cutoff, 'guest')
				.all();

			// 🎯 FILTER: Count total active non-guest users
			const totalUsersRow = await env.DB.prepare('SELECT COUNT(*) as count FROM users WHERE last_action_ts > ? AND account_status != ?')
				.bind(cutoff, 'guest')
				.first();
			const total = totalUsersRow ? totalUsersRow.count : 1;

			// 🎯 FILTER: Calculate age metrics for active non-guest users
			const ageStatsRow = await env.DB.prepare(
				`SELECT 
					SUM(CASE WHEN CAST(age AS INTEGER) >= 13 AND CAST(age AS INTEGER) <= 17 THEN 1 ELSE 0 END) as teen,
					SUM(CASE WHEN CAST(age AS INTEGER) >= 18 AND CAST(age AS INTEGER) <= 24 THEN 1 ELSE 0 END) as young,
					SUM(CASE WHEN CAST(age AS INTEGER) >= 25 AND CAST(age AS INTEGER) <= 34 THEN 1 ELSE 0 END) as adult,
					SUM(CASE WHEN CAST(age AS INTEGER) >= 35 THEN 1 ELSE 0 END) as mature,
					SUM(CASE WHEN age IS NULL OR age = '?' THEN 1 ELSE 0 END) as unknown,
					SUM(CASE WHEN nsfw_enabled = 0 AND age != '?' AND age IS NOT NULL THEN CAST(age AS INTEGER) ELSE 0 END) as sfw_sum,
					SUM(CASE WHEN nsfw_enabled = 0 AND age != '?' AND age IS NOT NULL THEN 1 ELSE 0 END) as sfw_count,
					SUM(CASE WHEN nsfw_enabled = 1 AND age != '?' AND age IS NOT NULL THEN CAST(age AS INTEGER) ELSE 0 END) as nsfw_sum,
					SUM(CASE WHEN nsfw_enabled = 1 AND age != '?' AND age IS NOT NULL THEN 1 ELSE 0 END) as nsfw_count
				 FROM users
				 WHERE id != ? AND state != 'deactivated' AND last_action_ts > ? AND id NOT IN (SELECT user_id FROM bots)`,
			)
				.bind(totalUsersRow ? '0' : '0', cutoff) // Binds standard dummy and cutoff values
				.first();

			// 🎯 FILTER: Count total active NSFW non-guest users
			const nsfwTotalRow = await env.DB.prepare(
				'SELECT COUNT(*) as count FROM users WHERE last_action_ts > ? AND account_status != ? AND nsfw_enabled = 1',
			)
				.bind(cutoff, 'guest')
				.first();
			const totalNsfw = nsfwTotalRow ? nsfwTotalRow.count : 0;

			// Division safety handling for percentages
			const pct = (val, over = total) => (over > 0 ? ((val / over) * 100).toFixed(1) : '0.0');

			const avgSfwAge = ageStatsRow && ageStatsRow.sfw_count > 0 ? (ageStatsRow.sfw_sum / ageStatsRow.sfw_count).toFixed(1) : '—';
			const avgNsfwAge = ageStatsRow && ageStatsRow.nsfw_count > 0 ? (ageStatsRow.nsfw_sum / ageStatsRow.nsfw_count).toFixed(1) : '—';

			const totalKnownAge = ageStatsRow
				? (ageStatsRow.teen || 0) + (ageStatsRow.young || 0) + (ageStatsRow.adult || 0) + (ageStatsRow.mature || 0)
				: 0;

			let txt = `🚻 <b>ACTIVE DEMOGRAPHICS</b> (${total} active registered users)\n\n`;

			const nsfwPct = pct(totalNsfw);
			txt += `🔥 <b>Vibe Split:</b>\n`;
			txt += `├ 🔞 NSFW Users: <b>${nsfwPct}%</b> (${totalNsfw})\n`;
			txt += `└ 🟢 SFW Users: <b>${(100 - parseFloat(nsfwPct)).toFixed(1)}%</b> (${total - totalNsfw})\n`;
			txt += `<i>(Note: These two networks can NEVER match)</i>\n\n`;

			txt += `🎂 <b>Age Distribution & Safety:</b>\n`;
			if (totalKnownAge > 0 && ageStatsRow) {
				txt += `├ 🎒 Teens (13-17): <b>${pct(ageStatsRow.teen, totalKnownAge)}%</b> (${ageStatsRow.teen}) <i>[SFW Only]</i>\n`;
				txt += `├ 🎓 Young Adults (18-24): <b>${pct(ageStatsRow.young, totalKnownAge)}%</b> (${ageStatsRow.young})\n`;
				txt += `├ 👤 Adults (25-34): <b>${pct(ageStatsRow.adult, totalKnownAge)}%</b> (${ageStatsRow.adult})\n`;
				txt += `├ 🧭 Mature (35+): <b>${pct(ageStatsRow.mature, totalKnownAge)}%</b> (${ageStatsRow.mature})\n`;
				txt += `├ ❔ Anonymous/Unset: <b>${pct(ageStatsRow.unknown)}%</b> (${ageStatsRow.unknown})\n`;
				txt += `├ 🟢 Average SFW Age: <b>${avgSfwAge} yrs</b>\n`;
				txt += `└ 🔞 Average NSFW Age: <b>${avgNsfwAge} yrs</b>\n\n`;
			} else {
				txt += `└ <i>No active age records set yet.</i>\n\n`;
			}

			const genders = [
				{ id: 'm', label: 'Men 👨' },
				{ id: 'w', label: 'Women 👩' },
				{ id: 'd', label: 'Diverse 🌈' },
				{ id: 'a', label: 'Anon 👤' },
			];

			const genderCounts = { m: 0, w: 0, d: 0, a: 0 };
			const genderNsfw = { m: 0, w: 0, d: 0, a: 0 };

			for (const r of statsRows.results || []) {
				if (['m', 'w', 'd', 'a'].includes(r.gender)) {
					genderCounts[r.gender] = (genderCounts[r.gender] || 0) + r.count;
					if (r.nsfw_enabled === 1) {
						genderNsfw[r.gender] = r.count;
					}
				}
			}

			genders.forEach((g) => {
				const count = genderCounts[g.id] || 0;
				if (count === 0) return;

				const nsfwCount = genderNsfw[g.id] || 0;
				txt += `<b>${g.label}</b>: <b>${pct(count)}%</b> of active\n`;
				txt += `├ Vibe: ${pct(nsfwCount, count)}% are NSFW 🔞\n\n`;
			});

			return sendMessageHTML(chatId, txt, token);
		}

		case 'interests': {
			await sendMessageHTML(chatId, '📊 <i>Analyzing interest clusters...</i>', token);

			const resultsRow = await env.DB.prepare(
				`SELECT interest, COUNT(*) as count FROM user_interests GROUP BY interest ORDER BY count DESC`,
			).all();

			const totalUsersRow = await env.DB.prepare('SELECT COUNT(*) as count FROM users').first();
			const totalUsers = totalUsersRow ? totalUsersRow.count : 1;

			if (!resultsRow.results || resultsRow.results.length === 0) {
				return sendMessageHTML(chatId, '📭 No interests set in the database yet.', token);
			}

			const pct = (val, over) => ((val / over) * 100).toFixed(1);

			let txt = `❤️ <b>INTEREST DEEP DIVE</b>\n\n`;

			txt += `🏆 <b>System-Wide Popularity:</b>\n`;
			resultsRow.results.slice(0, 10).forEach((r) => {
				const label = t('en', `int_${r.interest}`).split(' ')[0];
				txt += `• ${label}: <b>${r.count}</b> users <i>(${pct(r.count, totalUsers)}%)</i>\n`;
			});

			return sendMessageHTML(chatId, txt, token);
		}

		case 'alerts': {
			await sendMessageHTML(chatId, '⏳ <i>Forensically compiling notification campaigns...</i>', token);

			const now = Date.now();
			const WINDOW = 4 * 60 * 60 * 1000;

			const recentCampaignsRows = await env.DB.prepare(
				`SELECT key, expires_at FROM cooldowns WHERE key LIKE 'last_alert:%' AND expires_at > ?`,
			)
				.bind(now - WINDOW)
				.all();

			const recentAlertsRows = await env.DB.prepare(
				`SELECT key, expires_at FROM cooldowns WHERE key LIKE 'last_alert_to:%' AND expires_at > ?`,
			)
				.bind(now - WINDOW)
				.all();

			const formatTime = (s) => (s < 60 ? `${s}s ago` : `${Math.floor(s / 60)}m ago`);

			let txt = `📢 <b>NOTIFICATION FORENSICS (Last 4h)</b>\n\n`;

			txt += `📤 <b>Active Campaigns (Searching Users):</b> ${recentCampaignsRows.results?.length || 0}\n`;
			if (!recentCampaignsRows.results || recentCampaignsRows.results.length === 0) {
				txt += `└ <i>No searchers ran alert campaigns recently.</i>\n\n`;
			} else {
				for (const row of recentCampaignsRows.results) {
					const uid = row.key.split(':')[1];
					const u = await getUser(env, uid);
					if (u) {
						const name =
							u.profile?.nickname !== 'Anon' && u.profile?.nickname !== 'identity_anon' ? u.profile.nickname : u.tempName || 'Anon';
						txt += `├ 📣 <b>${esc(name)}</b> (<code>${u.botId}</code>) — state: <code>${u.state}</code> (${formatTime(Math.floor((now - row.expires_at) / 1000))})\n`;
					}
				}
				txt += `└ <i>End of list.</i>\n\n`;
			}

			txt += `📥 <b>Pings Delivered (Idle/Lobby Users):</b> ${recentAlertsRows.results?.length || 0}\n`;
			if (!recentAlertsRows.results || recentAlertsRows.results.length === 0) {
				txt += `└ <i>No passive users were pinged recently.</i>\n`;
			} else {
				for (const row of recentAlertsRows.results) {
					const uid = row.key.split(':')[1];
					const u = await getUser(env, uid);
					if (u) {
						const name =
							u.profile?.nickname !== 'Anon' && u.profile?.nickname !== 'identity_anon' ? u.profile.nickname : u.tempName || 'Anon';
						const roomStr = u.state === 'in_group' ? ` [Room: ${u.groupId}]` : '';
						txt += `├ 🔔 <b>${esc(name)}</b> (<code>${u.botId}</code>) — state: <code>${u.state}</code>${roomStr} (${formatTime(Math.floor((now - row.expires_at) / 1000))})\n`;
					}
				}
				txt += `└ <i>End of list.</i>\n`;
			}

			return sendMessageHTML(chatId, txt, token);
		}

		case 'social': {
			await sendMessageHTML(chatId, '⏳ <i>Calculating social metrics...</i>', token);

			const friendsCountRow = await env.DB.prepare('SELECT COUNT(*) as count FROM friendships').first();
			const blocksCountRow = await env.DB.prepare('SELECT COUNT(*) as count FROM blocks').first();
			const totalUsersRow = await env.DB.prepare('SELECT COUNT(*) as count FROM users').first();

			const totalUsers = totalUsersRow ? totalUsersRow.count : 1;
			const totalFriends = friendsCountRow ? friendsCountRow.count : 0;
			const totalBlocks = blocksCountRow ? blocksCountRow.count : 0;

			const avgFriends = (totalFriends / totalUsers).toFixed(1);
			const avgBlocks = (totalBlocks / totalUsers).toFixed(1);

			let txt = `🦋 <b>Social Metrics (Averages)</b>\n\n`;
			txt += `👥 Avg Friends per User: <b>${avgFriends}</b>\n`;
			txt += `🚫 Avg Blocks per User: <b>${avgBlocks}</b>\n`;
			return sendMessageHTML(chatId, txt, token);
		}

		case 'badgestats': {
			await sendMessageHTML(chatId, '⏳ <i>Calculating badge statistics...</i>', token);

			const rows = await env.DB.prepare(
				`SELECT active_title, COUNT(*) as count FROM users GROUP BY active_title ORDER BY count DESC`,
			).all();

			const totalUsersRow = await env.DB.prepare('SELECT COUNT(*) as count FROM users').first();
			const totalUsers = totalUsersRow ? totalUsersRow.count : 1;

			let txt = `🏷️ <b>Active Titles / Badges</b>\n\n`;
			for (const r of rows.results || []) {
				const title = r.active_title ? t('en', r.active_title) : '👤 Member';
				const pct = ((r.count / totalUsers) * 100).toFixed(1);
				txt += `• ${title}: <b>${pct}%</b> (${r.count})\n`;
			}

			return sendMessageHTML(chatId, txt, token);
		}

		case 'activity': {
			await sendMessageHTML(chatId, '🛰 <b>Scanning Network Activity...</b>', token);

			const { PERMANENT_LOBBIES } = await import('../../config/lobbies.js');

			const totalUsersRow = await env.DB.prepare('SELECT COUNT(*) as count FROM users').first();
			const totalUsers = totalUsersRow ? totalUsersRow.count : 0;

			const searchingRow = await env.DB.prepare("SELECT COUNT(*) as count FROM users WHERE state = 'searching'").first();
			const totalSearching1v1 = searchingRow ? searchingRow.count : 0;

			const chattingRow = await env.DB.prepare(
				"SELECT COUNT(*) as count FROM users WHERE state = 'in_1v1' AND partner_id IS NOT NULL",
			).first();
			const totalChatting1v1 = chattingRow ? chattingRow.count : 0;

			const inGroupRow = await env.DB.prepare("SELECT COUNT(*) as count FROM users WHERE state = 'in_group'").first();
			const totalInRooms = inGroupRow ? inGroupRow.count : 0;

			const idleCount = Math.max(0, totalUsers - (totalSearching1v1 + totalChatting1v1 + totalInRooms));

			let lobbyStats = [];
			for (const lobby of PERMANENT_LOBBIES) {
				const roster = await getRoomRoster(env, lobby.id);
				if (roster.length > 0) {
					const name = t('en', lobby.name_key).replace('The ', '');
					lobbyStats.push(`• ${name}: <b>${roster.length}</b>`);
				}
			}

			const today = new Date().toISOString().split('T')[0];
			const m1v1 = await env.DB.prepare("SELECT amount FROM economy_logs WHERE date = ? AND type = 'msg_1v1'").bind(today).first();
			const mGrp = await env.DB.prepare("SELECT amount FROM economy_logs WHERE date = ? AND type = 'msg_grp'").bind(today).first();

			let txt = `🛰 <b>REAL-TIME RADAR</b>\n\n`;
			txt += `👥 <b>User Distribution:</b>\n`;
			txt += `├ 💤 Idle/Offline: <b>${idleCount}</b>\n`;
			txt += `├ 🔎 Searching 1v1: <b>${totalSearching1v1}</b>\n`;
			txt += `├ 🤝 Chatting 1v1: <b>${totalChatting1v1}</b> (${Math.floor(totalChatting1v1 / 2)} verified pairs)\n`;
			txt += `└ Town Halls / Rooms: <b>${totalInRooms}</b>\n\n`;
			if (lobbyStats.length > 0) {
				txt += `🏛️ <b>Lobby Population:</b>\n${lobbyStats.join('\n')}\n\n`;
			}
			txt += `📈 <b>Today's Traffic:</b>\n`;
			txt += `├ 1v1 Messages: <b>${m1v1 ? m1v1.amount : 0}</b>\n`;
			txt += `└ Group Messages: <b>${mGrp ? mGrp.amount : 0}</b>\n\n`;
			txt += `<i>Total Registered: ${totalUsers}</i>`;

			return sendMessageHTML(chatId, txt, token);
		}
	}
}
