// src/ui/arcade.js
import { t } from '../config/locales.js';
import { sendMenuOrEdit, sendMessageHTML } from '../lib/telegram.js';
import { resolveIdentity } from '../lib/db.js';

// ============================================================
// 🎯 AGNOSTIC DATA MODELS
// ============================================================

export async function getArcadeMenuData(env, user, lang) {
	const { ARCADE_GAMES } = await import('../config/constants.js');
	const multiplier = user.arcadeMultiplier || 1;

	// Fetch current King of the Arcade
	const date = new Date().toISOString().split('T')[0];
	const kingRow = await env.DB.prepare('SELECT name, win FROM arcade_kings WHERE date = ? LIMIT 1').bind(date).first();
	const king = kingRow ? { name: kingRow.name, win: kingRow.win } : null;

	const { getLobbyRule } = await import('../config/lobbies.js');
	const allowSingle = user.groupId ? getLobbyRule(user.groupId, 'allowSingleplayer') : true;
	const allowMulti = user.groupId ? getLobbyRule(user.groupId, 'allowMultiplayer') : true;

	if (!allowSingle && !allowMulti) {
		return { disabled: true };
	}

	// Calculate and check daily safety limits
	let safetyGuard = null;
	if (allowSingle) {
		const { getDailyNetLoss, getDynamicAllowedLoss } = await import('../lib/db.js');
		// 🎯 FIXED: Always query daily net loss using your secure System UUID
		const netLoss = await getDailyNetLoss(env.DB, user.id);
		const userCoins = user.wallet.coins || 0;
		const isPremium = user.wallet?.isPremium || false;
		const allowedLossToday = getDynamicAllowedLoss(userCoins, isPremium);

		const now = new Date();
		const utcMidnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0));
		const diffMs = utcMidnight.getTime() - now.getTime();
		const hours = Math.floor(diffMs / 3600000);
		const minutes = Math.floor((diffMs % 3600000) / 60000);
		const resetTimeStr = `${hours}h ${minutes}m`;

		safetyGuard = {
			blocked: userCoins < 100 && !isPremium,
			allowedLossToday,
			netLoss,
			remainingAllowance: allowedLossToday === Infinity ? Infinity : Math.max(0, allowedLossToday - netLoss),
			resetTimeStr,
			isPremium,
		};
	}

	const singleGames = [];
	if (allowSingle) {
		Object.values(ARCADE_GAMES).forEach((g) => {
			const maxPrize = Math.max(...Object.values(g.payouts)) * multiplier;
			const localizedName = t(lang, g.name) === g.name ? g.id.toUpperCase() : t(lang, g.name);
			const emoji = t(lang, `icon_${g.id}`) === `icon_${g.id}` ? '🃏' : t(lang, `icon_${g.id}`);
			singleGames.push({
				id: g.id,
				name: localizedName,
				cost: g.cost * multiplier,
				max: maxPrize,
				emoji,
			});
		});
	}

	let multiplayerGroup = null;
	if (user.groupId && allowMulti) {
		const { getMeta } = await import('../core/groups.js');
		const meta = await getMeta(env, user.groupId);
		multiplayerGroup = {
			groupId: user.groupId,
			isNsfw: meta.type === 'nsfw',
		};
	}

	return {
		disabled: false,
		king,
		multiplier,
		balance: user.wallet.coins || 0,
		safetyGuard,
		allowSingle,
		allowMulti,
		singleGames,
		multiplayerGroup,
	};
}

// ============================================================
// 📢 TELEGRAM ADAPTER RENDERERS
// ============================================================

export async function renderArcadeMenuForTelegram(chatId, token, arcadeData, lang, msgId = null) {
	if (arcadeData.disabled) {
		return sendMessageHTML(chatId, '❌ Games and gambling are completely disabled in this room.', token);
	}

	let txt = t(lang, 'arcade_title_header') + '\n\n';

	if (arcadeData.king) {
		txt += t(lang, 'arcade_king_header', { name: arcadeData.king.name, win: arcadeData.king.win });
	}

	txt += `⚙️ <b>Active Multiplier:</b> <code>${arcadeData.multiplier}x</code>\n`;
	txt += t(lang, 'arcade_balance', { coins: arcadeData.balance }) + '\n\n';

	if (arcadeData.allowSingle && arcadeData.safetyGuard) {
		const sg = arcadeData.safetyGuard;
		if (sg.blocked) {
			txt += `🛑 <b>Gambling Blocked:</b> You must maintain a balance above the 100 🪙 floor to play.\n\n`;
		} else {
			const remainingAllowance = sg.remainingAllowance === Infinity ? 'Unlimited ♾️' : `${sg.remainingAllowance} 🪙`;
			const allowanceStr = sg.allowedLossToday === Infinity ? 'Unlimited ♾️' : `${sg.allowedLossToday} 🪙`;

			txt +=
				`🛡️ <b>Daily Safety Guard:</b>\n` +
				`├ Allowed Loss Today: <b>${allowanceStr}</b> ${sg.isPremium ? '(Premium Unlocked 🌟)' : '(30% of wallet)'}\n` +
				`├ Current Net Loss: <b>${sg.netLoss} 🪙</b>\n` +
				`├ Remaining Allowance: <b>${remainingAllowance}</b>\n` +
				`└ Limit Resets In: <b>${sg.resetTimeStr}</b> (at UTC Midnight 🕛)\n\n`;
		}
	}

	const buttons = [];

	if (arcadeData.allowSingle) {
		arcadeData.singleGames.forEach((g) => {
			txt += t(lang, 'arcade_game_line', {
				icon: g.emoji,
				name: g.name,
				cost: g.cost,
				max: g.max,
			});
		});

		txt += t(lang, 'arcade_payout_commentary');

		// Retrieve games cost references directly from constants [1]
		const { ARCADE_GAMES } = await import('../config/constants.js');
		const mult = arcadeData.multiplier;

		buttons.push(
			[
				{
					text: t(lang, 'arcade_game_btn', {
						icon: t(lang, 'icon_dice'),
						name: t(lang, 'game_name_dice'),
						cost: ARCADE_GAMES.dice.cost * mult,
					}),
					callback_data: 'throw_dice_dice',
				},
				{
					text: t(lang, 'arcade_game_btn', {
						icon: t(lang, 'icon_darts'),
						name: t(lang, 'game_name_darts'),
						cost: ARCADE_GAMES.darts.cost * mult,
					}),
					callback_data: 'throw_dice_darts',
				},
			],
			[
				{
					text: t(lang, 'arcade_game_btn', {
						icon: t(lang, 'icon_hoops'),
						name: t(lang, 'game_name_hoops'),
						cost: ARCADE_GAMES.hoops.cost * mult,
					}),
					callback_data: 'throw_dice_hoops',
				},
				{
					text: t(lang, 'arcade_game_btn', {
						icon: t(lang, 'icon_goal'),
						name: t(lang, 'game_name_goal'),
						cost: ARCADE_GAMES.goal.cost * mult,
					}),
					callback_data: 'throw_dice_goal',
				},
			],
			[
				{
					text: t(lang, 'arcade_game_btn', {
						icon: t(lang, 'icon_slots'),
						name: t(lang, 'game_name_slots'),
						cost: ARCADE_GAMES.slots.cost * mult,
					}),
					callback_data: 'throw_dice_slots',
				},
				{
					text: t(lang, 'arcade_game_btn', {
						icon: t(lang, 'icon_bowling'),
						name: t(lang, 'game_name_bowling'),
						cost: ARCADE_GAMES.bowling.cost * mult,
					}),
					callback_data: 'throw_dice_bowling',
				},
			],
			[
				{
					text: t(lang, 'arcade_game_btn', {
						icon: t(lang, 'icon_blackjack') === 'icon_blackjack' ? '🃏' : t(lang, 'icon_blackjack'),
						name: t(lang, 'game_name_blackjack'),
						cost: ARCADE_GAMES.blackjack.cost * mult,
					}),
					callback_data: 'play_blackjack',
				},
			],
		);
	}

	if (arcadeData.allowSingle) {
		buttons.push([
			{ text: arcadeData.multiplier === 1 ? '● 1x' : '1x', callback_data: 'arcade_mult_1' },
			{ text: arcadeData.multiplier === 2 ? '● 2x' : '2x', callback_data: 'arcade_mult_2' },
			{ text: arcadeData.multiplier === 5 ? '● 5x' : '5x', callback_data: 'arcade_mult_5' },
			{ text: arcadeData.multiplier === 10 ? '● 10x' : '10x', callback_data: 'arcade_mult_10' },
		]);
	}

	if (arcadeData.multiplayerGroup) {
		const g = arcadeData.multiplayerGroup;

		// Insert Texas Hold'em
		buttons.splice(arcadeData.allowSingle ? 4 : 0, 0, [{ text: "🎰 Texas Hold'em Poker", callback_data: `poker_init_${g.groupId}` }]);

		if (g.isNsfw) {
			buttons.splice(arcadeData.allowSingle ? 4 : 0, 0, [
				{ text: t(lang, 'ww_btn_host_nsfw', { default: '🔞 Host Werewolf (NSFW)' }), callback_data: `ww_init_nsfw_${g.groupId}` },
				{ text: '🎭 Host Masquerade', callback_data: `masq_init_${g.groupId}` },
			]);
		} else {
			buttons.splice(arcadeData.allowSingle ? 4 : 0, 0, [
				{ text: t(lang, 'ww_btn_host_sfw', { default: '🐺 Host Werewolf (SFW)' }), callback_data: `ww_init_sfw_${g.groupId}` },
				{ text: '🎭 Host Masquerade', callback_data: `masq_init_${g.groupId}` },
			]);
		}

		buttons.splice(arcadeData.allowSingle ? 4 : 0, 0, [{ text: '🏆 Betting Pool', callback_data: `bet_init_${g.groupId}` }]);
	}

	buttons.push([{ text: t(lang, 'btn_back_chat'), callback_data: 'back_chat' }]);

	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

// ============================================================
// 📢 PRESERVED ENTRY-APIS (TELEGRAM EXPORTS)
// ============================================================

export async function sendArcadeMenu(chatId, user, token, msgId = null) {
	const env = globalThis.env;
	const lang = user.profile.botLang || 'en';

	const data = await getArcadeMenuData(env, user, lang);
	return await renderArcadeMenuForTelegram(chatId, token, data, lang, msgId);
}
