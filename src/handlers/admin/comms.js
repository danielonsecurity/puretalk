// src/handlers/admin/comms.js
import { sendMessageHTML } from '../../lib/telegram.js';
import { getUser, trackEconomy } from '../../lib/db.js';
import { t } from '../../config/locales.js';
import { esc } from '../../lib/utils.js';
import { migrateUser, saveUser } from '../../core/user.js';
import { startLink } from '../../lib/links.js';
import { coinRule } from '../../core/coin-rules.js';

export async function handleCommsAdmin(cmd, args, chatId, env, token, user) {
	const allUsersRows = await env.DB.prepare('SELECT id FROM users').all();
	const allUsers = (allUsersRows.results || []).map((r) => r.id);

	switch (cmd) {
		// src/handlers/admin/comms.js (inside handleCommsAdmin)

		case 'broadcast': {
			const msg = args.slice(2).join(' ');
			if (!msg) return sendMessageHTML(chatId, 'Usage: /admin broadcast [text]', token);

			// 🛡️ SECURITY & RETENTION: Select only non-deactivated, non-banned target IDs to save API time
			const { results: targets } = await env.DB.prepare(
				`SELECT id FROM users 
				 WHERE state != 'deactivated' AND COALESCE(group_only, 0) = 0
				   AND id NOT IN (SELECT user_id FROM banned_users)
				   AND id NOT IN (SELECT user_id FROM bots)`,
			).all();

			const activeUserIds = (targets || []).map((r) => r.id);
			const totalTargets = activeUserIds.length;

			// Instantly reply to the Admin to prevent Worker request timeouts
			await sendMessageHTML(chatId, `🚀 <b>Dispatched Parallel Broadcast...</b>\nTargeting: <b>${totalTargets}</b> active users.`, token);

			const { chunkArray, sleep } = await import('../../lib/utils.js');

			// ⚡ PARALLEL CONCURRENCY CHUNKS: Process 25 users concurrently to stay strictly under Telegram's 30/s limit
			const batches = chunkArray(activeUserIds, 25);
			let count = 0;

			globalThis.ctx.waitUntil(
				(async () => {
					for (const batch of batches) {
						const promises = batch.map(async (uid) => {
							return sendMessageHTML(uid, `📢 <b>Announcement</b>\n\n${msg}`, token)
								.then((res) => {
									if (res && res.ok) count++;
								})
								.catch(() => {});
						});

						await Promise.allSettled(promises);
						await sleep(1000); // Sleep 1 second between batches to satisfy Telegram rate limits
					}

					// Notify the Admin when the background thread completes successfully
					await sendMessageHTML(
						chatId,
						`✅ <b>Broadcast Completed:</b> Successfully delivered to <b>${count}</b> of <b>${totalTargets}</b> active users.`,
						token,
					).catch(() => {});
				})(),
			);
			return;
		}

		case 'startcontest': {
			const now = Date.now();
			const durationMs = 5 * 24 * 60 * 60 * 1000; // Exact 5 Days (120 Hours)
			const endTs = now + durationMs;

			// Write timestamps to SQL
			await env.DB.prepare("INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES ('sys:referral_contest_start', ?)").bind(now).run();
			await env.DB.prepare("INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES ('sys:referral_contest_end', ?)").bind(endTs).run();

			let setupNotice = `✅ <b>Referral Contest successfully started!</b>\n\n`;
			setupNotice += `├ Start: <b>${new Date(now).toLocaleString('en-GB')}</b>\n`;
			setupNotice += `└ End: <b>${new Date(endTs).toLocaleString('en-GB')}</b>\n\n`;
			setupNotice += `📋 <b>Broadcast announcement template to copy:</b>\n\n`;
			setupNotice += `<code>/admin broadcast 📢 <b>REFERRAL CHAMPION CONTEST!</b>\n\nWe are launching an exclusive 5-day referral contest starting right now!\n\nThe rules are simple:\n• Bring in the most people in the next 5 days.\n• Check your rank live anytime via the 🏆 <b>Leaderboard</b>!\n\n🎁 <b>THE GRAND PRIZE:</b>\nThe person with the most successful recruits at the end of the 5 days will receive:\n✨ <b>350 TELEGRAM STARS 💎</b> sent directly to their account!\n\n📋 <b>HOW TO PARTICIPATE:</b>\n1. Copy your referral link from the Profile menu and share it.\n2. <b>Manual Entry Option:</b> If your friend registers directly without using your link, simply message the admin directly with the nicknames of all the new users you brought in, and we will manually credit your scoreboard!</code>`;

			return sendMessageHTML(chatId, setupNotice, token);
		}

		case 'refcampaign': {
			await sendMessageHTML(
				chatId,
				'🚀 <b>Launching Targeted Referral Campaign...</b>\n<i>Broadcasting in parallel batches to prevent timeouts...</i>',
				token,
			);

			const botUsername = env.BOT_USERNAME || 'PureTalkChatBot';
			const now = Date.now();

			// 1. BULK FETCH: Retrieve all completed profiles in a single optimized query
			const { results: users } = await env.DB.prepare(
				'SELECT id, bot_id, nickname, temp_name, gender, bot_lang, referral_code FROM users WHERE setup_completed = 1',
			).all();

			if (!users || users.length === 0) {
				return sendMessageHTML(chatId, '❌ No completed profiles found to target.', token);
			}

			globalThis.ctx.waitUntil(
				(async () => {
					let count = 0;
					const { chunkArray, sleep } = await import('../../lib/utils.js');

					// 2. CONCURRENT BATCHING: Group users into batches of 20 to prevent rate-limiting and timeouts
					const batches = chunkArray(users, 20);

					for (const batch of batches) {
						const promises = batch.map(async (row) => {
							const uid = row.id;
							let referralCode = row.referral_code;

							// Generate and save code on the fly if missing using a direct, lightweight update query
							if (!referralCode) {
								referralCode = `r${uid.slice(-6)}${Math.floor(Math.random() * 100)}`;
								await env.DB.prepare('UPDATE users SET referral_code = ? WHERE id = ?')
									.bind(referralCode, uid)
									.run()
									.catch(() => {});
							}

							const link = startLink(`ref_${referralCode}`);
							const isFemale = row.gender === 'w';

							let message = '';
							if (isFemale) {
								message =
									`📢 <b>Help Us Build a Safer PureTalk for Women 🌸</b>\n\n` +
									`PureTalk aims to be the safest anonymous space on Telegram. We actively moderate our rooms and enforce strict permanent bans on anyone engaging in harassment or bad behavior.\n\n` +
									`We know that women trust women more. To help us balance our community and fix our gender gap, we are launching an exclusive referral campaign just for you:\n\n` +
									`🎁 <b>Your Referral Rewards:</b>\n` +
									`• Invite a <b>Woman</b> ➡️ Earn <b>${coinRule('referral_women')} 🪙 PureCoins</b>!\n` +
									`• Invite a <b>Man</b> ➡️ Earn <b>${coinRule('referral')} 🪙 PureCoins</b>!\n\n` +
									`Tap to copy your personalized link below and share it with your friends:\n` +
									`<code>${link}</code>\n\n` +
									`<i>Thank you for helping us make PureTalk a better, safer space for everyone!</i>`;
							} else {
								message =
									`📢 <b>PureTalk Referral Campaign: Earn ${coinRule('referral')} 🪙 per Invite!</b>\n\n` +
									`Want to earn some quick coins for Poker, Blackjack, or custom profile badges? We are launching a massive referral campaign!\n\n` +
									`🎁 <b>Your Referral Reward:</b>\n` +
									`• For <b>every</b> new user you bring into the bot, you will receive a flat reward of <b>${coinRule('referral')} 🪙 PureCoins</b> credited instantly to your wallet when they finish onboarding!\n\n` +
									`Tap to copy your personalized link below and share it with your groups, channels, or friends:\n` +
									`<code>${link}</code>\n\n` +
									`<i>Start inviting now and climb the leaderboards!</i>`;
							}

							return sendMessageHTML(uid, message, token)
								.then(() => {
									count++;
								})
								.catch(() => {});
						});

						// Execute all 20 network requests concurrently
						await Promise.allSettled(promises);

						// Rest for 1.2 seconds between batches to strictly stay within Telegram's global rate-limit (30 reqs/sec)
						await sleep(1200);
					}

					await sendMessageHTML(
						chatId,
						`✅ <b>Referral Campaign Complete:</b> Successfully processed <b>${count}</b> of <b>${users.length}</b> users in parallel.`,
						token,
					).catch(() => {});
				})(),
			);
			return;
		}

		case 'airdrop': {
			const amount = parseInt(args[2], 10);
			const msgText = args.slice(3).join(' ').trim();

			if (isNaN(amount) || amount <= 0 || !msgText) {
				return sendMessageHTML(chatId, 'Usage: <code>/admin airdrop [amount] [custom message...]</code>', token);
			}

			// 🛡️ SECURITY & RETENTION: Select active recipients and their balances up front to avoid database reads inside the loop!
			const { results: targets } = await env.DB.prepare(
				`SELECT id, coins, bot_lang FROM users
				 WHERE state != 'deactivated'
				   AND id NOT IN (SELECT user_id FROM banned_users)`,
			).all();

			const activeUsersList = targets || [];
			const totalTargets = activeUsersList.length;

			if (totalTargets === 0) {
				return sendMessageHTML(chatId, '❌ No active users found to receive the airdrop.', token);
			}

			// Instantly reply to the Admin to prevent gateway request timeouts
			await sendMessageHTML(
				chatId,
				`🚀 <b>Initiating Parallel Airdrop...</b>\n\n` +
					`• Reward: <b>+${amount} 🪙</b>\n` +
					`• Recipients: <b>${totalTargets}</b> active users\n` +
					`• Message: <i>"${esc(msgText)}"</i>\n\n` +
					`<i>Updating database layers and dispatching notifications...</i>`,
				token,
			);

			// 1. Perform bulk relational database update in a single optimized query
			await env.DB.prepare(
				`UPDATE users
				 SET coins = coins + ?
				 WHERE state != 'deactivated'
				   AND id NOT IN (SELECT user_id FROM banned_users)`,
			)
				.bind(amount)
				.run();

			// 2. Log the total financial faucets in the economy
			const totalFaucet = amount * totalTargets;
			await trackEconomy(env, totalFaucet, 'econ_gen_grant');

			const { chunkArray, sleep } = await import('../../lib/utils.js');
			const { logTransaction } = await import('../../lib/db.js');

			const batches = chunkArray(activeUsersList, 25); // Process in parallel batches of 25
			let count = 0;

			globalThis.ctx.waitUntil(
				(async () => {
					for (const batch of batches) {
						const promises = batch.map(async (row) => {
							const uid = row.id;
							const oldCoins = row.coins || 0;
							const newCoins = oldCoins + amount; // Simple, instantaneous math!
							const langCode = row.bot_lang || 'en';

							const notice =
								`🎁 <b>Airdrop Received!</b>\n\n` +
								`You have been awarded <b>+${amount} 🪙 PureCoins</b>!\n\n` +
								`📝 Message from Admin:\n` +
								`<i>"${esc(msgText)}"</i>\n\n` +
								`New Balance: <b>${newCoins} 🪙</b>`;

							// Log individual transaction and send message
							await logTransaction(env, uid, amount, 'admin_airdrop').catch(() => {});

							return sendMessageHTML(uid, notice, token)
								.then((res) => {
									if (res && res.ok) count++;
								})
								.catch(() => {});
						});

						await Promise.allSettled(promises);
						await sleep(1000); // Sleep 1 second between batches to satisfy Telegram rate limits
					}

					// Notify the Admin when completed
					await sendMessageHTML(
						chatId,
						`✅ <b>Airdrop Completed successfully!</b>\n\n` +
							`• Successfully delivered to: <b>${count}</b> / <b>${totalTargets}</b> active users.\n` +
							`• Total coins distributed: <b>${count * amount} 🪙</b>.`,
						token,
					).catch(() => {});
				})(),
			);
			return;
		}

		case 'promptlocations': {
			await sendMessageHTML(
				chatId,
				'📢 <b>Starting Location Prompt Broadcast...</b>\n<i>Sending localized notifications to all unverified users...</i>',
				token,
			);

			let count = 0;

			for (const uid of allUsers) {
				const u = await getUser(env, uid);
				if (!u || !u.profile?.setupCompleted) continue;
				if (u.profile.location && u.profile.location.countryCode) continue;

				const lang = u.profile.botLang || 'en';
				let broadcastText = t(lang, 'msg_broadcast_location_prompt');

				if (broadcastText === 'msg_broadcast_location_prompt') {
					broadcastText =
						`🌍 <b>Regional Lobbies are Coming!</b>\n\n` +
						`We are launching new regional rooms based on where you live (such as the <b>Asia Hub</b>, <b>Europe Lounge</b>, or <b>India Club</b>)!\n\n` +
						`To unlock your region's private room and chat with users nearby, please set your country now. It takes only 5 seconds!\n\n` +
						`👇 Click the button below to set your location:`;
				}

				const btnLabel = t(lang, 'btn_set_location');
				const finalBtnLabel = btnLabel === 'btn_set_location' ? '🌍 Set My Location' : btnLabel;
				const buttons = [[{ text: finalBtnLabel, callback_data: 'edit_country' }]];

				await sendMessageHTML(uid, broadcastText, token, {
					reply_markup: { inline_keyboard: buttons },
				}).catch(() => {});

				count++;
				if (count % 25 === 0) await new Promise((r) => setTimeout(r, 1000));
			}

			return sendMessageHTML(chatId, `✅ Successfully prompted <b>${count}</b> users to verify their location.`, token);
		}

		// src/handlers/admin/comms.js -> replace your case 'pulse' block:

		case 'pulse': {
			const sub = (args[2] || '').toLowerCase();
			const now = Date.now();

			// 🎯 OPTIMIZED TARGETED INDIA PULSE CAMPAIGN
			if (sub === 'india') {
				await sendMessageHTML(
					chatId,
					'🇮🇳 <b>Starting High-Performance India Pulse Campaign...</b>\n<i>Pre-compiling candidate directory in a single D1 query...</i>',
					token,
				);

				const { getUser, saveUser, joinRoom } = await import('../../lib/db.js');
				const { dequeue } = await import('../../core/matching.js');
				const { leaveGroup } = await import('../../core/groups.js');
				const { announceJoin } = await import('../../ui/chat.js');
				const { getRoom } = await import('../../lib/db.js');
				const { chunkArray, sleep } = await import('../../lib/utils.js');

				// 1. High-Performance Single-Trip SQL query (Replaces 3,500 sequential selects with exactly 1)
				const { results: candidates } = await env.DB.prepare(
					`SELECT id, bot_id, state, group_id, country, location, bot_lang 
					 FROM users 
					 WHERE state != 'deactivated' AND COALESCE(group_only, 0) = 0
					   AND id NOT IN (SELECT user_id FROM banned_users)
				   AND id NOT IN (SELECT user_id FROM bots)`,
				).all();

				if (!candidates || candidates.length === 0) {
					return sendMessageHTML(chatId, '❌ No active users found to target.', token);
				}

				const targetLobbyId = 'lobby_india_sfw';
				const lobbyMeta = await getRoom(env, targetLobbyId);

				let ignoredCount = 0;
				let pulledCount = 0;
				let busyNudgedCount = 0;
				let idleNudgedCount = 0;

				// 2. Parallel Batching (Chunk into groups of 15 to respect Telegram's rate-limits while executing rapidly)
				const batches = chunkArray(candidates, 15);

				globalThis.ctx.waitUntil(
					(async () => {
						for (const batch of batches) {
							const promises = batch.map(async (row) => {
								const uid = row.id;

								// If already inside the India Lounge, ignore them
								if (row.group_id === targetLobbyId) {
									ignoredCount++;
									return;
								}

								const country = row.country;
								const hasCountry = !!country;

								const location = row.location ? JSON.parse(row.location) : null;
								const isIndiaSet = location?.countryCode === 'IN' || (country && country.toLowerCase().includes('india'));
								const isOtherCountrySet = hasCountry && !isIndiaSet;

								// RULE: For users who have set a DIFFERENT country, ignore them completely.
								if (isOtherCountrySet) {
									ignoredCount++;
									return;
								}

								const langCode = row.bot_lang || 'en';
								const isBusy = row.state === 'in_group' || row.state === 'in_1v1';
								const isIdleOrSearching = row.state === 'idle' || row.state === 'searching';

								if (isBusy) {
									// RULE: For all busy users, if they have no country set OR country is India:
									// Ask if they want to join.
									if (!hasCountry || isIndiaSet) {
										const menu = [
											[{ text: '🇮🇳 Yes, join Lounge', callback_data: 'nudge_join_india' }],
											[{ text: '💤 No', callback_data: 'noop' }],
										];

										let nudgeText = t(langCode, 'nudge_india_title_busy', {
											default: `🇮🇳 <b>PureTalk India Lounge Invitation!</b>\n\nWould you like to set your country to India and join the private <b>India Lounge 🇮🇳</b> to chat with other locals?`,
										});

										await sendMessageHTML(uid, nudgeText, token, { reply_markup: { inline_keyboard: menu } }).catch(() => {});
										busyNudgedCount++;
									} else {
										ignoredCount++;
									}
								} else if (isIdleOrSearching) {
									if (isIndiaSet) {
										// RULE: For users who are idle/searching and have their country set to India:
										// Pull them in there directly. Load their full profile only for this specific transition.
										let u = await getUser(env, uid);
										if (u) {
											u = migrateUser(u, uid, env.ADMIN_ID?.toString());

											if (u.groupId) {
												await leaveGroup(env, uid, u, token).catch(() => {});
											}
											if (u.partnerId) {
												const pData = await getUser(env, u.partnerId);
												if (pData && pData.partnerId === uid) {
													const pLang = pData.profile?.botLang || 'en';
													await sendMessageHTML(u.partnerId, t(pLang, 'msg_partner_left_queue'), token).catch(() => {});
													pData.state = 'idle';
													pData.partnerId = null;
													await saveUser(env, u.partnerId, pData);
												}
											}
											await dequeue(env, uid);

											u.state = 'in_group';
											u.groupId = targetLobbyId;
											u.partnerId = null;
											u.ghostSalt = Math.floor(Math.random() * 1000000);
											await saveUser(env, uid, u);

											const newRoster = await joinRoom(env, targetLobbyId, uid, langCode);

											const welcomeNotice = `🚀 <b>You've been moved!</b>\n\nBecause your location is set to India, you have been automatically placed into the private <b>India Lounge 🇮🇳</b> to chat with other locals. Enjoy!`;
											await sendMessageHTML(uid, welcomeNotice, token).catch(() => {});

											const metaDef = lobbyMeta || { topic: 'lobby_name_india', type: 'sfw', isLobby: true };
											await announceJoin(uid, u, newRoster, metaDef, token).catch(() => {});

											pulledCount++;
										}
									} else if (!hasCountry) {
										// RULE: For users who don't have a country set, ask them if they want to set their country to India and join.
										const menu = [
											[{ text: '🇮🇳 Yes, join Lounge', callback_data: 'nudge_join_india' }],
											[{ text: '💤 No', callback_data: 'noop' }],
										];

										let nudgeText = t(langCode, 'nudge_india_title_idle', {
											default: `🇮🇳 <b>Are you from India?</b>\n\nWould you like to set your country to India and join the private <b>India Lounge 🇮🇳</b> to chat with other locals?`,
										});

										await sendMessageHTML(uid, nudgeText, token, { reply_markup: { inline_keyboard: menu } }).catch(() => {});
										idleNudgedCount++;
									} else {
										ignoredCount++;
									}
								} else {
									ignoredCount++;
								}
							});

							await Promise.allSettled(promises);
							await sleep(1000); // 1-second delay between batches to stay within Telegram limits
						}

						// Report completion stats back to Admin
						let report = `🇮🇳 <b>India Pulse Campaign Complete!</b>\n\n`;
						report += `├ 🚜 Auto-Pulled (India set, Idle): <b>${pulledCount} users</b>\n`;
						report += `├ 📣 Nudged Busy (India/Unset, Active): <b>${busyNudgedCount} users</b>\n`;
						report += `├ 💬 Nudged Unset (Unset, Idle): <b>${idleNudgedCount} users</b>\n`;
						report += `└ 💤 Ignored (Other country/Already joined): <b>${ignoredCount} users</b>`;
						await sendMessageHTML(chatId, report, token).catch(() => {});
					})(),
				);
				return;
			}

			// Fallback configurations for SFW nudge triggers (Germany, Italy, etc.)
			const COUNTRY_CONFIGS = {
				germany: {
					name: 'Germany',
					code: 'DE',
					flag: '🇩🇪',
					lobbyId: 'lobby_germany_sfw',
					callback: 'nudge_join_germany',
					yesKey: 'btn_nudge_germany_yes',
					noKey: 'btn_nudge_germany_no',
					titleKey: 'nudge_germany_title',
				},
				italy: {
					name: 'Italy',
					code: 'IT',
					flag: '🇮🇹',
					lobbyId: 'lobby_italy_sfw',
					callback: 'nudge_join_italy',
					yesKey: 'btn_nudge_italy_yes',
					noKey: 'btn_nudge_italy_no',
					titleKey: 'nudge_italy_title',
				},
			};

			const config = COUNTRY_CONFIGS[sub];
			if (config) {
				const { name, flag, lobbyId, callback, yesKey, noKey, titleKey } = config;
				let count = 0;

				// Re-load full IDs directory
				const { getAllUserIds } = await import('../../lib/db.js');
				const allIds = await getAllUserIds(env, 5000);

				for (const uid of allIds) {
					const u = await getUser(env, uid);
					const hasNoCountry = !u?.profile?.country;

					if (u && (u.state === 'idle' || u.state === 'in_group') && hasNoCountry && u.groupId !== lobbyId) {
						const langCode = u.profile?.botLang || 'en';
						const menu = [
							[{ text: t(langCode, yesKey, { default: `${flag} Yes, join Lounge` }), callback_data: callback }],
							[{ text: t(langCode, noKey, { default: '💤 No' }), callback_data: 'noop' }],
						];

						let nudgeText = t(langCode, titleKey);
						if (nudgeText === titleKey) {
							nudgeText = `🌍 <b>Are you from ${name}?</b>\n\nWould you like to set your country to ${name} and join the private <b>${name} Lounge ${flag}</b> to chat with other locals?`;
						}

						await sendMessageHTML(uid, nudgeText, token, {
							reply_markup: { inline_keyboard: menu },
						}).catch(() => {});

						count++;
						if (count % 25 === 0) await new Promise((r) => setTimeout(r, 1000));
					}
				}
				return sendMessageHTML(chatId, `✅ ${name} Pulse sent to ${count} eligible users.`, token);
			}
			return sendMessageHTML(chatId, 'Usage: <code>/admin pulse [india/germany/italy]</code>', token);
		}
	}
}
