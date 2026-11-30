// src/core/betting.js

import {
	getActiveBetEvent,
	getUserBetsForEvent,
	recordUserBet,
	updateBetEventStatus,
	deleteBetEventRecords,
	getUser,
	saveUser,
	logTransaction,
	trackEconomy,
	getRoomRoster,
} from '../lib/db.js';
import { sendMessageHTML, sendMenu } from '../lib/telegram.js';
import { t } from '../config/locales.js';
import { esc } from '../lib/utils.js';

const HOUSE_RAKE_PCT = 0.05; // Balanced 5% house rake

export async function renderBetPoolDashboard(env, roomId, lang) {
	const event = await getActiveBetEvent(env.DB, roomId);
	if (!event) return null;

	const bets = await getUserBetsForEvent(env.DB, event.id);

	const optionBreakdowns = event.options.map((opt, idx) => {
		const optBets = bets.filter((b) => b.option_index === idx);
		const optTotal = optBets.reduce((sum, b) => sum + b.amount, 0);
		return {
			name: opt,
			total: optTotal,
			count: optBets.length,
		};
	});

	let txt = `📊 <b>Active Vault Betting Pool</b>\n`;
	txt += `──────────────────────\n`;
	txt += `🏆 <b>Match/Event:</b> <b>${esc(event.title)}</b>\n`;
	txt += `💰 Total Pool: <b>${event.totalPool} 🪙</b>\n`;
	txt += `📍 Status: <code>${event.status.toUpperCase()}</code>\n`;
	txt += `──────────────────────\n\n`;
	txt += `👥 <b>Current Bets Breakdown:</b>\n`;

	optionBreakdowns.forEach((opt, idx) => {
		txt += `${idx + 1}. <b>${esc(opt.name)}</b> — Total: <code>${opt.total} 🪙</code> (👥 ${opt.count} wagers)\n`;
	});

	return { text: txt, event };
}

export async function resolveBettingPool(env, roomId, winningOptionIdx, token) {
	const event = await getActiveBetEvent(env.DB, roomId);
	if (!event) return;

	const bets = await getUserBetsForEvent(env.DB, event.id);
	const winningBets = bets.filter((b) => b.option_index === winningOptionIdx);
	const winningOptionName = event.options[winningOptionIdx] || 'Unknown';

	const totalWinningWagers = winningBets.reduce((sum, b) => sum + b.amount, 0);
	const totalRake = Math.floor(event.totalPool * HOUSE_RAKE_PCT);
	const netPool = event.totalPool - totalRake;

	const roster = await getRoomRoster(env, roomId);
	const userIds = roster.map((r) => r.split('|')[0]);

	const isClub = roomId.startsWith('club_');
	let rakeRecipientLabel = 'House fee';

	// 🏢 VAULT FEE REDIRECTION: If inside a club, deposit the 5% rake directly into the company balance [3]
	if (isClub && totalRake > 0) {
		const { getClub, saveClub } = await import('../lib/db.js');
		const club = await getClub(env.DB, roomId);
		if (club) {
			club.balance = (club.balance || 0) + totalRake;
			await saveClub(env.DB, club);
			rakeRecipientLabel = `🏢 ${club.title} company fee`;

			// Record the ledger transaction for the owner
			await logTransaction(env, club.ownerId, totalRake, `club_bet_rake_deposit:${event.id}`, roomId);
		}
	}

	let announcement = `📊 <b>BETTING POOL RESOLVED!</b>\n\n`;
	announcement += `🏆 Winning Outcome: <b>${esc(winningOptionName)}</b>\n`;
	announcement += `💰 Total Vault Pool: <b>${event.totalPool} 🪙</b> (${rakeRecipientLabel}: -${totalRake} 🪙)\n\n`;

	if (winningBets.length > 0) {
		// Calculate Dynamic Decimal Odds (Payout ratio per 1 coin wagered)
		const decimalOdds = (netPool / totalWinningWagers).toFixed(2);
		announcement += `📈 <b>Final Odds for ${esc(winningOptionName)}:</b> <code>${decimalOdds}x</code>\n\n`;

		let winnerDetails = `🎉 <b>Winning Payouts:</b>\n`;

		for (const wb of winningBets) {
			const winnerId = wb.user_id;

			// 🎯 Pari-Mutuel Proportional Distribution Formula
			const sharePct = wb.amount / totalWinningWagers;
			const payout = Math.floor(sharePct * netPool); // Safe floor division
			const profit = payout - wb.amount;

			let wUser = await getUser(env, winnerId);
			if (wUser) {
				wUser.wallet.coins = (wUser.wallet.coins || 0) + payout;
				await saveUser(env, winnerId, wUser);
				await logTransaction(env, winnerId, payout, `bet_payout_${event.id}`, roomId);
				await trackEconomy(env, payout, 'faucet');

				const name = wUser.profile?.nickname !== 'identity_anon' ? wUser.profile?.nickname : wUser.tempName;
				winnerDetails += `• <b>${esc(name)}</b> won <b>+${payout} 🪙</b> (Profit: <b>+${profit} 🪙</b> on a ${wb.amount} 🪙 bet)\n`;
			}
		}

		if (totalRake > 0) {
			if (isClub) {
				// Rake goes to the club balance (retained in the circulating economy) [3]
				// No trackEconomy sink calls needed for now!
			} else {
				// Rake is destroyed (withdrawn from circulation)
				await trackEconomy(env, totalRake, 'sink');
				await trackEconomy(env, totalRake, 'econ_spend_bet_rake');
			}
		}

		announcement += winnerDetails;
	} else {
		// No correct guesses -> Refund original wagers to all participants
		announcement += `⚠️ <b>No Winners:</b> No one bet on the correct outcome! All wagers have been fully refunded to player wallets.\n`;

		for (const b of bets) {
			let u = await getUser(env, b.user_id);
			if (u) {
				u.wallet.coins = (u.wallet.coins || 0) + b.amount;
				await saveUser(env, b.user_id, u);
				await logTransaction(env, b.user_id, b.amount, `bet_refund_${event.id}`, roomId);
			}
		}
	}

	// Delete completed records to keep D1 clean
	await deleteBetEventRecords(env.DB, event.id);

	// 🛡️ NOTIFICATION COOLDOWN FIX: Merge room roster AND bettor list, then deduplicate [3]
	const recipientIds = new Set([...userIds, ...bets.map((b) => b.user_id.toString())]);

	for (const uid of recipientIds) {
		if (uid.startsWith('house_seed_money_')) continue; // Skip house dummy accounts [3]
		await sendMessageHTML(uid, announcement, token).catch(() => {});
	}
}

export async function cancelBettingPool(env, roomId, token) {
	const event = await getActiveBetEvent(env.DB, roomId);
	if (!event) return;

	const bets = await getUserBetsForEvent(env.DB, event.id);
	const roster = await getRoomRoster(env, roomId);
	const userIds = roster.map((r) => r.split('|')[0]);

	// Refund everyone
	for (const b of bets) {
		let u = await getUser(env, b.user_id);
		if (u) {
			u.wallet.coins = (u.wallet.coins || 0) + b.amount;
			await saveUser(env, b.user_id, u);
			await logTransaction(env, b.user_id, b.amount, `bet_refund_${event.id}`, roomId);
		}
	}

	await deleteBetEventRecords(env.DB, event.id);

	const cancelNotice = `❌ <b>BETTING POOL CANCELLED:</b>\n\nThe active betting pool has been cancelled by the host. All placed wagers have been fully refunded to player wallets.`;
	for (const uid of userIds) {
		await sendMessageHTML(uid, cancelNotice, token).catch(() => {});
	}
}
