// src/handlers/callbacks/games/spin_bottle.js

import {
	getRoom,
	saveRoom,
	getUser,
	saveUser,
	trackEconomy,
	getRoomRoster,
	saveMsgMap,
	saveMsgLink,
	logTransaction,
	resolveIdentity,
} from '../../../lib/db.js';
import { sendMessageHTML, tg, answerCallback } from '../../../lib/telegram.js';
import { t } from '../../../config/locales.js';
import { compactDisplayName } from '../../../core/user.js';
import { spinBottle, getTaskByIndex, getNextTaskPair } from '../../../games/helpers.js';
import { SPIN_COST } from '../../../config/constants.js';

export async function handleSpinCallbacks(context) {
	const { env, user, data, chatId, token, msgId, cb, ctx } = context;
	const lang = user.profile.botLang || 'en';

	const userUuid = (await resolveIdentity(env, chatId)) || chatId.toString();

	if (data === 'game_spin') {
		const isGroup = !!user.groupId;
		const is1v1 = !!user.partnerId;

		if (!isGroup && !is1v1) {
			return answerCallback(cb.id, token, t(lang, 'err_not_in_chat'), true);
		}

		if ((user.wallet.coins || 0) < SPIN_COST) {
			return answerCallback(cb.id, token, t(lang, 'err_low_coins', { amount: SPIN_COST }), true);
		}
		let gid,
			roster,
			isNsfw,
			lastVictimId = null;

		if (isGroup) {
			gid = user.groupId;
			const meta = await getRoom(env, gid);
			const { getRoster } = await import('../../../core/groups.js');
			roster = await getRoster(env, gid);
			isNsfw = meta ? meta.type === 'nsfw' : false;
			lastVictimId = meta ? meta.lastVictimId : null;
		} else {
			const myID = String(userUuid);
			const pID = String(user.partnerId);
			const sorted = [myID, pID].sort();
			gid = `1v1:${sorted[0]}:${sorted[1]}`;
			roster = [`${myID}|${user.profile.botLang}`, `${pID}|Partner`];

			const victimRow = await env.DB.prepare('SELECT last_victim_id FROM room_game_states WHERE room_id = ?').bind(gid).first();
			lastVictimId = victimRow ? victimRow.last_victim_id : null;

			const partnerData = await getUser(env, pID);
			isNsfw = user.profile.nsfwEnabled && partnerData?.profile?.nsfwEnabled === true;
		}

		user.wallet.coins -= SPIN_COST;
		await logTransaction(env, userUuid, -SPIN_COST, 'spin_bottle_wager');
		await trackEconomy(env, SPIN_COST, 'sink');

		user.lastActiveInGroupTs = Date.now();
		await saveUser(env, userUuid, user);

		const victim = await spinBottle(env, gid, lastVictimId, roster);
		if (!victim) return answerCallback(cb.id, token, '❌ No players found.', true);

		if (isGroup) {
			const meta = await getRoom(env, gid);
			if (meta) {
				meta.lastVictimId = victim.id;
				await saveRoom(env, gid, meta);
			}
		} else {
			await env.DB.prepare(
				`INSERT INTO room_game_states (room_id, last_victim_id) VALUES (?, ?)
				 ON CONFLICT(room_id) DO UPDATE SET last_victim_id = excluded.last_victim_id`,
			)
				.bind(gid, victim.id)
				.run();
		}

		await sendMessageHTML(chatId, `💸 <b>-${SPIN_COST} 🪙</b> | Balance: <b>${user.wallet.coins} 🪙</b>`, token).catch(() => {});
		await answerCallback(cb.id, token, `🍾 Spinning...`);

		const isSpinnerGhost = user.ghostEnabled && (user.ghostUntil || 0) > Date.now();
		const isVictimGhost = victim.data.ghostEnabled && (victim.data.ghostUntil || 0) > Date.now();

		const { getNextTaskPair } = await import('../../../games/helpers.js');
		const { truthIdx, dareIdx } = await getNextTaskPair(env, gid, isNsfw);
		const vibe = isNsfw ? 'nsfw' : 'sfw';

		const { isBot } = await import('../../../platform/bots/rooms.js');
		const victimIsBot = await isBot(env, victim.id).catch(() => false);

		const broadcastPromises = roster.map(async (item) => {
			if (!item) return;
			const mId = item.split('|')[0];
			if (victimIsBot && mId === victim.id.toString()) return; // it gets its question as a room message below
			const m = await getUser(env, mId);
			if (!m) return;

			const mLang = m.profile?.botLang || 'en';
			const buttons = [];

			if (mId === victim.id.toString()) {
				buttons.push([
					{ text: t(mLang, 'btn_truth'), callback_data: `game_choice:truth:${truthIdx}:${vibe}:${gid}` },
					{ text: t(mLang, 'btn_dare'), callback_data: `game_choice:dare:${dareIdx}:${vibe}:${gid}` },
				]);
			}

			let spinnerName = '';
			if (isSpinnerGhost) {
				const { getObserverGhostIndex } = await import('../../../lib/db.js');
				const gIdx = getObserverGhostIndex(gid, userUuid, mId, user.ghostSalt || 0);
				spinnerName = `👻 <b>Ghost_${gIdx}</b>`;
			} else {
				spinnerName = compactDisplayName(user, mLang);
			}

			let vName = '';
			if (isVictimGhost) {
				const { getObserverGhostIndex } = await import('../../../lib/db.js');
				const gIdx = getObserverGhostIndex(gid, victim.id, mId, victim.data.ghostSalt || 0);
				vName = `👻 <b>Ghost_${gIdx}</b>`;
			} else {
				vName = compactDisplayName(victim.data, mLang);
			}

			return sendMessageHTML(
				mId,
				`${t(mLang, 'game_spin_title')}\n\n${t(mLang, 'game_spinner_action', { name: spinnerName })}\n${t(mLang, 'game_victim_selected', { name: vName })}`,
				token,
				{ reply_markup: buttons.length > 0 ? { inline_keyboard: buttons } : undefined },
			).catch(() => {});
		});

		if (victimIsBot) {
			// Bots can't press buttons in menus: choose for them, and ask them in the room.
			await Promise.allSettled(broadcastPromises);
			const type = Math.random() < 0.5 ? 'truth' : 'dare';
			const botUser = victim.data.id ? victim.data : await getUser(env, victim.id);
			await announceChoice(env, { ...botUser, id: victim.id }, type, type === 'truth' ? truthIdx : dareIdx, vibe, gid, token, ctx, { askBot: true });
			return;
		}
		if (ctx?.waitUntil) ctx.waitUntil(Promise.allSettled(broadcastPromises));
		return;
	}

	if (data.startsWith('game_choice:')) {
		const parts = data.split(':');
		const type = parts[1];
		const idx = parts[2];
		const vibe = parts[3];
		const gid = parts.slice(4).join(':');
		await announceChoice(env, { ...user, id: userUuid }, type, idx, vibe, gid, token, ctx);
		await tg('editMessageReplyMarkup', { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } }, token).catch(
			() => {},
		);
		return answerCallback(cb.id, token);
	}
}

/**
 * "X chose Truth: <task>" to everyone in the game. With askBot, X is a bot: it
 * gets the task as a room message naming it (bots only read what people say),
 * and its reply to that message goes back to the room.
 */
async function announceChoice(env, answerer, type, idx, vibe, gid, token, ctx, { askBot = false } = {}) {
	let roster;
	if (gid.startsWith('1v1')) {
		const ids = gid.split(':');
		roster = [ids[1], ids[2]];
	} else {
		const { getRoster } = await import('../../../core/groups.js');
		roster = await getRoster(env, gid);
	}
	const isAnsweringGhost = answerer.ghostEnabled && (answerer.ghostUntil || 0) > Date.now();
	const gGameId = `game_q_${Date.now()}_${String(answerer.id).slice(-4)}`;
	const meta = gid.startsWith('1v1') ? null : await getRoom(env, gid).catch(() => null);

	const choicePromises = roster.map(async (item) => {
		if (!item) return;
		const mId = item.includes('|') ? item.split('|')[0] : item;
		const m = await getUser(env, mId);
		if (!m) return;

		const mLang = m.profile?.botLang || 'en';
		const task = getTaskByIndex(type, idx, mLang, vibe === 'nsfw');

		if (askBot && mId === String(answerer.id)) {
			const name = answerer.profile?.nickname && answerer.profile.nickname !== 'identity_anon' ? answerer.profile.nickname : compactDisplayName(answerer, mLang);
			const text = `${name}, ${type === 'truth' ? 'truth' : 'dare'}: ${task}`;
			const res = await sendMessageHTML(mId, `🍾 <b>Spin the bottle</b>: ${text}`, token, {
				_meta: {
					kind: 'relay',
					scope: gid.startsWith('1v1') ? '1v1' : 'group',
					room_id: gid.startsWith('1v1') ? undefined : gid,
					room_type: vibe === 'nsfw' ? 'nsfw' : meta?.type || 'sfw',
					sender: { name: '🍾 Spin the bottle' },
					text,
				},
			}).catch(() => null);
			if (res?.result?.message_id) await saveMsgMap(env, gid, mId, res.result.message_id, gGameId);
			return;
		}

		const msgKey = type === 'truth' ? 'game_chose_truth' : 'game_chose_dare';
		const spinAgainBtn = [[{ text: `${t(mLang, 'btn_spin_again')} (${SPIN_COST} 🪙)`, callback_data: 'game_spin' }]];

		let finalAnswererName = '';
		if (isAnsweringGhost) {
			const { getObserverGhostIndex } = await import('../../../lib/db.js');
			const gIdx = getObserverGhostIndex(gid, answerer.id, mId, answerer.ghostSalt || 0);
			finalAnswererName = `👻 <b>Ghost_${gIdx}</b>`;
		} else {
			finalAnswererName = compactDisplayName(answerer, mLang);
		}

		const res = await sendMessageHTML(mId, t(mLang, msgKey, { name: finalAnswererName, task }), token, {
			reply_markup: { inline_keyboard: spinAgainBtn },
		});

		if (res?.result?.message_id) {
			await saveMsgLink(env, gid, gGameId, mId, res.result.message_id);
			await saveMsgMap(env, gid, mId, res.result.message_id, gGameId);
		}
	});

	if (ctx?.waitUntil) ctx.waitUntil(Promise.allSettled(choicePromises));
	else await Promise.allSettled(choicePromises);
}
