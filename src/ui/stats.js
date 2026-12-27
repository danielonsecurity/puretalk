// src/ui/stats.js
import { t } from '../config/locales.js';
import { esc } from '../lib/utils.js';
import { sendMessageHTML, sendMenuOrEdit } from '../lib/telegram.js';
import { getUser, resolveIdentity } from '../lib/db.js';

function getVisualWidth(str) {
	let width = 0;
	for (const char of Array.from(str)) {
		const code = char.codePointAt(0);
		if (code > 0xffff || (code >= 0x2000 && code <= 0x32ff) || (code >= 0xfe00 && code <= 0xfe0f)) {
			width += 2;
		} else {
			width += 1;
		}
	}
	return width;
}

function pad(str, length, right = false) {
	str = String(str);
	const visualWidth = getVisualWidth(str);
	if (visualWidth >= length) return str;
	const diff = Math.max(0, length - visualWidth);
	const spacer = ' '.repeat(diff);
	return right ? str + spacer : spacer + str;
}

function fmtAmt(val) {
	const abs = Math.abs(val);
	if (val === 0) return '0';
	if (abs >= 10000) {
		const kVal = (abs / 1000).toFixed(0) + 'k';
		return val < 0 ? `-${kVal}` : `+${kVal}`;
	}
	return val >= 0 ? `+${abs}` : `-${abs}`;
}

function getFriendlyLabel(baseType, count) {
	const isMulti = count > 1;
	const countSuffix = isMulti ? ` (${count}x)` : '';

	switch (baseType) {
		case 'secretdm':
			return `💌 SecDM${countSuffix}`;
		case 'rating_reward':
			return `⭐ Rate${countSuffix}`;
		case 'blackjack':
			return `🃏 BJack${countSuffix}`;
		case 'poker':
			return `🎰 Poker${countSuffix}`;
		case 'bowling':
			return `🎳 Bowl${countSuffix}`;
		case 'slots':
			return `🎰 Slots${countSuffix}`;
		case 'dice':
			return `🎲 Dice${countSuffix}`;
		case 'darts':
			return `🎯 Darts${countSuffix}`;
		case 'hoops':
			return `🏀 Hoops${countSuffix}`;
		case 'goal':
			return `⚽ Soccer${countSuffix}`;
		case 'gift_coins':
			return `💸 Gift${countSuffix}`;
		case 'werewolf':
			return `🐺 Wolf${countSuffix}`;
		case 'masq':
			return `🎭 Mask${countSuffix}`;
		case 'streak':
			return `⏳ Streak${countSuffix}`;
		case 'bonus':
			return `🎁 Bonus${countSuffix}`;
		case 'match':
			return `🔎 Match${countSuffix}`;
		case 'referral':
			return `🔗 Ref${countSuffix}`;
		case 'shoutout':
			return `📢 Ad${countSuffix}`;
		case 'refund':
			return `🔄 Refund${countSuffix}`;
		case 'spin':
			return `🍾 Spin${countSuffix}`;
		case 'bet':
			return `🏆 Bet${countSuffix}`;
		case 'club':
			return `🏢 Club${countSuffix}`;
		default:
			if (baseType.includes('buy_gift_') || baseType.includes('gift_received_')) {
				return `🎁 Shop${countSuffix}`;
			}
			return `${baseType}${countSuffix}`;
	}
}

function getBaseType(type) {
	const t = type.toLowerCase();
	if (t.includes('secretdm')) return 'secretdm';
	if (t.includes('rating_reward')) return 'rating_reward';
	if (t.includes('blackjack')) return 'blackjack';
	if (t.includes('poker')) return 'poker';
	if (t.includes('slots')) return 'slots';
	if (t.includes('dice')) return 'dice';
	if (t.includes('darts')) return 'darts';
	if (t.includes('hoops')) return 'hoops';
	if (t.includes('goal')) return 'goal';
	if (t.includes('bowling')) return 'bowling';
	if (t.includes('werewolf')) return 'werewolf';
	if (t.includes('masq')) return 'masq';
	if (t.includes('streak')) return 'streak';
	if (
		t.includes('profile_bonus') ||
		t.includes('welcome_bonus') ||
		t.includes('admin_grant') ||
		t.includes('airdrop') ||
		t.includes('refill')
	)
		return 'bonus';
	if (t.includes('targeted_match') || t.includes('match')) return 'match';
	if (t.includes('referral')) return 'referral';
	if (t.includes('shoutout') || t.includes('bounty')) return 'shoutout';
	if (t.includes('refund') || t.includes('cashout') || t.includes('cancel')) return 'refund';
	if (t.includes('gift_coins')) return 'gift_coins';
	if (t.includes('buy_gift') || t.includes('gift_received')) return 'buy_gift';
	if (t.includes('spin')) return 'spin';
	if (t.includes('bet')) return 'bet';
	if (t.includes('club')) return 'club';
	return type;
}

// ============================================================
// 🎯 AGNOSTIC DATA MODELS
// ============================================================

export async function getPersonalStatsData(env, user, lang, timeWindow = 'lifetime', logPageIdx = 0) {
	let dateLimit = 0;
	let windowLabel = 'Last 90 Days 📅';

	if (timeWindow === '24h') {
		dateLimit = Date.now() - 24 * 60 * 60 * 1000;
		windowLabel = 'Last 24 Hours 📅';
	} else if (timeWindow === '7d') {
		dateLimit = Date.now() - 7 * 24 * 60 * 60 * 1000;
		windowLabel = 'Last 7 Days 📅';
	} else if (timeWindow === '30d') {
		dateLimit = Date.now() - 30 * 24 * 60 * 60 * 1000;
		windowLabel = 'Last 30 Days 📅';
	}

	const { results } = await env.DB.prepare(
		'SELECT amount, type, created_at FROM user_transactions WHERE user_id = ? ORDER BY created_at DESC',
	)
		.bind(user.id)
		.all();

	const allRows = results || [];

	let runningBalance = user.wallet?.coins || 0;
	const balanceAfter = [];
	const balanceBefore = [];

	for (let i = 0; i < allRows.length; i++) {
		balanceAfter[i] = runningBalance;
		runningBalance = runningBalance - allRows[i].amount;
		balanceBefore[i] = runningBalance;
	}

	const compressedRows = [];
	let i = 0;

	while (i < allRows.length) {
		const current = allRows[i];
		const currentDateStr = new Date(current.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });

		const currentBaseType = getBaseType(current.type || '');
		const isMinus = current.amount < 0;

		let j = i + 1;
		let totalAmount = current.amount;
		let count = 1;
		let newestTs = current.created_at;

		while (j < allRows.length) {
			const next = allRows[j];
			const nextDateStr = new Date(next.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
			const nextBaseType = getBaseType(next.type || '');
			const nextIsMinus = next.amount < 0;

			if (currentDateStr === nextDateStr && currentBaseType === nextBaseType && isMinus === nextIsMinus) {
				totalAmount += next.amount;
				count++;
				j++;
			} else {
				break;
			}
		}

		compressedRows.push({
			amount: totalAmount,
			type: current.type,
			baseType: currentBaseType,
			created_at: newestTs,
			count,
			startIndex: i,
			endIndex: j - 1,
		});

		i = j;
	}

	const filteredCompressedIndices = [];
	for (let k = 0; k < compressedRows.length; k++) {
		if (dateLimit === 0 || compressedRows[k].created_at > dateLimit) {
			filteredCompressedIndices.push(k);
		}
	}

	const categories = {
		blackjack: { label: '🃏 BJack', spent: 0, earned: 0 },
		poker: { label: '🎰 Poker', spent: 0, earned: 0 },
		bowling: { label: '🎳 Bowl', spent: 0, earned: 0 },
		slots: { label: '🎰 Slots', spent: 0, earned: 0 },
		dice: { label: '🎲 Dice', spent: 0, earned: 0 },
		darts: { label: '🎯 Darts', spent: 0, earned: 0 },
		hoops: { label: '🏀 Hoops', spent: 0, earned: 0 },
		goal: { label: '⚽ Soccer', spent: 0, earned: 0 },
		spin: { label: '🍾 Spin', spent: 0, earned: 0 },
		bet: { label: '🏆 Bet', spent: 0, earned: 0 },
		club: { label: '🏢 Club', spent: 0, earned: 0 },
		secretdm: { label: '💌 SecDM', spent: 0, earned: 0 },
		rating_reward: { label: '⭐ Rate', spent: 0, earned: 0 },
		gift_coins: { label: '💸 Gift', spent: 0, earned: 0 },
		buy_gift: { label: '🎁 Shop', spent: 0, earned: 0 },
		werewolf: { label: '🐺 Wolf', spent: 0, earned: 0 },
		masq: { label: '🎭 Mask', spent: 0, earned: 0 },
		streak: { label: '⏳ Streak', spent: 0, earned: 0 },
		bonus: { label: '🎁 Bonus', spent: 0, earned: 0 },
		match: { label: '🔎 Match', spent: 0, earned: 0 },
		referral: { label: '🔗 Ref', spent: 0, earned: 0 },
		shoutout: { label: '📢 Ad', spent: 0, earned: 0 },
		refund: { label: '🔄 Refund', spent: 0, earned: 0 },
		other: { label: '🪙 Other', spent: 0, earned: 0 },
	};

	filteredCompressedIndices.forEach((idx) => {
		const tx = compressedRows[idx];
		const amt = tx.amount;
		const type = tx.baseType;

		let catKey = 'other';
		if (categories[type]) {
			catKey = type;
		} else if (type.includes('buy_gift_') || type.includes('gift_received_')) {
			catKey = 'buy_gift';
		}

		if (amt < 0) {
			categories[catKey].spent += Math.abs(amt);
		} else {
			categories[catKey].earned += amt;
		}
	});

	const sortedCategories = Object.entries(categories)
		.map(([key, c]) => ({ ...c, key, net: c.earned - c.spent, volume: c.earned + c.spent }))
		.filter((c) => c.spent > 0 || c.earned > 0)
		.sort((a, b) => {
			if (a.key === 'other') return 1;
			if (b.key === 'other') return -1;
			return b.net - a.net;
		});

	const logPageSize = 8;
	const totalLogPages = Math.ceil(filteredCompressedIndices.length / logPageSize) || 1;
	const currentPageIdx = Math.max(0, Math.min(logPageIdx, totalLogPages - 1));

	const pageStartIdx = currentPageIdx * logPageSize;
	const pageEndIdx = Math.min(filteredCompressedIndices.length, (currentPageIdx + 1) * logPageSize);
	const pageCompressedIndices = filteredCompressedIndices.slice(pageStartIdx, pageEndIdx);

	const compiledLogs = pageCompressedIndices.map((idx) => {
		const tx = compressedRows[idx];
		return {
			ts: tx.created_at,
			amount: tx.amount,
			label: getFriendlyLabel(tx.baseType, tx.count),
		};
	});

	let pageStartBalance = 0;
	let pageEndBalance = 0;
	if (pageCompressedIndices.length > 0) {
		const oldestIdxOfPage = pageCompressedIndices[pageCompressedIndices.length - 1];
		const newestIdxOfPage = pageCompressedIndices[0];
		const oldestItemOfPage = compressedRows[oldestIdxOfPage];
		const newestItemOfPage = compressedRows[newestIdxOfPage];

		pageStartBalance = balanceBefore[oldestItemOfPage.endIndex];
		pageEndBalance = balanceAfter[newestItemOfPage.startIndex];
	}

	return {
		windowLabel,
		balance: user.wallet?.coins || 0,
		categories: sortedCategories,
		logs: compiledLogs,
		pageStartBalance,
		pageEndBalance,
		currentPageIdx,
		totalLogPages,
		timeWindow,
	};
}

export async function getGlobalLeaderboardData(env, user, lang) {
	const { results } = await env.DB.prepare(
		`SELECT id, nickname, temp_name, coins, active_title FROM users
		 WHERE state != 'deactivated'
		   AND is_admin = 0
		   AND id NOT IN (SELECT user_id FROM banned_users)
		 ORDER BY coins DESC
		 LIMIT 10`,
	).all();

	const now = Date.now();
	const contestEndRow = await env.DB.prepare("SELECT expires_at FROM cooldowns WHERE key = 'sys:referral_contest_end'").first();
	const contestEnd = contestEndRow ? Number(contestEndRow.expires_at) : 0;
	const contestStartRow = await env.DB.prepare("SELECT expires_at FROM cooldowns WHERE key = 'sys:referral_contest_start'").first();
	const contestStart = contestStartRow ? Number(contestStartRow.expires_at) : 0;

	let contest = null;
	if (contestStart > 0) {
		const endLimit = contestEnd > 0 ? contestEnd : now;

		// 🎯 FIXED: Join identities table first to resolve Telegram IDs to UUIDs [1]
		const { results: refResults } = await env.DB.prepare(
			`SELECT
				ut.user_id,
				COUNT(*) as total_count,
				SUM(CASE
					WHEN ut.type LIKE 'referral_reward_manual_%' THEN 1
					WHEN u.state != 'deactivated' AND u.id NOT IN (SELECT user_id FROM banned_users) THEN 1
					ELSE 0
				END) as active_count
			 FROM user_transactions ut
			 LEFT JOIN identities i ON SUBSTR(ut.type, 17) = i.telegram_id
			 LEFT JOIN users u ON i.id = u.id
			 WHERE ut.type LIKE 'referral_reward_%'
			   AND ut.created_at >= ?
			   AND ut.created_at <= ?
			 GROUP BY ut.user_id
			 ORDER BY total_count DESC
			 LIMIT 10`,
		)
			.bind(contestStart, endLimit)
			.all();

		const standList = [];
		for (let i = 0; i < 10; i++) {
			const r = refResults ? refResults[i] : null;
			if (r) {
				const inviter = await getUser(env, r.user_id);
				if (inviter) {
					const hasRealNick =
						inviter.profile?.nickname && inviter.profile.nickname !== 'identity_anon' && inviter.profile.nickname !== 'Anon';
					const name = hasRealNick ? inviter.profile.nickname : inviter.tempName || 'Anon';

					const { getBadge } = await import('../core/user.js');
					const badge = getBadge(inviter);

					standList.push({
						name,
						badge,
						totalCount: r.total_count,
						activeCount: r.active_count,
					});
				} else {
					standList.push(null);
				}
			} else {
				standList.push(null);
			}
		}

		let timerStr = '';
		if (contestEnd > now) {
			const diffMs = contestEnd - now;
			const days = Math.floor(diffMs / (24 * 60 * 60 * 1000));
			const hours = Math.floor((diffMs % (24 * 60 * 60 * 1000)) / (60 * 60 * 1000));
			const minutes = Math.floor((diffMs % (60 * 60 * 1000)) / (60 * 1000));
			timerStr = `${days}d ${hours}h ${minutes}m`;
		}

		contest = {
			isLive: contestEnd > now,
			timerStr,
			standings: standList,
		};
	}

	const { getBadge } = await import('../core/user.js');
	const richestList = results.map((row) => {
		const hasRealNick = row.nickname && row.nickname !== 'identity_anon' && row.nickname !== 'Anon';
		const name = hasRealNick ? row.nickname : row.temp_name || 'Anon';
		const badge = getBadge({ activeTitle: row.active_title, isAdmin: false, isMod: false });

		return {
			name,
			badge,
			coins: row.coins,
		};
	});

	// The people who say hi to newcomers most (src/core/greeters.js).
	const { results: greeterRows } = await env.DB.prepare(
		`SELECT nickname, temp_name, greets, active_title FROM users
		 WHERE greets > 0 AND state != 'deactivated' AND id NOT IN (SELECT user_id FROM banned_users)
		 ORDER BY greets DESC LIMIT 5`,
	).all();
	const welcomers = (greeterRows || []).map((row) => ({
		name: row.nickname && row.nickname !== 'identity_anon' && row.nickname !== 'Anon' ? row.nickname : row.temp_name || 'Anon',
		badge: getBadge({ activeTitle: row.active_title, isAdmin: false, isMod: false }),
		greets: row.greets,
	}));

	return {
		contest,
		richest: richestList,
		welcomers,
	};
}

// ============================================================
// 📢 TELEGRAM ADAPTER RENDERERS
// ============================================================

export async function renderPersonalStatsForTelegram(chatId, token, statsData, lang) {
	let tableLines = [];
	tableLines.push('┌────────────┬───────┬───────┬───────┐');

	const headerLabel = pad('Activity', 10, true);
	const headerOut = pad('Out', 5);
	const headerIn = pad('In', 5);
	const headerNet = pad('Net', 5);
	tableLines.push(`│ ${headerLabel} │ ${headerOut} │ ${headerIn} │ ${headerNet} │`);
	tableLines.push('├────────────┼───────┼───────┼───────┤');

	let totalSpent = 0;
	let totalEarned = 0;
	let totalNet = 0;

	statsData.categories.forEach((c) => {
		totalSpent += c.spent;
		totalEarned += c.earned;
		totalNet += c.net;

		const labelStr = pad(c.label, 10, true);
		const spentStr = pad(c.spent > 0 ? fmtAmt(-c.spent) : '0', 5);
		const earnedStr = pad(c.earned > 0 ? fmtAmt(c.earned) : '0', 5);
		const netStr = pad(fmtAmt(c.net), 5);

		tableLines.push(`│ ${labelStr} │ ${spentStr} │ ${earnedStr} │ ${netStr} │`);
	});

	if (statsData.categories.length === 0) {
		tableLines.push('│ No transactions recorded.          │');
	} else {
		tableLines.push('├────────────┼───────┼───────┼───────┤');
		const totalLabel = pad('Total', 10, true);
		const totalSpentStr = pad(totalSpent > 0 ? fmtAmt(-totalSpent) : '0', 5);
		const totalEarnedStr = pad(totalEarned > 0 ? fmtAmt(totalEarned) : '0', 5);
		const totalNetStr = pad(fmtAmt(totalNet), 5);
		tableLines.push(`│ ${totalLabel} │ ${totalSpentStr} │ ${totalEarnedStr} │ ${totalNetStr} │`);
	}

	tableLines.push('└────────────┴───────┴───────┴───────┘');

	let logsLines = [];
	statsData.logs.forEach((log) => {
		const dateStr = new Date(log.ts).toLocaleString('en-GB', {
			hour: '2-digit',
			minute: '2-digit',
			day: '2-digit',
			month: 'short',
		});
		const sign = log.amount >= 0 ? '➕' : '➖';
		const amtStr = log.amount >= 0 ? `+${log.amount}` : `${log.amount}`;
		logsLines.push(`• <code>${dateStr}</code> ${sign} <b>${amtStr} 🪙</b> — <i>${log.label}</i>`);
	});

	let txtMsg1 = `💰 <b>YOUR WALLET & LEDGER:</b> <u>${statsData.windowLabel}</u>\n`;
	txtMsg1 += `──────────────────────\n`;
	txtMsg1 += `Total Balance: <b>${statsData.balance} 🪙</b>\n\n`;
	txtMsg1 += `📊 <b>Grouped Category Balances:</b>\n`;
	txtMsg1 += `<code>${tableLines.join('\n')}</code>`;

	let txtMsg2 = `📜 <b>TRANSACTION LEDGER (Page ${statsData.currentPageIdx + 1} of ${statsData.totalLogPages}):</b>\n`;
	txtMsg2 += `💰 Start: <b>${statsData.pageStartBalance} 🪙</b> ➡️ End: <b>${statsData.pageEndBalance} 🪙</b>\n`;
	txtMsg2 += `──────────────────────\n`;
	if (logsLines.length === 0) {
		txtMsg2 += `<i>No transactions recorded in this date window.</i>`;
	} else {
		txtMsg2 += logsLines.join('\n');
	}

	const buttonsMsg1 = [
		[
			{ text: statsData.timeWindow === '24h' ? '● 24h' : '24h', callback_data: `stats_toggle_24h` },
			{ text: statsData.timeWindow === '7d' ? '● 7d' : '7d', callback_data: `stats_toggle_7d` },
			{ text: statsData.timeWindow === '30d' ? '● 30d' : '30d', callback_data: `stats_toggle_30d` },
			{ text: statsData.timeWindow === 'lifetime' ? '● Lifetime' : 'Lifetime', callback_data: `stats_toggle_lifetime` },
		],
		[{ text: '⬅️ Back to Shop', callback_data: 'view_shop' }],
	];

	const buttonsMsg2 = [];
	const scrollRow = [];
	if (statsData.currentPageIdx > 0) {
		scrollRow.push({ text: '⬅️ Newer', callback_data: `stats_logpage_${statsData.timeWindow}_${statsData.currentPageIdx - 1}` });
	}
	if (statsData.currentPageIdx < statsData.totalLogPages - 1) {
		scrollRow.push({ text: 'Older ➡️', callback_data: `stats_logpage_${statsData.timeWindow}_${statsData.currentPageIdx + 1}` });
	}
	if (scrollRow.length > 0) {
		buttonsMsg2.push(scrollRow);
	}

	const env = globalThis.env;
	const { getKV, putKV } = await import('../lib/db.js');
	const savedMsg1Id = await getKV(env, `wallet_msg1:${chatId}`, null);
	const savedMsg2Id = await getKV(env, `wallet_msg2:${chatId}`, null);

	const { tg } = await import('../lib/telegram.js');

	let resMsg1;
	if (savedMsg1Id) {
		resMsg1 = await tg(
			'editMessageText',
			{
				chat_id: chatId,
				message_id: Number(savedMsg1Id),
				text: txtMsg1,
				parse_mode: 'HTML',
				reply_markup: { inline_keyboard: buttonsMsg1 },
			},
			token,
		).catch(() => {});
	} else {
		resMsg1 = await sendMessageHTML(chatId, txtMsg1, token, { reply_markup: { inline_keyboard: buttonsMsg1 } });
		if (resMsg1?.result?.message_id) {
			await putKV(env, `wallet_msg1:${chatId}`, resMsg1.result.message_id.toString());
		}
	}

	if (savedMsg2Id) {
		await tg(
			'editMessageText',
			{
				chat_id: chatId,
				message_id: Number(savedMsg2Id),
				text: txtMsg2,
				parse_mode: 'HTML',
				reply_markup: { inline_keyboard: buttonsMsg2 },
			},
			token,
		).catch(() => {});
	} else {
		const resMsg2 = await sendMessageHTML(chatId, txtMsg2, token, { reply_markup: { inline_keyboard: buttonsMsg2 } });
		if (resMsg2?.result?.message_id) {
			await putKV(env, `wallet_msg2:${chatId}`, resMsg2.result.message_id.toString());
		}
	}

	return resMsg1;
}

export async function renderGlobalLeaderboardForTelegram(chatId, token, leadData, lang, msgId = null) {
	let contestTxt = '';
	if (leadData.contest) {
		const c = leadData.contest;
		if (c.isLive) {
			contestTxt = `🔥 <b>REFERRAL CHAMPION CONTEST</b>\n`;
			contestTxt += `⏳ Time Left: <b>${c.timerStr}</b>\n`;
			contestTxt += `🎁 Grand Prize: <b>350 Telegram Stars 💎</b>\n`;
		} else {
			contestTxt = `🏆 <b>REFERRAL CHAMPIONS LEADERBOARD</b>\n`;
			contestTxt += `✨ <i>Active Standings (Ongoing)</i>\n`;
		}
		contestTxt += `──────────────────────\n`;

		c.standings.forEach((r, i) => {
			const medal = ['🥇', '🥈', '🥉'][i] || `<b>${i + 1}.</b>`;
			if (r) {
				const badgeEmoji = t(lang, r.badge);
				contestTxt += `${medal} ${badgeEmoji} <b>${esc(r.name)}</b> — <b>${r.totalCount} recruits</b> <i>(${r.activeCount} active)</i>\n`;
			} else {
				contestTxt += `${medal} 👤 <i>[Empty Slot]</i> — 0 recruits (0 active)\n`;
			}
		});
		contestTxt += `──────────────────────\n\n`;
	}

	let txt = `🏆 <b>PURETALK RICHEST LEADERBOARD</b>\n`;
	txt += `──────────────────────\n\n`;

	leadData.richest.forEach((row, i) => {
		const badgeEmoji = t(lang, row.badge);
		const medal = ['🥇', '🥈', '🥉'][i] || `<b>${i + 1}.</b>`;
		txt += `${medal} ${badgeEmoji} <b>${esc(row.name)}</b> — <b>${row.coins} 🪙</b>\n`;
	});

	if (leadData.welcomers?.length) {
		txt += `\n${t(lang, 'leaderboard_welcomers_title')}\n`;
		leadData.welcomers.forEach((row, i) => {
			const medal = ['🥇', '🥈', '🥉'][i] || `<b>${i + 1}.</b>`;
			txt += `${medal} ${t(lang, row.badge)} <b>${esc(row.name)}</b> — <b>${row.greets}</b> 👋\n`;
		});
	}

	txt += `\n<i>Spend your coins on custom titles or send valuable gifts to increase your reputation!</i>`;

	const finalTxt = contestTxt + txt;

	const { sendMenuOrEdit } = await import('../lib/telegram.js');
	const buttons = [[{ text: t(lang, 'btn_back_main'), callback_data: 'back_main' }]];

	return sendMenuOrEdit(chatId, finalTxt, buttons, token, msgId, 'HTML');
}

// ============================================================
// 📢 PRESERVED ENTRY-APIS (TELEGRAM EXPORTS)
// ============================================================

export async function sendPersonalStats(chatId, user, env, token, msgId = null, timeWindow = 'lifetime', logPageIdx = 0) {
	const lang = user.profile?.botLang || 'en';
	const data = await getPersonalStatsData(env, user, lang, timeWindow, logPageIdx);
	return await renderPersonalStatsForTelegram(chatId, token, data, lang);
}

export async function sendGlobalLeaderboard(chatId, user, env, token, msgId = null) {
	const lang = user.profile?.botLang || 'en';
	const data = await getGlobalLeaderboardData(env, user, lang);
	return await renderGlobalLeaderboardForTelegram(chatId, token, data, lang, msgId);
}
