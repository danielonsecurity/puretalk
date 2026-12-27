// src/handlers/commands.js
import { sendMessageHTML, sendMenu } from '../lib/telegram.js';
import { getUser, saveUser } from '../core/user.js'; // Facade relational imports
import { dequeue } from '../core/matching.js';
import { showMainMenu } from '../ui/chat.js';
import { sendProfile } from '../ui/profile.js';
import { sendHelp } from '../ui/social.js';
import { handleAdmin } from './admin/main.js';
import { handleChatControl, handleGroupPayload } from './message.js';
import { t } from '../config/locales.js';
import { esc, chunkArray } from '../lib/utils.js';
import { SUPPORTED_LANGUAGES } from '../config/geo.js';
import { coinRule } from '../core/coin-rules.js';
import { isClubOwner } from '../core/clubs.js';

export async function handleCommands(msg, user, env, ctx) {
	const chatId = msg.chat.id.toString();
	const text = msg.text || '';
	const token = env.BOT_TOKEN;
	const adminId = env.ADMIN_ID ? env.ADMIN_ID.toString() : '0';
	const lang = user.profile.botLang || 'en';

	// 🛡️ SECURITY SAFEGUARD: Resolve Telegram Group Command Suffixes (e.g. /stats@PureTalkBot -> /stats)
	const parts = text.split(' ');
	const rawCmd = parts[0] || '';
	const cmd = rawCmd.split('@')[0].toLowerCase();
	const payload = parts[1];

	// ==========================================
	// 0. JAIL CHECK
	// ==========================================
	const { getJailSentence } = await import('../lib/db.js');
	const sentence = await getJailSentence(env, user.id); // 🎯 Fix: use user.id (UUID) instead of chatId

	// 🎯 FIXED: Bypass command restrictions if the user is an Admin or Moderator
	if (sentence && !user.isAdmin && !user.isMod) {
		const allowedInJail = [
			'/rules',
			'/who',
			'/where',
			'/resetgame',
			'/wwreset',
			'/arcade',
			'/gamble',
			'/games',
			'/tag',
			'/ping',
			'/poker',
			'/masquerade',
			'/guess',
			'/masq',
		];

		if (!allowedInJail.includes(cmd)) {
			const errMsg =
				t(lang, 'err_jailed_command_blocked') === 'err_jailed_command_blocked'
					? '🔒 <b>You are currently jailed!</b> You cannot use this command until your sentence expires.'
					: t(lang, 'err_jailed_command_blocked');
			return sendMessageHTML(chatId, errMsg, token);
		}
	}

	// ==========================================
	// 1. STAFF COMMANDS
	// ==========================================
	if (cmd === '/admin') {
		// Any admin account (not only the one in ADMIN_ID): self-hosted admins sign up on the web.
		if (chatId === adminId || user.isAdmin) return handleAdmin(text, chatId, env, token, user);

		const msgBody = text.replace('/admin', '').trim();
		if (!msgBody) return sendMessageHTML(chatId, t(lang, 'msg_admin_call_help'), token);

		// --- Relational Change: Check staff call cooldown directly in SQLite ---
		const cooldownRow = await env.DB.prepare('SELECT 1 FROM cooldowns WHERE key = ? AND expires_at > ? LIMIT 1')
			.bind(`staff_call:${chatId}`, Date.now())
			.first();

		if (cooldownRow) return sendMessageHTML(chatId, t(lang, 'err_staff_call_cooldown'), token);

		// Save 1-hour cooldown row directly in SQL
		const oneHour = 60 * 60 * 1000;
		await env.DB.prepare(
			`INSERT INTO cooldowns (key, expires_at) VALUES (?, ?) 
			 ON CONFLICT(key) DO UPDATE SET expires_at = excluded.expires_at`,
		)
			.bind(`staff_call:${chatId}`, Date.now() + oneHour)
			.run();

		await sendMessageHTML(adminId, t('en', 'admin_alert_hotline', { chatId, text: esc(msgBody) }), token);
		return sendMessageHTML(chatId, t(lang, 'msg_staff_call_sent'), token);
	}

	if (cmd === '/mod' && (user.isMod || user.isAdmin || chatId === adminId)) {
		const { handleMod } = await import('./mod.js');
		return handleMod(text, chatId, env, token, user);
	}

	// ==========================================
	// 2. MAIN NAVIGATION (/start, /menu)
	// ==========================================
	if (cmd === '/start' || cmd === '/menu') {
		if (user.awaitingInput) {
			user.awaitingInput = null;
			await saveUser(env, chatId, user);
		}

		let actualPayload = payload;
		let refCode = null;
		let inboxCode = null;

		// Parse hybrid parameters (e.g. group_123__ref_u_abc)
		if (payload) {
			if (payload.includes('__ref_')) {
				const sParts = payload.split('__ref_');
				actualPayload = sParts[0]; // The clean room ID
				refCode = sParts[1]; // The inviter's referral alias
			} else if (payload.startsWith('ref_')) {
				refCode = payload.replace('ref_', '');
				actualPayload = null;
			} else if (payload.startsWith('inbox_')) {
				inboxCode = payload.replace('inbox_', '');
				actualPayload = null;
			} else {
				actualPayload = payload;
			}
		}

		// 🛡️ SECURITY SAFEGUARD: If referral code is present, link relationship immediately
		if (refCode) {
			const { resolveTID } = await import('../lib/db.js');
			const inviterTID = await resolveTID(env, refCode);

			// Update in-memory user reference first, then save immediately to prevent race conditions
			if (inviterTID && inviterTID !== chatId.toString() && !user.referredBy) {
				user.referredBy = inviterTID;
				const { saveUser } = await import('../core/user.js');
				await saveUser(env, chatId, user);
				console.log(`[REF-SUCCESS] Linked in-memory user ${chatId} to inviter ${inviterTID}`);
			}
		}
		// Logging in on the web, or linking Telegram to a web account (platform/telegram-login.js).
		if (actualPayload?.startsWith('tglogin_')) {
			const { confirmFromBot } = await import('../platform/telegram-login.js');
			const r = await confirmFromBot(env, user, chatId, actualPayload.slice(8));
			await sendMessageHTML(chatId, r.text, token);
			const owner = await getUser(env, r.userId);
			if (owner?.profile?.setupCompleted) return (await import('../ui/chat.js')).showMainMenu(chatId, token, owner);
			if (r.userId === user.id && !user.profile.setupCompleted) actualPayload = null; // carry on with setting up the profile
			else return;
		}

		// A. Onboarding Check
		if (!user.profile.setupCompleted) {
			if (actualPayload) user.pendingPayload = actualPayload;

			// 🌍 Auto-detect language from Telegram client settings
			const tgLang = msg.from?.language_code || 'en';
			const supported = [
				'en',
				'de',
				'id',
				'ru',
				'ro',
				'es',
				'fr',
				'pt',
				'it',
				'pl',
				'uk',
				'zh',
				'ja',
				'ko',
				'hi',
				'bn',
				'ms',
				'vi',
				'th',
				'tl',
				'ar',
				'fa',
				'tr',
				'ur',
				'nl',
			];
			const detectedLang = supported.includes(tgLang) ? tgLang : 'en';

			user.profile.botLang = detectedLang;
			user.state = 'onboarding_chest';
			await saveUser(env, chatId, user);

			const txt =
				t(detectedLang, 'ob_chest_prompt') === 'ob_chest_prompt'
					? `🎁 <b>Welcome Starter Gift!</b>\n\n` +
						`You have received a locked starter chest containing a welcome bonus of <b>${coinRule('welcome')} 🪙 PureCoins</b>!\n\n` +
						`Tap below to open your chest and unlock your profile!`
					: t(detectedLang, 'ob_chest_prompt');

			const btnLabel =
				t(detectedLang, 'btn_ob_open_chest') === 'btn_ob_open_chest' ? '🎁 Open Starter Chest' : t(detectedLang, 'btn_ob_open_chest');

			// The server's own welcome text comes first (config/brand.js).
			const { brand } = await import('../config/brand.js');
			const { welcome } = brand(env);
			if (welcome) await sendMessageHTML(chatId, esc(welcome), token).catch(() => {});
			const buttons = [[{ text: btnLabel, callback_data: 'ob_claim_chest' }]];
			return sendMenu(chatId, txt, buttons, token, 'HTML');
		}

		// B. Deep-Link Payload (Join Room via Link)
		if (actualPayload) {
			return handleGroupPayload(actualPayload, chatId, user, env, token, ctx);
		}
		// C. Deep-Link Payload (Anonymous Inbox Submission)
		if (inboxCode) {
			const { resolveTID } = await import('../lib/db.js');
			const targetId = await resolveTID(env, inboxCode);

			if (!targetId) {
				return sendMessageHTML(chatId, t(lang, 'err_user_not_found'), token);
			}

			// Block sending messages to yourself
			if (targetId.toString() === chatId) {
				return sendMessageHTML(chatId, `❌ You cannot send messages to your own inbox!`, token);
			}

			let targetUser = await getUser(env, targetId);
			if (!targetUser) {
				return sendMessageHTML(chatId, t(lang, 'err_user_not_found'), token);
			}

			user.awaitingInput = `inbox_text:${targetId}`;
			user.awaitingInputTs = Date.now();
			await saveUser(env, chatId, user);

			const targetName = targetUser.profile?.nickname !== 'identity_anon' ? targetUser.profile.nickname : targetUser.tempName;

			const promptMsg = t(lang, 'prompt_anon_inbox_message', { name: esc(targetName) });
			const finalPrompt =
				promptMsg === 'prompt_anon_inbox_message'
					? `📬 <b>Send Anonymous Message to ${esc(targetName)}</b>\n\nType your anonymous message below. It will be delivered privately to their inbox with no trace of your identity! 🤫`
					: promptMsg;

			return sendMessageHTML(chatId, finalPrompt, token);
		}

		// C. Standard Start Flow
		const { migrateUser } = await import('../core/user.js');
		user = migrateUser(user, chatId, adminId);

		const { getLiveShoutouts } = await import('../core/shoutouts.js');
		const ads = await getLiveShoutouts(env, user);

		if (ads.length > 0) {
			const { sendShoutoutBoard } = await import('../ui/shoutouts.js');
			await sendShoutoutBoard(chatId, user, env, token, null, 0);
		}

		const { showMainMenu } = await import('../ui/chat.js');
		return showMainMenu(chatId, token, user, null);
	}

	// ==========================================
	// 3. UTILITY COMMANDS
	// ==========================================
	//	if (cmd === '/reset') {
	//		const { leaveGroup } = await import('../core/groups.js');
	//		if (user.groupId) await leaveGroup(env, chatId, user, token);
	//		await dequeue(env, chatId);
	//
	//		user.state = 'idle';
	//		user.groupId = null;
	//		user.partnerId = null;
	//		user.awaitingInput = null;
	//		await saveUser(env, chatId, user);
	//
	//		return sendMessageHTML(chatId, t(lang, 'msg_reset_done'), token);
	//	}
	//
	if (cmd === '/who') {
		if (user.groupId) return (await import('../ui/chat.js')).sendGroupRoster(chatId, user, env, token);
		if (user.partnerId) {
			return (await import('../ui/chat.js')).sendMatchedCard(
				chatId,
				user,
				await getUser(env, user.partnerId), // 🎯 Relational profile lookup
				token,
				'partner_info_title',
			);
		}
		return sendMessageHTML(chatId, t(lang, 'err_not_in_chat'), token);
	}

	if (cmd === '/where') {
		if (user.groupId) {
			const { getRoster, getMeta } = await import('../core/groups.js');
			const roster = await getRoster(env, user.groupId);
			const meta = await getMeta(env, user.groupId);
			return (await import('../ui/chat.js')).announceJoin(chatId, user, roster, meta, token, { withLink: true });
		}
		if (user.partnerId) {
			return (await import('../ui/chat.js')).sendMatchedCard(
				chatId,
				user,
				await getUser(env, user.partnerId), // 🎯 Relational profile lookup
				token,
				'partner_info_title',
			);
		}
		return sendMessageHTML(chatId, t(lang, 'err_not_in_chat'), token);
	}

	if (cmd === '/stats') {
		const { sendPersonalStats } = await import('../ui/stats.js');
		return sendPersonalStats(chatId, user, env, token);
	}

	if (cmd === '/leaderboard' || cmd === '/rich') {
		const { sendGlobalLeaderboard } = await import('../ui/stats.js');
		return sendGlobalLeaderboard(chatId, user, env, token);
	}

	if (cmd === '/profile') return sendProfile(chatId, user, token);
	if (cmd === '/help') return sendHelp(chatId, user, token);
	if (cmd === '/deleteaccount') {
		const { handleProfileCallbacks } = await import('./callbacks/profile.js');
		return handleProfileCallbacks({ env, user, data: 'edit_delete_me', chatId, token, cb: { id: `cmd:${chatId}`, _transport: msg?._transport } });
	}

	// Bots: any verified user can create a few (/newbot), manage them (/mybots,
	// /bottoken, /deletebot); admins see all (/bots). See docs/BOTS.md.
	// Where a bot can go: room ids of your Telegram groups and the main rooms (tap to copy).
	if (cmd === '/rooms' || cmd === '/roomid') {
		const { roomIdsFor } = await import('../platform/telegram-groups/index.js');
		return sendMessageHTML(chatId, await roomIdsFor(env, user, lang), token);
	}
	// A bot's wallet: its owner moves coins in and out (core/wallet.js).
	if (cmd === '/botfund' || cmd === '/botwithdraw') {
		const [botId, amount] = parts.slice(1);
		if (!botId || !amount) return sendMessageHTML(chatId, `Usage: <code>${cmd} BOT_ID AMOUNT</code> (see /mybots)`, token);
		const { ownerMove } = await import('../core/wallet.js');
		const r = await ownerMove(env, user, botId, amount, cmd === '/botwithdraw' ? 'withdraw' : 'fund');
		if (!r.ok) return sendMessageHTML(chatId, r.message || '❌', token);
		return sendMessageHTML(chatId, `🤖 ${cmd === '/botwithdraw' ? `Took <b>${r.amount} 🪙</b> out of` : `Put <b>${r.amount} 🪙</b> into`} your bot's wallet. It has <b>${r.botCoins} 🪙</b>; you have <b>${r.coins} 🪙</b>.`, token);
	}
	// Admins: a bot in every room and Telegram group, teens ones included (SFW only there).
	if (cmd === '/boteverywhere' && user.isAdmin) {
		const [botId, mode = 'on'] = parts.slice(1);
		if (!botId || !['on', 'off'].includes(mode)) return sendMessageHTML(chatId, 'Usage: <code>/boteverywhere BOT_ID on|off</code> (see /bots)', token);
		const r = await (await import('../platform/bots/index.js')).setBotEverywhere(env, user, botId, mode === 'on');
		if (!r.ok) return sendMessageHTML(chatId, '❌ No such bot (only external bots).', token);
		return sendMessageHTML(
			chatId,
			mode === 'on'
				? `🌐 <b>${esc(r.name)}</b> goes in every room and Telegram group now (joined ${r.changed}). New groups get it within a minute while it runs; a group's admins can still remove it or switch bots off.`
				: `🌐 <b>${esc(r.name)}</b> follows the normal room rules again (left ${r.changed}).`,
			token,
		);
	}

	// Admins: which bots every Telegram group can switch on, and removing abandoned ones.
	if ((cmd === '/botgroups' || cmd === '/cleanbots') && user.isAdmin) {
		const bots = await import('../platform/bots/index.js');
		const { txt, buttons } = await (cmd === '/botgroups' ? bots.offeredScreen(env) : bots.cleanupScreen(env, user));
		return sendMessageHTML(chatId, txt, token, { reply_markup: { inline_keyboard: buttons } });
	}

	// Admins: a bot that answers in 1-on-1s (platform/bots/private.js).
	if (cmd === '/botprivate' && user.isAdmin) {
		const [botId, mode = 'on'] = parts.slice(1);
		if (!botId || !['on', 'off'].includes(mode)) return sendMessageHTML(chatId, 'Usage: <code>/botprivate BOT_ID on|off</code> (see /bots)', token);
		const r = await (await import('../platform/bots/private.js')).setBotPrivate(env, user, botId, mode === 'on');
		if (!r.ok) return sendMessageHTML(chatId, '❌ No such bot.', token);
		return sendMessageHTML(
			chatId,
			mode === 'on'
				? `🔒 <b>${esc(r.name)}</b> answers in 1-on-1s now, where both people allow it. It only gets its own commands and trigger words, not the chat. People switch it off with /chatbots.`
				: `🔒 <b>${esc(r.name)}</b> no longer answers in 1-on-1s.`,
			token,
		);
	}
	// Everyone: which bots may answer in your 1-on-1s.
	if (cmd === '/chatbots') {
		const { txt, buttons } = await (await import('../platform/bots/private.js')).botsMenu(env, user);
		return sendMessageHTML(chatId, txt, token, { reply_markup: { inline_keyboard: buttons } });
	}

	if (['/newbot', '/mybots', '/bottoken', '/deletebot', '/bots'].includes(cmd)) {
		const bots = await import('../platform/bots/index.js');
		const ERR = {
			name_required: 'Usage: <code>/newbot Name</code>',
			name_reserved: '❌ That name is reserved.',
			verify_first: '❌ Verify your account first.',
			bots_cannot_own_bots: '❌ Bots cannot create bots.',
			limit_reached: `❌ You already have the maximum number of bots (${bots.MAX_BOTS_PER_USER}).`,
			not_found: '❌ No such bot.',
			not_owner: '❌ That is not your bot.',
		};
		const arg = parts.slice(1).join(' ').trim();
		if (cmd === '/newbot') {
			const r = await bots.createUserBot(env, user, arg);
			if (!r.ok) return sendMessageHTML(chatId, ERR[r.error] || '❌', token);
			return sendMessageHTML(
				chatId,
				`🤖 <b>${esc(arg)}</b> is ready.\nID: <code>${r.userId}</code>\nToken: <tg-spoiler><code>${r.token}</code></tg-spoiler>\n\n` +
					`Your program connects to <code>/api/ws</code> and talks like the web app (docs/BOTS.md). Keep the token secret; <code>/bottoken ${r.userId}</code> replaces it.\n\n🔒 To use it in your own 1-on-1s, start it and switch it on in /chatbots.\n\n` +
					(await (await import('../platform/telegram-groups/index.js')).roomIdsFor(env, user, lang)),
				token,
			);
		}
		if (cmd === '/bottoken' || cmd === '/deletebot') {
			if (!arg || !(await bots.canManageBot(env, user, arg))) return sendMessageHTML(chatId, ERR.not_owner + ` Usage: <code>${cmd} BOT_ID</code> (see /mybots)`, token);
			if (cmd === '/deletebot') {
				const r = await bots.deleteBot(env, user, arg);
				return sendMessageHTML(chatId, r.ok ? '🗑 Bot deleted.' : ERR[r.error] || '❌', token);
			}
			await bots.revokeBotTokens(env, arg);
			const fresh = await bots.issueBotToken(env, arg);
			return sendMessageHTML(chatId, `🔑 New token (old ones no longer work):\n<tg-spoiler><code>${fresh}</code></tg-spoiler>`, token);
		}
		const list = cmd === '/bots' && user.isAdmin ? [...(await bots.listBots(env, { fresh: true })).values()] : await bots.botsOf(env, user.id);
		const { balanceOf } = await import('../core/wallet.js');
		const now = Date.now();
		const lines = await Promise.all(
			list.map(async (b) => {
				const status = bots.botStatus(lang, b, now, t);
				return `• <b>${esc(b.name)}</b> <code>${b.user_id}</code>${b.kind !== 'external' ? ` (${b.kind})` : ''}${b.everywhere ? ' 🌐' : b.offered ? ' 👥' : ''}${b.private_chats ? ' 🔒' : ''} · ${await balanceOf(env, b.user_id)} 🪙${status ? ` · ${status}` : ''}`;
			}),
		);
		if (cmd === '/mybots' && lines.length) lines.push('', '🪙 Fund a bot with <code>/botfund BOT_ID AMOUNT</code>, take coins back with <code>/botwithdraw BOT_ID AMOUNT</code>. Bots can charge and pay people, never make coins.', '🔒 Let your bots answer in your own 1-on-1s: /chatbots');
		const where = cmd === '/mybots' ? `\n\n${await (await import('../platform/telegram-groups/index.js')).roomIdsFor(env, user, lang)}` : '';
		return sendMessageHTML(chatId, (lines.length ? `🤖 <b>${cmd === '/bots' && user.isAdmin ? 'All bots' : 'Your bots'}</b>\n${lines.join('\n')}` : 'No bots yet. Create one with <code>/newbot Name</code>.') + where, token);
	}

	if (cmd === '/resetgame' || cmd === '/wwreset' || cmd === '/pokerreset' || cmd === '/masqreset' || cmd === '/masqueradereset') {
		if (!user.groupId) return sendMessageHTML(chatId, '❌ You are not currently in a room.', token);
		const only = { '/wwreset': 'werewolf', '/pokerreset': 'poker', '/masqreset': 'masquerade', '/masqueradereset': 'masquerade' }[cmd];
		const { resetRoomGamesFor } = await import('../games/reset.js');
		return sendMessageHTML(chatId, await resetRoomGamesFor(env, user, user.groupId, only), token);
	}

	// ==========================================
	// 3.5. JAIL & RULES COMMANDS
	// ==========================================
	if (cmd === '/report') {
		if (user.partnerId) return (await import('../ui/shop.js')).sendReportMenu(chatId, user, user.partnerId, token);
		if (user.groupId) {
			// 🎯 DIRECT REPLY ACTION: Allows reporting a ghost anonymously via direct message replies
			if (msg.reply_to_message) {
				const replyMsgId = msg.reply_to_message.message_id;
				const { getMsgMap, getOriginalSenderOfMsg } = await import('../lib/db.js');
				const globalId = await getMsgMap(env, user.groupId, chatId, replyMsgId);
				if (globalId) {
					const targetId = await getOriginalSenderOfMsg(env, user.groupId, globalId);
					if (targetId) {
						return (await import('../ui/shop.js')).sendReportMenu(chatId, user, targetId, token);
					}
				}
				return sendMessageHTML(chatId, '❌ Could not resolve target of this reply.', token);
			}
			return (await import('../ui/chat.js')).sendGroupReportPicker(chatId, user, env, token);
		}
		return sendMessageHTML(chatId, t(lang, 'err_not_in_chat'), token);
	}

	if (cmd === '/jail') {
		if (!user.groupId) {
			return sendMessageHTML(
				chatId,
				t(lang, 'err_not_in_group') === 'err_not_in_group' ? '❌ You are not in a group room!' : t(lang, 'err_not_in_group'),
				token,
			);
		}
		if (user.groupId === 'sfw_jail' || user.groupId === 'nsfw_jail') {
			return sendMessageHTML(
				chatId,
				t(lang, 'err_already_in_jail') === 'err_already_in_jail' ? '❌ You are already in jail!' : t(lang, 'err_already_in_jail'),
				token,
			);
		}

		// Option A: Reply to a relayed message -> cast vote directly
		if (msg.reply_to_message) {
			const replyMsgId = msg.reply_to_message.message_id;
			const { getMsgMap, getOriginalSenderOfMsg, executeJailVote } = await import('../lib/db.js');
			const globalId = await getMsgMap(env, user.groupId, chatId, replyMsgId);
			if (!globalId) {
				return sendMessageHTML(
					chatId,
					t(lang, 'err_jail_target_not_specified') === 'err_jail_target_not_specified'
						? '❌ Could not find original sender. Please try the command on another message or use the voting picker.'
						: t(lang, 'err_jail_target_not_specified'),
					token,
				);
			}

			const targetId = await getOriginalSenderOfMsg(env, user.groupId, globalId);
			if (!targetId) {
				return sendMessageHTML(
					chatId,
					t(lang, 'err_jail_target_not_specified') === 'err_jail_target_not_specified'
						? '❌ Could not find original sender. Please try the command on another message or use the voting picker.'
						: t(lang, 'err_jail_target_not_specified'),
					token,
				);
			}

			const res = await executeJailVote(env, chatId, user, targetId, token, lang);

			if (res && !res.success) {
				await sendMessageHTML(chatId, res.msg, token);
				return;
			}

			if (res && res.sentenced) {
				if (res.isFakeJail) {
					const roomRoster = await getRoomRoster(env, res.oldGroupId);
					for (const item of roomRoster) {
						const mId = item.split('|')[0];

						// 🎯 PERSONALIZED BROADCAST: Render the specific 4-digit Ghost ID for each observer
						const { getObserverGhostIndex } = await import('../lib/db.js');
						const gIdx = getObserverGhostIndex(res.oldGroupId, targetId, mId);

						const groupNotice = `🔒 <b>👻 Ghost_${gIdx}</b> has been sent to the Jail after receiving 3 votes!`;
						await sendMessageHTML(mId, groupNotice, token).catch(() => {});
					}
					return;
				}
				// imprison() already moved and notified the target (src/core/jail.js).
				const { getRoomRoster } = await import('../lib/db.js');
				// Inform original room
				const roomRoster = await getRoomRoster(env, res.oldGroupId);
				for (const item of roomRoster) {
					const mId = item.split('|')[0];
					const mData = await getUser(env, mId);
					const mLang = mData?.profile?.botLang || 'en';
					const jailTitleRoom =
						res.jailId === 'nsfw_jail'
							? t(mLang, 'lobby_name_nsfw_jail') === 'lobby_name_nsfw_jail'
								? 'Horny Jail 🔞'
								: t(mLang, 'lobby_name_nsfw_jail')
							: t(mLang, 'lobby_name_sfw_jail') === 'lobby_name_sfw_jail'
								? 'Jail 🔒'
								: t(mLang, 'lobby_name_sfw_jail');

					const groupNotice =
						t(mLang, 'msg_user_sentenced_group_notice') === 'msg_user_sentenced_group_notice'
							? `🔒 <b>${esc(res.targetName)}</b> has been sent to the ${jailTitleRoom} after receiving 3 votes!`
							: t(mLang, 'msg_user_sentenced_group_notice', { name: esc(res.targetName), jail: jailTitleRoom });
					await sendMessageHTML(mId, groupNotice, token).catch(() => {});
				}

			} else if (res) {
				// Broadcast vote progress to original room
				const { getRoomRoster } = await import('../lib/db.js');
				const roomRoster = await getRoomRoster(env, user.groupId);
				for (const item of roomRoster) {
					const mId = item.split('|')[0];
					const mData = await getUser(env, mId);
					const mLang = mData?.profile?.botLang || 'en';
					const voteNotice =
						t(mLang, 'msg_jail_vote_notice') === 'msg_jail_vote_notice'
							? `⚖️ <b>Jail Vote:</b> <b>${esc(res.voterName)}</b> wants to send <b>${esc(res.targetName)}</b> to jail. (${res.currentVotes}/${res.votesNeeded} votes cast. Use <code>/jail</code> to vote!)`
							: t(mLang, 'msg_jail_vote_notice', {
									voter: esc(res.voterName),
									target: esc(res.targetName),
									current: res.currentVotes,
									needed: res.votesNeeded,
								});
					await sendMessageHTML(mId, voteNotice, token).catch(() => {});
				}
			}
			return;
		}

		// Option B: No reply -> Launch the voting menu picker (like the report menu)
		const { sendGroupJailPicker } = await import('../ui/chat.js');
		return sendGroupJailPicker(chatId, user, env, token);
	}

	if (cmd === '/rules') {
		const { getKV, putKV, delKV } = await import('../lib/db.js');
		const args = text.split(' ').filter(Boolean);
		const rulesCmd = (args[1] || '').toLowerCase();

		const defaultGlobalRules =
			`📜 <b>PureTalk Global Rules:</b>\n\n` +
			`1. <b>Respect each other:</b> No harassment, hate speech, or bullying.\n` +
			`2. <b>Vibe consistency:</b> Keep NSFW content strictly inside 🔞 designated rooms.\n` +
			`3. <b>No spamming:</b> Do not flood the chat with links, ads, or repetitive messages.\n` +
			`4. <b>Safety first:</b> No scammers, minors in adult rooms, or sharing personal info.\n\n` +
			`<i>Failure to comply will result in being voted to Jail or permanently banned by Moderators.</i>`;

		const globalRules = t(lang, 'global_rules') === 'global_rules' ? defaultGlobalRules : t(lang, 'global_rules');

		if (rulesCmd === 'set') {
			if (!user.groupId) {
				return sendMessageHTML(
					chatId,
					t(lang, 'err_not_in_group') === 'err_not_in_group' ? '❌ You are not in a group room!' : t(lang, 'err_not_in_group'),
					token,
				);
			}

			const { getRoom } = await import('../lib/db.js');
			const meta = await getRoom(env, user.groupId);
			const isHost = meta && meta.hostId === chatId.toString();
			const isStaff = user.isAdmin || user.isMod;

			if (!isHost && !isStaff) {
				return sendMessageHTML(
					chatId,
					t(lang, 'err_rules_set_denied') === 'err_rules_set_denied'
						? '❌ Only the room host or staff can set custom rules!'
						: t(lang, 'err_rules_set_denied'),
					token,
				);
			}

			const rulesText = args.slice(2).join(' ').trim();
			if (!rulesText) {
				return sendMessageHTML(
					chatId,
					t(lang, 'err_rules_empty_set') === 'err_rules_empty_set'
						? '⚠️ Please provide the rules text: <code>/rules set [text]</code>'
						: t(lang, 'err_rules_empty_set'),
					token,
				);
			}

			await putKV(env, `room_rules:${user.groupId}`, rulesText);
			return sendMessageHTML(
				chatId,
				t(lang, 'msg_rules_updated') === 'msg_rules_updated'
					? '✅ <b>Custom Room Rules Updated!</b> All members can now view them with <code>/rules</code>.'
					: t(lang, 'msg_rules_updated'),
				token,
			);
		}

		if (rulesCmd === 'clear' || rulesCmd === 'reset') {
			if (!user.groupId) {
				return sendMessageHTML(
					chatId,
					t(lang, 'err_not_in_group') === 'err_not_in_group' ? '❌ You are not in a group room!' : t(lang, 'err_not_in_group'),
					token,
				);
			}

			const { getRoom } = await import('../lib/db.js');
			const meta = await getRoom(env, user.groupId);
			const isHost = meta && meta.hostId === chatId.toString();
			const isStaff = user.isAdmin || user.isMod;

			if (!isHost && !isStaff) {
				return sendMessageHTML(
					chatId,
					t(lang, 'err_rules_clear_denied') === 'err_rules_clear_denied'
						? '❌ Only the room host or staff can clear custom rules!'
						: t(lang, 'err_rules_clear_denied'),
					token,
				);
			}

			await delKV(env, `room_rules:${user.groupId}`);
			return sendMessageHTML(
				chatId,
				t(lang, 'msg_rules_cleared') === 'msg_rules_cleared'
					? '✅ <b>Custom rules cleared!</b> This room now uses the global rules.'
					: t(lang, 'msg_rules_cleared'),
				token,
			);
		}

		// Display Rules (the welcome message only points here)
		if (user.groupId) {
			const { getRoom } = await import('../lib/db.js');
			const meta = (await getRoom(env, user.groupId)) || {};
			const policy = t(lang, meta.type === 'nsfw' || user.groupId.includes('nsfw') ? 'group_warn_nsfw' : 'group_warn_sfw');
			const customRules = await getKV(env, `room_rules:${user.groupId}`, null);
			if (customRules) {
				const header = `📜 <b>Custom Rules for this Room:</b>\n\n`;
				return sendMessageHTML(chatId, header + esc(customRules) + policy + '\n\n' + globalRules, token);
			}
			return sendMessageHTML(chatId, globalRules + policy, token);
		}

		return sendMessageHTML(chatId, globalRules, token);
	}

	// ==========================================
	// 3.6. ARCADE / GAMBLING COMMAND
	// ==========================================
	if (cmd === '/arcade' || cmd === '/gamble' || cmd === '/games') {
		const { getLobbyRule } = await import('../config/lobbies.js');
		const allowSingle = user.groupId ? getLobbyRule(user.groupId, 'allowSingleplayer') : true;
		const allowMulti = user.groupId ? getLobbyRule(user.groupId, 'allowMultiplayer') : true;

		if (!allowSingle && !allowMulti) {
			return sendMessageHTML(chatId, '❌ Games and gambling are completely disabled in this room.', token);
		}

		const { sendArcadeMenu } = await import('../ui/chat.js');
		return sendArcadeMenu(chatId, user, token);
	}
	// ==========================================
	// 3.7. ANONYMOUS MEMBER TAGGING COMMAND
	// ==========================================
	if (cmd === '/tag' || cmd === '/ping') {
		if (!user.groupId) {
			return sendMessageHTML(
				chatId,
				t(lang, 'err_not_in_group') === 'err_not_in_group' ? '❌ You are not in a group room!' : t(lang, 'err_not_in_group'),
				token,
			);
		}

		// 🎯 DIRECT REPLY ACTION: Allows tagging/mentioning a ghost anonymously via direct replies
		if (msg.reply_to_message) {
			const replyMsgId = msg.reply_to_message.message_id;
			const { getMsgMap, getOriginalSenderOfMsg } = await import('../lib/db.js');
			const globalId = await getMsgMap(env, user.groupId, chatId, replyMsgId);
			if (globalId) {
				const targetId = await getOriginalSenderOfMsg(env, user.groupId, globalId);
				if (targetId) {
					if (targetId.toString() === chatId.toString()) {
						return sendMessageHTML(chatId, '❌ You cannot mention yourself.', token);
					}
					let targetUser = await getUser(env, targetId);
					if (targetUser && targetUser.groupId === user.groupId) {
						user.awaitingInput = `tag_message_text:${targetUser.botId}`;
						user.awaitingInputTs = Date.now();
						await saveUser(env, chatId, user);

						const isTargetGhost = targetUser.ghostEnabled && (targetUser.ghostUntil || 0) > Date.now();
						let targetName = '';
						if (isTargetGhost) {
							const { getObserverGhostIndex } = await import('../lib/db.js');
							const gIdx = getObserverGhostIndex(user.groupId, targetId, chatId);
							targetName = `Ghost_${gIdx}`;
						} else {
							targetName =
								targetUser.profile?.nickname !== 'identity_anon' && targetUser.profile?.nickname !== 'Anon'
									? targetUser.profile.nickname
									: targetUser.tempName;
						}

						return sendMessageHTML(
							chatId,
							`🏷️ <b>Mention @${esc(targetName)}:</b>\n\nType your message below. It will be delivered to the group room with a high-priority mention tag pointing directly to them!`,
							token,
						);
					}
				}
			}
			return sendMessageHTML(chatId, '❌ Could not resolve target of this reply.', token);
		}

		// Empty-command fallback: Render the safe, ghost-free picker
		const { getRoomRoster } = await import('../lib/db.js');
		const roster = await getRoomRoster(env, user.groupId);
		const buttons = [];
		let row = [];

		const { getBadge } = await import('../core/user.js');

		for (const item of roster) {
			const mId = item.split('|')[0];
			if (mId === chatId.toString()) continue;

			const mData = await getUser(env, mId);
			if (mData) {
				const { migrateUser } = await import('../core/user.js');

				const u = migrateUser(mData, mId, env.ADMIN_ID?.toString());
				const isGhost = u.ghostEnabled && (u.ghostUntil || 0) > Date.now();

				if (isGhost) {
					continue; // 🎯 GHOST SHIELD: Hide them entirely from empty-command pickers to prevent counting leaks
				}

				const name =
					u.profile.nickname && u.profile.nickname !== 'identity_anon' && u.profile.nickname !== 'Anon'
						? u.profile.nickname
						: u.tempName || 'Anon';
				const btnText = `${t(lang, getBadge(u))} @${name}`;

				row.push({ text: btnText, callback_data: `tag_user_${u.botId}` });
				if (row.length === 2) {
					buttons.push(row);
					row = [];
				}
			}
		}
		if (row.length > 0) buttons.push(row);
		buttons.push([{ text: t(lang, 'btn_cancel'), callback_data: 'back_chat' }]);

		const txt = `🏷️ <b>Select a member to mention/tag:</b>`;
		const { sendMenuOrEdit } = await import('../lib/telegram.js');
		return sendMenuOrEdit(chatId, txt, buttons, token, null, 'HTML');
	}

	// ==========================================
	// 3.8. MULTIPLAYER POKER COMMAND
	// ==========================================
	if (cmd === '/poker') {
		if (!user.groupId) return sendMessageHTML(chatId, '❌ You must be inside a group room.', token);

		const { getPokerTable, broadcastTableUpdate } = await import('../games/poker.js');
		const table = await getPokerTable(env.DB, user.groupId);
		if (table) {
			// Re-post this member's table card at the bottom of their chat.
			if (table.messageIds) delete table.messageIds[user.id];
			return broadcastTableUpdate(env, table, token);
		}
		return sendMessageHTML(chatId, "🎰 <b>Texas Hold'em Poker</b>\n\nNo table in this room yet.", token, {
			reply_markup: { inline_keyboard: [[{ text: '🎰 Open a table', callback_data: `poker_init_${user.groupId}` }]] },
		});
	}

	// ==========================================
	// 3.9. MASQUERADE GAME COMMANDS
	// ==========================================
	if (cmd === '/masquerade' || cmd === '/masq') {
		if (!user.groupId) return sendMessageHTML(chatId, '❌ You must be inside a group room.', token);

		const { getMasqGame, saveMasqGame } = await import('../lib/db.js');
		let game = await getMasqGame(env.DB, user.groupId);

		// If no active game, initialize one
		if (!game) {
			const { initMasqLobby } = await import('../games/masquerade.js');
			const initRes = await initMasqLobby(env, user.groupId, user.id);
			game = initRes.game;
		}

		if (game && game.status === 'lobby') {
			const { broadcastMasqLobbyUpdate } = await import('../games/masquerade.js');
			await broadcastMasqLobbyUpdate(env, game, token);
			return;
		}

		if (game && (game.status === 'playing' || game.status === 'voting')) {
			// Trigger the private ballot box
			const { triggerPrivateVotingBallots } = await import('../games/masquerade.js');
			await triggerPrivateVotingBallots(env, user.groupId, user.id, token);
			return;
		}
	}

	if (cmd === '/guess') {
		if (!user.groupId) return sendMessageHTML(chatId, '❌ You must be inside a group room.', token);

		const { getMasqGame } = await import('../lib/db.js');
		const game = await getMasqGame(env.DB, user.groupId);

		if (!game || (game.status !== 'playing' && game.status !== 'voting')) {
			return sendMessageHTML(chatId, '❌ No active Masquerade game is currently in progress.', token);
		}
		if (game.status === 'playing') {
			return sendMessageHTML(chatId, '💬 Chat phase is still running. Your ballot arrives as soon as voting opens.', token);
		}

		const p = game.players[user.id];
		if (!p) return sendMessageHTML(chatId, '❌ You must have joined the game to vote.', token);

		// Trigger the private ballot box
		const { triggerPrivateVotingBallots } = await import('../games/masquerade.js');
		await triggerPrivateVotingBallots(env, user.groupId, user.id, token);
		return;
	}

	// ==========================================
	// 3.10. SPORTS VAULT BETTING COMMAND
	// ==========================================
	if (cmd === '/bet' || cmd === '/pool' || cmd === '/vault') {
		if (!user.groupId) {
			return sendMessageHTML(chatId, '❌ You must be inside a group room to place bets.', token);
		}

		const { getActiveBetEvent, getSpecificUserBet, getClub } = await import('../lib/db.js');
		const { renderBetPoolDashboard } = await import('../core/betting.js');

		const dashboard = await renderBetPoolDashboard(env, user.groupId, lang);

		if (dashboard) {
			const event = dashboard.event;

			// 🛡️ SECURITY AUDIT: Only the Club Owner is the "Host" of a pool inside a Club [3]
			const isClub = user.groupId?.startsWith('club_');
			let isHost = false;
			if (isClub) {
				const club = await getClub(env.DB, user.groupId);
				isHost = club && isClubOwner(club, user, chatId); // Removed staff bypass
			} else {
				isHost = event.creatorId === chatId.toString() || user.isAdmin || user.isMod;
			}
			// Check if this specific user has an active bet
			const myBet = await getSpecificUserBet(env.DB, event.id, chatId);
			let userBetStr = '';
			if (myBet) {
				const choiceName = event.options[myBet.option_index] || 'Unknown';
				userBetStr = `\n💰 <b>Your active bet:</b> <code>${myBet.amount} 🪙</code> on <b>${esc(choiceName)}</b>\n`;
			}

			const buttons = [];

			// Render betting option buttons if the pool is open
			if (event.status === 'open') {
				const { chunkArray } = await import('../lib/utils.js');
				const optionRows = chunkArray(
					event.options.map((opt, idx) => ({
						text: `🪙 Bet on ${opt}`,
						callback_data: `bet_opt_${event.id}_${idx}`,
					})),
					2,
				);
				buttons.push(...optionRows);
			}

			// Host Moderation Buttons
			if (isHost) {
				const modRow = [];
				if (event.status === 'open') {
					modRow.push({ text: '🔒 Lock Bets', callback_data: `bet_lock_${event.id}` });
				}
				modRow.push({ text: '🏆 Resolve Winner', callback_data: `bet_resolve_menu_${event.id}` });
				modRow.push({ text: '❌ Cancel Pool', callback_data: `bet_cancel_${event.id}` });
				buttons.push(modRow);
			}

			buttons.push([{ text: t(lang, 'btn_cancel'), callback_data: 'back_chat' }]);

			return sendMessageHTML(chatId, dashboard.text + userBetStr, token, { reply_markup: { inline_keyboard: buttons } });
		} else {
			const isClub = user.groupId?.startsWith('club_');
			let canCreate = true;
			if (isClub) {
				const club = await getClub(env.DB, user.groupId);
				canCreate = club && isClubOwner(club, user, chatId); // Removed staff bypass
			}

			if (!canCreate) {
				return sendMessageHTML(chatId, '❌ <b>Access Denied:</b> Only the company owner can start a betting pool in this room.', token);
			}

			// No active pool -> trigger host wizard prompt
			const textCard = `📊 <b>Vault Betting Pool</b>\n\nNo active betting pool is currently open in this room. Let's host one!\n\n<i>All players deposit coins into a secure vault, and winners divide the pooled vault proportionally.</i>`;
			const buttons = [
				[{ text: '📊 Start Betting Pool', callback_data: `bet_init_${user.groupId}` }],
				[{ text: t(lang, 'btn_cancel'), callback_data: 'back_chat' }],
			];
			return sendMessageHTML(chatId, textCard, token, { reply_markup: { inline_keyboard: buttons } });
		}
	}

	// ==========================================
	// 4. SESSION CONTROLS
	// ==========================================
	if (cmd === '/next') {
		const { getLobbyIds } = await import('../config/lobbies.js');
		const isLobby = getLobbyIds().includes(user.groupId);

		// If they are in a temporary group session, automatically skip and find a new one!
		if (user.state === 'in_group' && user.groupId && !isLobby) {
			const { getMeta, leaveGroup } = await import('../core/groups.js');
			const meta = await getMeta(env, user.groupId);
			const type = meta.type || 'sfw';
			const oldGroupId = user.groupId;

			// 🛡️ SKIP BLOCK: Block this group relationally in the group_skips table
			await env.DB.prepare('INSERT OR IGNORE INTO group_skips (user_id, room_id, created_at) VALUES (?, ?, ?)')
				.bind(chatId.toString(), oldGroupId, Date.now())
				.run();

			await leaveGroup(env, chatId, user, token);

			// Reset user session properties
			user.state = 'idle';
			user.groupId = null;
			await saveUser(env, chatId, user);

			// Automatically trigger the matchmaker callback for a new room
			const { handleChatCallbacks } = await import('./callbacks/chat.js');
			return handleChatCallbacks({
				env,
				user,
				data: type === 'nsfw' ? 'search_group_nsfw' : 'search_group_sfw',
				chatId,
				token,
				msgId: 0,
				cb: { id: '0' },
				ctx,
			});
		}
	}

	if (['/stop', '/next', '/report'].includes(cmd)) {
		return handleChatControl(text, chatId, user, env, token, msg);
	}
}
