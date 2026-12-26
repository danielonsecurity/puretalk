// src/handlers/relay.js

import {
	saveMsgMap,
	saveMsgLink,
	getMsgLink,
	getMsgMap,
	saveRoom,
	getUser,
	getRoom,
	getRoomRoster,
	hasBlockConflict,
	isPartyMuted,
} from '../lib/db.js';
import { sendMessageHTML } from '../lib/telegram.js';
import { t } from '../config/locales.js';
import { getAiCode } from '../config/geo.js';
import { esc, sanitize, safeSlice, chunkArray, sleep } from '../lib/utils.js';
import { compactDisplayName, saveUser } from '../core/user.js';
import { isGenderNoise } from '../core/moderation.js'; // Shared moderation engine
import { translateText } from '../platform/translate.js';
import { relay1v1, relayGroup, getActionName } from './relay/transport.js';

export { isGenderNoise, getActionName };

/** Kept for existing importers; see platform/translate.js. */
export const translateTextWithRetry = translateText;

export async function handleRelay(msg, user, env, ctx) {
	const chatId = msg.chat.id.toString();
	const token = env.BOT_TOKEN;
	const text = msg.text || '';
	const originalMsgId = msg.message_id;
	const lang = user.profile?.botLang || 'en';

	const triggersWarning = isGenderNoise(text);
	// From a Telegram group (platform/telegram-groups): into that group's room, never back into
	// the group (its seat), only to bots when the sender may not talk across, and nothing about
	// the sender's own chat state changes (they may be in a 1-on-1 or another room meanwhile).
	const viaGroup = msg._groupRelay || null;


	// --- A. 1-ON-1 PRIVATE RELAY ---
	if (user.partnerId && !viaGroup) {
		const todayStr = new Date().toISOString().split('T')[0];
		await env.DB.prepare(
			`INSERT INTO economy_logs (date, type, amount) VALUES (?, 'msg_1v1', 1)
			 ON CONFLICT(date, type) DO UPDATE SET amount = amount + 1`,
		)
			.bind(todayStr)
			.run()
			.catch(() => {});

		const pId = user.partnerId;
		const { standInOf } = await import('../platform/federation/match.js');
		const remote = await standInOf(env, pId);
		if (remote?.active) {
			const { forwardToPeer } = await import('../platform/federation/match.js');
			await forwardToPeer(env, user, remote, msg);
			return true;
		}
		const partner = await getUser(env, pId);

		if (!partner || partner.state !== 'in_1v1' || partner.partnerId !== user.id) {
			user.state = 'idle';
			user.partnerId = null;
			await saveUser(env, chatId, user);

			const sLang = user.profile.botLang || 'en';
			await sendMessageHTML(chatId, t(sLang, 'msg_partner_lost'), token);
			return true;
		}

		msg._gMsgId ||= `gmsg_${Date.now()}_${user.id.slice(-4)}`;
		await relay1v1(msg, user, partner, env);

		// Bots both of them allow get their commands and trigger words (platform/bots/private.js).
		const { offerToBots } = await import('../platform/bots/private.js');
		const offered = offerToBots(env, user, partner, text, msg._gMsgId).catch((e) => console.error('[PRIVATE-BOTS]', e?.message || e));
		if (ctx?.waitUntil) ctx.waitUntil(offered);
		else await offered;

		if (triggersWarning) {
			let warnMsg = t(lang, 'msg_gender_noise_warn');
			if (warnMsg === 'msg_gender_noise_warn') {
				warnMsg = `⚠️ <b>Use /who to See Genders!</b>\n\nPlease don't ask for gender (M/F) in here! This bot automatically shares profile details so you can focus on real conversation.\n\n• Type <code>/who</code> to instantly inspect the age, gender, and country of everyone in this chat!\n• Type <code>/profile</code> to customize your own details.`;
			}
			await sendMessageHTML(chatId, warnMsg, token).catch(() => {});
		}
		return true;
	}

	// --- B. GROUP RELAY ---
	if (user.groupId || viaGroup) {
		const gId = viaGroup ? viaGroup.roomId : user.groupId;

		const GROUPS_TEMPORARILY_OFFLINE = false; // Set to false to end the experiment
		if (GROUPS_TEMPORARILY_OFFLINE && gId !== 'sfw_jail' && gId !== 'nsfw_jail') {
			const sLang = user.profile?.botLang || 'en';
			const offlineMsg =
				'⚠️ <b>Group chats and lobbies are temporarily offline!</b>\n\nWe are running a temporary experiment for the next couple of days, so everyone can connect in 1-on-1 private chats instead! ⚡\n\nGo back to the Main Menu and tap <b>Start 1v1</b> to find a partner!';
			await sendMessageHTML(chatId, offlineMsg, token).catch(() => {});

			// Eject them from the group chat so their state returns to idle
			const { leaveGroup } = await import('../core/groups.js');
			await leaveGroup(env, chatId, user, token).catch(() => {});

			user.state = 'idle';
			user.groupId = null;
			await saveUser(env, chatId, user);

			// Redirect them to the main menu
			const { showMainMenu } = await import('../ui/chat.js');
			await showMainMenu(chatId, token, user, null).catch(() => {});
			return true;
		}

		if (gId.startsWith('club_')) {
			// Payroll and the weekly club ranking (core/clubs.js).
			const { noteClubMessage } = await import('../core/clubs.js');
			ctx.waitUntil(noteClubMessage(env, gId, user.id).catch((e) => console.error('[CLUB-MSG]', e?.message)));
		}

		const { trackRoomActivity } = await import('../core/groups.js');
		ctx.waitUntil(trackRoomActivity(env, gId, token));

		const isMuted = await isPartyMuted(env, gId, user.id);
		if (isMuted) {
			const sLang = user.profile?.botLang || 'en';
			await sendMessageHTML(
				chatId,
				t(sLang, 'msg_party_muted_warning', {
					default: '🔇 <b>You are currently muted in this party!</b> Your messages are not delivered to others.',
				}),
				token,
			).catch(() => {});
			return true;
		}

		// Game checks
		const gameRow = await env.DB.prepare('SELECT status, phase FROM werewolf_games WHERE group_id = ?').bind(gId).first();
		const wwGame = gameRow ? { status: gameRow.status, phase: gameRow.phase, players: {} } : null;

		if (wwGame && wwGame.status === 'playing') {
			const playerRow = await env.DB.prepare('SELECT role, is_alive FROM werewolf_players WHERE group_id = ? AND user_id = ?')
				.bind(gId, user.id)
				.first();

			if (playerRow) {
				wwGame.players[user.id] = { role: playerRow.role, alive: !!playerRow.is_alive };
			}

			const me = wwGame.players[user.id];
			const sLang = user.profile?.botLang || 'en';

			if (me && !me.alive) {
				await sendMessageHTML(chatId, t(sLang, 'ww_err_dead'), token).catch(() => {});
				return true;
			}

			if (wwGame.phase === 'night' && me && me.alive) {
				const nightMuteMsg = t(sLang, 'ww_err_night_mute', { default: '🤫 <b>Quiet!</b> You cannot talk during the Night phase.' });
				await sendMessageHTML(chatId, nightMuteMsg, token).catch(() => {});
				return true;
			}
		}

		const todayStr = new Date().toISOString().split('T')[0];
		await env.DB.prepare(
			`INSERT INTO economy_logs (date, type, amount) VALUES (?, 'msg_grp', 1)
			 ON CONFLICT(date, type) DO UPDATE SET amount = amount + 1`,
		)
			.bind(todayStr)
			.run()
			.catch(() => {});

		const now = Date.now();
		const shouldSave = !viaGroup && now - (user.lastActiveInGroupTs || 0) > 60000;
		if (shouldSave) {
			user.lastActiveInGroupTs = now;
			user.lastActionTs = now; // 🎯 FIXED: Sync active timestamp on group relay [2]
		}

		const { getMasqGame } = await import('../lib/db.js');
		const masqGame = await getMasqGame(env.DB, gId);
		let nameLabel = compactDisplayName(user, user.profile.botLang || 'en');
		const { getBot } = await import('../platform/bots/index.js');
		if (viaGroup) nameLabel = `${nameLabel} <i>· 👥 ${esc(viaGroup.title)}</i>`;
		else if (await getBot(env, user.id)) nameLabel = `🤖 ${nameLabel}`;
		else {
			const { getFederatedAccount } = await import('../platform/federation/host.js');
			const fed = await getFederatedAccount(env, user.id);
			if (fed) nameLabel = `${nameLabel} <i>🌐${esc(fed.peer)}</i>`;
		}

		if (masqGame && (masqGame.status === 'playing' || masqGame.status === 'voting')) {
			const p = masqGame.players[user.id];
			if (p && p.mockUserId && !p.eliminated) {
				const maskOwner = masqGame.players[p.mockUserId];
				const maskName =
					maskOwner.realProfile.nickname !== 'identity_anon' && maskOwner.realProfile.nickname !== 'Anon'
						? maskOwner.realProfile.nickname
						: maskOwner.name;
				nameLabel = `🎭 <b>@${esc(maskName)}</b>`;
			}
		}

		const gMsgId = `gmsg_${Date.now()}_${user.id.slice(-4)}`;
		// A group member's message lives in the group's chat: map it under the group's seat, so
		// replies inside the group (to anyone's post) find it.
		const mapOwner = viaGroup ? viaGroup.seatId : user.id;
		await saveMsgMap(env, gId, mapOwner, originalMsgId, gMsgId);
		await saveMsgLink(env, gId, gMsgId, mapOwner, originalMsgId);

		const isGhostActive = user.ghostEnabled && (user.wallet?.isPremium || (user.ghostUntil || 0) > Date.now());

		ctx.waitUntil(
			(async () => {
				try {
					const meta = await getRoom(env, gId);
					if (!meta) return;
					const isNsfw = meta.type === 'nsfw';

					const throttleKey = `meta_limit:${gId}`;
					const limitRow = await env.DB.prepare('SELECT expires_at FROM cooldowns WHERE key = ? AND expires_at > ?')
						.bind(throttleKey, Date.now())
						.first();

					if (!limitRow) {
						await env.DB.prepare(`INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES (?, ?)`)
							.bind(throttleKey, Date.now() + 60000)
							.run();

						meta.lastActivityTs = Date.now();
						await saveRoom(env, gId, meta);
					}

					const roster = await getRoomRoster(env, gId);
					if (!roster || roster.length <= (viaGroup ? 0 : 1)) return;

					let globalReplyId = null;
					let replyPayload = null;

					if (msg.reply_to_message) {
						const replyMsgId = msg.reply_to_message.message_id;

						for (let attempt = 0; attempt < 3; attempt++) {
							globalReplyId = await getMsgMap(env, gId, viaGroup ? viaGroup.seatId : user.id, replyMsgId);
							if (globalReplyId) break;
							await sleep(150);
						}

						replyPayload = msg.reply_to_message;
					}

					if (msg.dice) {
						const sLang = user.profile.botLang || 'en';
						await sendMessageHTML(chatId, t(sLang, 'msg_free_roll_warn'), token).catch(() => {});
					}

					const { results: disabledRows } = await env.DB.prepare(
						'SELECT user_id FROM user_no_trans WHERE target_id = ? AND user_id IN (SELECT user_id FROM room_members WHERE room_id = ?)',
					)
						.bind(user.id, gId)
						.all();
					const disabledTransUserIds = new Set((disabledRows || []).map((r) => r.user_id));

					const uniqueMembers = new Map();
					const groupBots = viaGroup?.onlyBots ? await (await import('../platform/bots/index.js')).listBots(env) : null;
					for (const item of roster) {
						const [mId, mLang] = item.includes('|') ? item.split('|') : [item, 'en'];
						if (mId === user.id) continue;
						if (viaGroup && mId === viaGroup.seatId) continue; // the group saw it already
						if (groupBots && !(groupBots.has(mId) && groupBots.get(mId).kind !== 'tg_group')) continue; // no profile yet: bots only
						if (await hasBlockConflict(env, user.id, mId)) continue;

						uniqueMembers.set(mId, mLang);
					}

					const buckets = {};
					for (const [mId, mLang] of uniqueMembers) {
						const transDisabled = disabledTransUserIds.has(mId);
						const resolvedLang = transDisabled ? user.profile.botLang : mLang;

						const targetCode = resolvedLang !== user.profile.botLang ? getAiCode(resolvedLang) : getAiCode(user.profile.botLang);
						if (!buckets[targetCode]) buckets[targetCode] = { label: resolvedLang, ids: [] };
						buckets[targetCode].ids.push(mId);
					}

					let manualRH = '';
					if (replyPayload) {
						const rT = replyPayload.text || replyPayload.caption || '';
						const isTruth = rT.includes('💡') || rT.includes('TRUTH') || rT.includes(t(lang, 'label_truth'));
						const isDare = rT.includes('🔥') || rT.includes('DARE') || rT.includes(t(lang, 'label_dare'));

						if (isTruth || isDare) {
							const gameType = isTruth ? t(lang, 'label_truth') : t(lang, 'label_dare');
							manualRH = t(lang, 'msg_answered_game', { type: gameType });
						} else {
							const originalName = rT.match(/^(Y?\p{Emoji}|\s|🌟)*(.+?):/u)?.[1] || t(lang, 'label_someone');
							let body = rT.includes(':') ? rT.split(':').slice(1).join(':').trim() : rT;
							body = body.replace(/^(?:\p{Emoji}|\s|🌟)*|^\(Replying to.*?\)\n?|^\(Replying to.*?\):/gu, '').trim();
							if (replyPayload.sticker) body = t(lang, 'label_sticker');
							manualRH = t(lang, 'msg_reply_header', {
								name: esc(sanitize(originalName)),
								body: esc(sanitize(safeSlice(body, 20))),
							});
						}
					}

					const { resolveMentions } = await import('./relay/mentions.js');
					const mentions = await resolveMentions(env, msg.text || msg.caption || '', uniqueMembers.keys(), user, gId);
					const enrichedMsg = { ...msg, globalReplyId, _mentions: mentions };

					for (const bucket of Object.values(buckets)) {
						await relayGroup(enrichedMsg, user, bucket, gId, nameLabel, gMsgId, manualRH, isNsfw, env);
					}

					if (triggersWarning) {
						const chunks = chunkArray(roster, 15);
						for (const chunk of chunks) {
							const promises = chunk.map(async (item) => {
								const mId = item.split('|')[0];
								const mData = await getUser(env, mId);
								const mLang = mData?.profile?.botLang || 'en';

								let groupWarnMsg = t(mLang, 'msg_gender_noise_group_warn');
								if (groupWarnMsg === 'msg_gender_noise_group_warn') {
									groupWarnMsg = `⚠️ <b>Room Notice:</b>\n\nPlease don't ask for gender (M/F) or declare yours. Profile details are shared automatically!\n\n• Type <code>/who</code> to instantly see the age, gender, and country of everyone in this chat.\n• Type <code>/profile</code> to customize your own details.`;
								}
								return sendMessageHTML(mId, groupWarnMsg, token).catch(() => {});
							});
							await Promise.allSettled(promises);
							await sleep(100);
						}
					}
				} catch (fatal) {
					console.error('[BROADCAST-FATAL] Group Relay Crash:', fatal.message);
				}
			})(),
		);

		if (shouldSave) {
			await saveUser(env, chatId, user);
		}
		return true;
	}

	return false;
}
