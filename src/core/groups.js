// src/core/groups.js

import { getRoom, saveRoom, getRoomRoster, joinRoom, leaveRoom, getUser, saveUser, getActiveGroupIds, resolveIdentity } from '../lib/db.js';
import { sendMessageHTML } from '../lib/telegram.js';

import { t } from '../config/locales.js';
import { esc, sanitize, chunkArray, sleep } from '../lib/utils.js';
import { migrateUser } from './user.js';
import { startLink } from '../lib/links.js';
import { MAINTENANCE_COOLDOWN_MS, GROUP_ICEBREAKER_INTERVAL_MS, clampPartyCapacity } from '../config/constants.js';
import { getSmartIcebreakerKey } from './icebreakers.js';

export async function findOrCreateGroup(env, chatId, user, type = 'sfw', forceCreate = false) {
	const groups = await getActiveGroupIds(env);
	const validGroups = [];
	const fallbackGroups = [];

	if (!forceCreate) {
		for (const gId of groups) {
			const meta = await getRoom(env, gId);

			if (!meta || meta.isLobby || meta.isParty || meta.type !== type || gId.startsWith('club_')) continue;

			const isAvailable = meta.status === 'matching' || meta.status === 'filling' || meta.status === 'live';
			if (isAvailable) {
				const roster = await getRoomRoster(env, gId);
				const limit = meta.limitOverride || 5;

				if (roster.length < limit && !roster.some((entry) => entry.startsWith(chatId.toString()))) {
					const myBlocked = user.blocked || [];
					let conflict = false;
					for (const entry of roster) {
						const mId = entry.split('|')[0];
						if (myBlocked.includes(mId)) {
							conflict = true;
							break;
						}
						const mData = await getUser(env, mId);
						if (mData?.blocked?.includes(chatId.toString())) {
							conflict = true;
							break;
						}
					}

					if (!conflict) {
						const isSkippedRow = await env.DB.prepare('SELECT 1 FROM group_skips WHERE user_id = ? AND room_id = ? LIMIT 1')
							.bind(chatId.toString(), gId)
							.first();

						const isSkipped = !!isSkippedRow;

						if (!isSkipped) {
							validGroups.push({ id: gId, count: roster.length, meta });
						} else {
							fallbackGroups.push({ id: gId, count: roster.length, meta });
						}
					}
				}
			}
		}
	}

	if (validGroups.length > 0) {
		validGroups.sort((a, b) => b.count - a.count);
		return { groupId: validGroups[0].id, meta: validGroups[0].meta, isNew: false };
	}

	if (fallbackGroups.length > 0) {
		fallbackGroups.sort((a, b) => b.count - a.count);
		await env.DB.prepare('DELETE FROM group_skips WHERE user_id = ? AND room_id = ?').bind(chatId.toString(), fallbackGroups[0].id).run();
		return { groupId: fallbackGroups[0].id, meta: fallbackGroups[0].meta, isNew: false };
	}

	const newId = `group_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
	const newMeta = {
		createdAt: Date.now(),
		type: type,
		topic: 'ib_gen_0',
		status: 'matching',
		lastActivityTs: Date.now(),
	};

	await saveRoom(env, newId, newMeta);
	return { groupId: newId, meta: newMeta, isNew: true };
}

export async function joinGroup(env, groupId, chatId, lang = 'en') {
	// 🛠️ TEMPORARY EXPERIMENT: Disable core group joins
	const GROUPS_TEMPORARILY_OFFLINE = false; // Set to false to end the experiment
	if (GROUPS_TEMPORARILY_OFFLINE && groupId !== 'sfw_jail' && groupId !== 'nsfw_jail') {
		const botToken = env.BOT_TOKEN;
		const offlineMsg =
			'⚠️ <b>Group chats and lobbies are temporarily offline!</b>\n\nWe are running a temporary experiment for the next couple of days, so everyone can connect in 1-on-1 private chats instead! ⚡\n\nGo back to the Main Menu and tap <b>Start 1v1</b> to find a partner!';
		await sendMessageHTML(chatId, offlineMsg, botToken).catch(() => {});
		return []; // Return empty roster to safely short-circuit joining steps
	}

	return await joinRoom(env, groupId, chatId, lang);
}

export async function leaveGroup(env, chatId, user, token) {
	const groupId = user.groupId;
	if (!groupId) return;

	user.ghostSalt = Math.floor(Math.random() * 1000000);

	const botToken = token || env.BOT_TOKEN;
	const roster = await getRoomRoster(env, groupId);

	const userUuid = await resolveIdentity(env, chatId);
	const userKey = userUuid || chatId.toString();

	const myEntry = roster.find((item) => String(item).startsWith(`${userKey}|`)) || roster.find((item) => String(item) === userKey);
	if (!myEntry) return;

	const remaining = roster.filter((item) => item !== myEntry);
	const { getLobbyIds } = await import('../config/lobbies.js');

	// .first() is the row itself (it used to be read as { results }, so every room said "/5").
	const meta = await env.DB.prepare('SELECT type, is_party, limit_override FROM rooms WHERE id = ?').bind(groupId).first();

	const isLobby = getLobbyIds().includes(groupId);
	const limit = meta?.limit_override || (isLobby ? 100 : meta?.is_party ? 10 : 5);

	// Game cleanups
	const wwGameRow = await env.DB.prepare('SELECT * FROM werewolf_games WHERE group_id = ?').bind(groupId).first();
	if (wwGameRow) {
		const pIdStr = chatId.toString();
		if (wwGameRow.status === 'lobby') {
			await env.DB.prepare('DELETE FROM werewolf_players WHERE group_id = ? AND user_id = ?').bind(groupId, pIdStr).run();
			const ENTRY_COST = 15;
			await env.DB.prepare('UPDATE werewolf_games SET pot = MAX(0, pot - ?) WHERE group_id = ?').bind(ENTRY_COST, groupId).run();

			const { getWwGame, updateLobbyCards } = await import('../games/werewolf.js');
			const updatedGame = await getWwGame(env.DB, groupId);
			if (updatedGame) {
				await updateLobbyCards(env, updatedGame, botToken);
			}
		} else if (wwGameRow.status === 'playing') {
			const { handlePlayerWwExit } = await import('../games/werewolf.js');
			await handlePlayerWwExit(env, groupId, chatId, botToken);
		}
	}

	const masqGameRow = await env.DB.prepare('SELECT * FROM masquerade_games WHERE room_id = ?').bind(groupId).first();
	if (masqGameRow) {
		const pIdStr = chatId.toString();
		if (masqGameRow.status === 'lobby') {
			await env.DB.prepare('DELETE FROM masquerade_players WHERE room_id = ? AND user_id = ?').bind(groupId, pIdStr).run();
			const ENTRY_COST = 15;
			await env.DB.prepare('UPDATE masquerade_games SET pot = MAX(0, pot - ?) WHERE room_id = ?').bind(ENTRY_COST, groupId).run();

			const { getMasqGame } = await import('../lib/db.js');
			const { broadcastMasqLobbyUpdate } = await import('../games/masquerade.js');
			const updatedGame = await getMasqGame(env.DB, groupId);
			if (updatedGame) {
				await broadcastMasqLobbyUpdate(env, updatedGame, botToken);
			}
		} else if (masqGameRow.status === 'playing' || masqGameRow.status === 'voting') {
			const { handlePlayerMasqExit } = await import('../games/masquerade.js');
			await handlePlayerMasqExit(env, groupId, chatId, botToken);
		}
	}

	await leaveRoom(env, groupId, chatId);

	const isGhostLeaving = user.ghostEnabled && (user.wallet?.isPremium || (user.ghostUntil || 0) > Date.now());
	if (isGhostLeaving) return;

	const { getFilteredRoomCount } = await import('../lib/db.js');
	const filteredCount = await getFilteredRoomCount(env, groupId);

	const rawName =
		user.profile?.nickname && user.profile.nickname !== 'identity_anon' && user.profile.nickname !== 'Anon'
			? user.profile.nickname
			: user.tempName || 'identity_anon';
	const safeName = esc(sanitize(rawName));

	if (remaining.length === 0) return;

	// Every member is addressed by user id; tg() delivers on Telegram or web.
	for (const chunk of chunkArray(remaining, 15)) {
		const promises = chunk.map(async (item) => {
			const [targetId, tLang = 'en'] = item.split('|');
			const finalName = safeName === 'identity_anon' ? t(tLang, 'identity_anon') : safeName;
			const leaveMsgText = t(tLang, 'msg_user_left_group', { name: finalName, count: filteredCount, max: limit });
			return sendMessageHTML(targetId, leaveMsgText, botToken, {
				_meta: { kind: 'system', room_event: 'leave', room_id: groupId },
			}).catch(() => {});
		});
		await Promise.allSettled(promises);
		await sleep(100);
	}
}

export async function getRoster(env, groupId) {
	return await getRoomRoster(env, groupId);
}

export async function getMeta(env, groupId) {
	const meta = await getRoom(env, groupId);
	return meta || { topic: 'default_topic' };
}

export async function cleanGroups(env) {
	const groups = await getActiveGroupIds(env);
	let removed = 0;

	for (const gId of groups) {
		const roster = await getRoomRoster(env, gId);
		if (!roster || roster.length === 0) {
			await env.DB.batch([
				env.DB.prepare('DELETE FROM rooms WHERE id = ?').bind(gId),
				env.DB.prepare('DELETE FROM room_members WHERE room_id = ?').bind(gId),
			]);
			removed++;
		}
	}
	return { removed, totalLeft: groups.length - removed };
}

export async function handleGroupHeartbeat(env, force = false) {
	const groups = await getActiveGroupIds(env);
	const now = Date.now();
	const { getLobbyIds } = await import('../config/lobbies.js');
	const lobbies = getLobbyIds();

	// Telegram groups whose admins switched the prompts off (/puretalk).
	const { results: quiet } = await env.DB.prepare('SELECT room_id FROM tg_groups WHERE prompts = 0').all();
	const noPrompts = new Set((quiet || []).map((r) => r.room_id));

	for (const gId of groups) {
		if (noPrompts.has(gId)) continue;
		const meta = await getRoom(env, gId);
		if (!meta) continue;

		const rosterIds = await getRoomRoster(env, gId);
		const isLobby = lobbies.includes(gId);

		if (rosterIds.length < 2) continue;

		let lastIce = 0;
		if (meta.lastIcebreakerTs !== undefined && meta.lastIcebreakerTs !== null) {
			const parsed = parseInt(meta.lastIcebreakerTs, 10);
			if (!isNaN(parsed)) lastIce = parsed;
		}

		if (!force && now - lastIce < GROUP_ICEBREAKER_INTERVAL_MS) {
			continue;
		}

		if (!isLobby) {
			const lastActivity = meta.lastActivityTs || meta.createdAt || 0;
			if (!force && now - lastActivity > 4 * 60 * 60 * 1000) continue;
			const isBotTopic = (meta.topic || '').startsWith('ib_');
			const isStaleTopic = now - lastActivity > 2 * 60 * 60 * 1000;
			if (!force && !isBotTopic && !isStaleTopic && meta.topic) continue;
		}

		const rosterUsers = [];
		for (const item of rosterIds) {
			const uid = item.split('|')[0];
			let u = await getUser(env, uid);
			if (u) {
				u = migrateUser(u, uid, env.ADMIN_ID?.toString());
				u.id = uid;
				rosterUsers.push(u);
			}
		}

		if (rosterUsers.length < 2) continue;

		const ibKey = getSmartIcebreakerKey(rosterUsers, meta.type === 'nsfw');
		meta.topic = ibKey;
		meta.lastIcebreakerTs = now;
		await saveRoom(env, gId, meta);

		for (const user of rosterUsers) {
			const lang = user.profile?.botLang || 'en';
			const promptBody = t(lang, ibKey);
			if (promptBody !== ibKey)
				await sendMessageHTML(user.id, `${t(lang, 'msg_group_prompt_header')}\n\n${promptBody}`, env.BOT_TOKEN).catch(() => {});
		}
	}
}

export async function purgeStaleGroups(env, token, forceTimer = false) {
	const now = Date.now();

	const purgeTsRow = await env.DB.prepare('SELECT expires_at FROM cooldowns WHERE key = ?').bind('sys:last_purge_ts').first();
	const lastPurge = purgeTsRow ? purgeTsRow.expires_at : 0;

	if (!forceTimer && now - lastPurge < MAINTENANCE_COOLDOWN_MS) return;

	const activeGroups = await getActiveGroupIds(env);
	let groupsDissolved = 0;
	const { getLobbyIds } = await import('../config/lobbies.js');
	const lobbies = getLobbyIds();

	const activeSfwIds = [];
	const activeNsfwIds = [];
	const ghostUserIds = [];

	const temporaryGroups = activeGroups.filter((gId) => !lobbies.includes(gId) && !gId.startsWith('club_')).slice(0, 40);

	for (const gId of temporaryGroups) {
		const roster = await getRoomRoster(env, gId);
		if (!roster || roster.length === 0) {
			await env.DB.batch([
				env.DB.prepare('DELETE FROM rooms WHERE id = ?').bind(gId),
				env.DB.prepare('DELETE FROM room_members WHERE room_id = ?').bind(gId),
			]);
			continue;
		}

		const meta = await getRoom(env, gId);
		if (!meta) continue;

		const silenceTime = now - (meta.lastActivityTs || meta.createdAt || 0);

		if (gId.startsWith('party_') && silenceTime > 6 * 60 * 60 * 1000) {
			for (const uid of roster.map((r) => r.split('|')[0])) {
				let u = await getUser(env, uid);
				if (u) {
					u.state = 'idle';
					u.groupId = null;
					await saveUser(env, uid, u);
					const lang = u.profile?.botLang || 'en';
					await sendMessageHTML(uid, t(lang, 'msg_party_ended_inactivity'), token).catch(() => {});
				}
			}
			await env.DB.batch([
				env.DB.prepare('DELETE FROM rooms WHERE id = ?').bind(gId),
				env.DB.prepare('DELETE FROM room_members WHERE room_id = ?').bind(gId),
			]);
			groupsDissolved++;
			continue;
		}

		const roomType = meta.type || 'sfw';
		const isNewRoom = now - (meta.createdAt || 0) < 12 * 60 * 60 * 1000;

		for (const entry of roster) {
			const mId = entry.split('|')[0];
			let u = await getUser(env, mId);
			if (u && u.groupId === gId) {
				const lastActiveInGroup = u.lastActiveInGroupTs || 0;
				const spokeRecently = now - lastActiveInGroup < 12 * 60 * 60 * 1000;
				const isSearching = u.state === 'searching_group';

				const isActivePlayer = spokeRecently || isSearching || isNewRoom;

				if (isActivePlayer) {
					if (roomType === 'nsfw') {
						activeNsfwIds.push(mId);
					} else {
						activeSfwIds.push(mId);
					}
				} else {
					ghostUserIds.push(mId);
				}
			}
		}

		await env.DB.batch([
			env.DB.prepare('DELETE FROM rooms WHERE id = ?').bind(gId),
			env.DB.prepare('DELETE FROM room_members WHERE room_id = ?').bind(gId),
		]);
		groupsDissolved++;
	}

	const { announceJoin } = await import('../ui/chat.js');
	const { saveUser: sUsr } = await import('./user.js');

	const reallocateActivePool = async (userIds, type) => {
		const N = userIds.length;
		const numGroups = Math.floor(N / 4);
		const leftovers = N % 4;

		const buckets = [];
		const fallbackToIdle = [];

		if (numGroups === 0) {
			fallbackToIdle.push(...userIds);
		} else {
			for (let i = 0; i < numGroups; i++) buckets.push([]);
			let ptr = 0;
			for (let i = 0; i < numGroups; i++) {
				for (let j = 0; j < 4; j++) {
					buckets[i].push(userIds[ptr++]);
				}
			}
			for (let i = 0; i < leftovers; i++) {
				buckets[i % numGroups].push(userIds[ptr++]);
			}
		}

		for (const bucket of buckets) {
			const newGId = `group_reorg_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
			const cleanRoster = [];

			const meta = {
				createdAt: Date.now(),
				type: type,
				topic: getSmartIcebreakerKey([], type === 'nsfw'),
				status: 'live',
				lastActivityTs: Date.now(),
			};

			for (const uid of bucket) {
				let u = await getUser(env, uid);
				if (u) {
					u = migrateUser(u, uid, env.ADMIN_ID?.toString());

					if (u.groupId) {
						await leaveGroup(env, uid, u, token).catch(() => {});
					}
					await (await import('./matching.js')).dequeue(env, uid);

					u.state = 'in_group';
					u.groupId = newGId;
					u.partnerId = null;
					u.ghostSalt = Math.floor(Math.random() * 1000000);
					await sUsr(env, uid, u);

					cleanRoster.push(`${uid}|${u.profile?.botLang || 'en'}`);
				}
			}

			if (cleanRoster.length > 0) {
				await saveRoom(env, newGId, meta);
				for (const entry of cleanRoster) {
					const [uid, uLang] = entry.split('|');
					await joinRoom(env, newGId, uid, uLang);
				}

				for (const entry of cleanRoster) {
					const uid = entry.split('|')[0];
					const uData = await getUser(env, uid);
					const lang = uData?.profile?.botLang || 'en';

					const alertText = t(lang, 'msg_group_active_reshuffle_alert', {
						default:
							'🔄 <b>Active Reshuffle:</b> To keep chats highly engaging, we have automatically filtered out inactive accounts and grouped all active players together! Chat away!',
					});

					await sendMessageHTML(uid, alertText, token).catch(() => {});
					await announceJoin(uid, uData, cleanRoster, meta, token).catch(() => {});
				}
				await new Promise((r) => setTimeout(r, 1000));
			}
		}

		for (const uid of fallbackToIdle) {
			let u = await getUser(env, uid);
			if (u) {
				u.state = 'idle';
				u.groupId = null;
				await sUsr(env, uid, u);
				const lang = u.profile?.botLang || 'en';
				await sendMessageHTML(uid, t(lang, 'msg_group_expired'), token).catch(() => {});
			}
		}
	};

	for (const uid of ghostUserIds) {
		let u = await getUser(env, uid);
		if (u) {
			u.state = 'idle';
			u.groupId = null;
			await sUsr(env, uid, u);
			const lang = u.profile?.botLang || 'en';
			await sendMessageHTML(
				uid,
				t(lang, 'msg_group_expired_ghost', {
					default:
						'💤 <b>Group Expired:</b> Your room has been closed due to silence. Click search again whenever you are ready to find active chatters!',
				}),
				token,
			).catch(() => {});
		}
	}

	if (activeSfwIds.length > 0) await reallocateActivePool(activeSfwIds, 'sfw');
	if (activeNsfwIds.length > 0) await reallocateActivePool(activeNsfwIds, 'nsfw');

	await env.DB.prepare('INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES (?, ?)').bind('sys:last_purge_ts', now).run();
}

export async function createPartyRoom(env, hostId, botId, topic, type = 'sfw', delayMins = 0, capacity = null) {
	const partyId = `party_${Date.now()}_${botId || 'u_anon'}`;
	const meta = {
		createdAt: Date.now(),
		hostId: hostId.toString(),
		type: type,
		isParty: true,
		topic: topic,
		startTime: Date.now() + delayMins * 60 * 1000,
		status: delayMins === 0 ? 'live' : 'scheduled',
		rsvpList: [hostId.toString()],
		lastActivityTs: Date.now(),
	};
	// A host may set the party's size (2–100); left out, it opens at the default (MAX_PARTY_SIZE).
	const cap = clampPartyCapacity(capacity);
	if (cap !== null) meta.limitOverride = cap;
	await saveRoom(env, partyId, meta);
	// The host is going too: they get the "starting now" message with everyone else.
	if (delayMins > 0) {
		const { addPartyRsvp, resolveIdentity: resolve } = await import('../lib/db.js');
		await addPartyRsvp(env, partyId, (await resolve(env, hostId)) || hostId).catch(() => {});
	}
	return { partyId, meta };
}

export async function processScheduledParties(env) {
	const groups = await getActiveGroupIds(env);
	const now = Date.now();
	for (const gId of groups) {
		if (!gId.startsWith('party_')) continue;
		const meta = await getRoom(env, gId);
		if (meta && meta.status === 'scheduled' && now >= meta.startTime) {
			meta.status = 'live';
			meta.lastActivityTs = now;
			await saveRoom(env, gId, meta);

			const link = startLink(`${gId}`);

			const { getPartyRsvpRoster } = await import('../lib/db.js');
			const roster = await getPartyRsvpRoster(env, gId);

			for (const item of roster) {
				const uid = item.split('|')[0];
				const u = await getUser(env, uid);
				const lang = u?.profile?.botLang || 'en';
				await sendMessageHTML(uid, t(lang, 'msg_party_starting_now', { topic: meta.topic, link }), env.BOT_TOKEN, {
					reply_markup: { inline_keyboard: [[{ text: t(lang, 'btn_enter_party'), url: link }]] },
				});
			}
		}
	}
}

export async function announceJoinToGroup(env, groupId, user, roster, meta, token, currentChatId) {
	const botToken = token || env.BOT_TOKEN;
	const { PERMANENT_LOBBIES } = await import('../config/lobbies.js');
	const isLobby = meta.isLobby || PERMANENT_LOBBIES.some((l) => l.id === groupId);
	const limit = meta.limitOverride || (isLobby ? 100 : meta.isParty ? 10 : 5);

	const isGhostEntering = user.ghostEnabled && (user.wallet?.isPremium || (user.ghostUntil || 0) > Date.now());
	if (isGhostEntering) return;

	const rawName =
		user.profile?.nickname && user.profile.nickname !== 'identity_anon' && user.profile.nickname !== 'Anon'
			? user.profile.nickname
			: user.tempName || 'identity_anon';
	const safeName = esc(sanitize(rawName));

	const resolvedUuid = await resolveIdentity(env, currentChatId || user.id);
	const senderTID = resolvedUuid || (currentChatId || user.id || '').toString();

	const existingMembers = roster.filter((item) => item && item.split('|')[0] !== senderTID);
	if (existingMembers.length === 0) return;
	// Bots in the room (e.g. the welcome bot) can tell people from other bots.
	const joinerIsBot = !!(await (await import('../platform/bots/index.js')).getBot(env, senderTID));

	const { getFilteredRoomCount } = await import('../lib/db.js');
	const filteredCountOnJoin = await getFilteredRoomCount(env, groupId);

	for (const chunk of chunkArray(existingMembers, 15)) {
		const promises = chunk.map(async (item) => {
			const [targetId, tLang = 'en'] = item.split('|');
			const finalName = safeName === 'identity_anon' ? t(tLang, 'identity_anon') : safeName;
			// A room-entry line from the shop (core/shop.js) replaces the plain "joined".
			const entry = user?.entryStyle && (user.entryUntil || 0) > Date.now() ? user.entryStyle : null;
			const joinMsgText = entry
				? `${t(tLang, entry, { name: `<b>${finalName}</b>` })} (${filteredCountOnJoin}/${limit})`
				: t(tLang, 'msg_group_joined', { name: finalName, count: filteredCountOnJoin, max: limit });
			return sendMessageHTML(targetId, joinMsgText, botToken, {
				_meta: { kind: 'system', room_event: 'join', room_id: groupId, room_type: meta.type === 'nsfw' ? 'nsfw' : 'sfw', user: { name: finalName === t(tLang, 'identity_anon') ? null : sanitize(rawName), is_bot: joinerIsBot } },
			}).catch(() => {});
		});
		await Promise.allSettled(promises);
		await sleep(100);
	}
}

export async function trackRoomActivity(env, groupId, token) {
	const now = Date.now();

	const cooldownKey = `room_alert_cooldown:${groupId}`;
	const cooldownRow = await env.DB.prepare('SELECT 1 FROM cooldowns WHERE key = ? AND expires_at > ?').bind(cooldownKey, now).first();

	if (cooldownRow) return;

	const startKey = `room_activity_start:${groupId}`;
	const countKey = `room_activity_count:${groupId}`;

	const startRow = await env.DB.prepare('SELECT expires_at FROM cooldowns WHERE key = ?').bind(startKey).first();
	const startTime = startRow ? startRow.expires_at : 0;

	if (startTime === 0) {
		await env.DB.batch([
			env.DB.prepare('INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES (?, ?)').bind(startKey, now),
			env.DB.prepare('INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES (?, ?)').bind(countKey, 1),
		]);
		return;
	}

	const countRow = await env.DB.prepare('SELECT expires_at FROM cooldowns WHERE key = ?').bind(countKey).first();
	const currentCount = countRow ? countRow.expires_at : 0;
	const nextCount = currentCount + 1;

	await env.DB.prepare('UPDATE cooldowns SET expires_at = ? WHERE key = ?').bind(nextCount, countKey).run();

	const { ROOM_ACTIVITY_MIN_TIME_MS, ROOM_ACTIVITY_MIN_MSGS, ROOM_ALERT_COOLDOWN_MS } = await import('../config/constants.js');

	if (now - startTime >= ROOM_ACTIVITY_MIN_TIME_MS && nextCount >= ROOM_ACTIVITY_MIN_MSGS) {
		await env.DB.prepare('INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES (?, ?)')
			.bind(cooldownKey, now + ROOM_ALERT_COOLDOWN_MS)
			.run();

		await env.DB.batch([
			env.DB.prepare('DELETE FROM cooldowns WHERE key = ?').bind(startKey),
			env.DB.prepare('DELETE FROM cooldowns WHERE key = ?').bind(countKey),
		]);

		await notifyRoomActivity(env, groupId, token);
	}
}

export async function notifyRoomActivity(env, groupId, token) {
	const now = Date.now();
	const { getRoom } = await import('../lib/db.js');
	const meta = await getRoom(env, groupId);
	if (!meta) return;

	const isNsfw = meta.type === 'nsfw';
	const { getRoomRoster, getUser } = await import('../lib/db.js');
	const roster = await getRoomRoster(env, groupId);

	const { results: idleUsers } = await env.DB.prepare(
		`SELECT id FROM users
		 WHERE state = 'idle' AND nsfw_enabled = ?
		 ORDER BY last_action_ts DESC`,
	)
		.bind(isNsfw ? 1 : 0)
		.all();

	if (!idleUsers || idleUsers.length === 0) return;

	const { USER_ROOM_ALERT_COOLDOWN_MS, ROOM_ALERT_BATCH_SIZE, ROOM_ALERT_BATCH_SLEEP_MS } = await import('../config/constants.js');

	let candidates = [];
	for (const row of idleUsers) {
		const uid = row.id;

		const userCooldownKey = `last_room_alert_to:${uid}`;
		const userCooldownRow = await env.DB.prepare('SELECT 1 FROM cooldowns WHERE key = ? AND expires_at > ?')
			.bind(userCooldownKey, now)
			.first();

		if (userCooldownRow) continue;

		const uData = await getUser(env, uid);
		if (!uData) continue;

		if (uData.groupId === groupId) continue;

		candidates.push({ id: uid, u: uData });
	}

	if (candidates.length === 0) return;

	const { chunkArray, sleep } = await import('../lib/utils.js');
	const { PERMANENT_LOBBIES } = await import('../config/lobbies.js');

	const lobbyDef = PERMANENT_LOBBIES.find((l) => l.id === groupId);

	const batches = chunkArray(candidates, ROOM_ALERT_BATCH_SIZE);

	for (const batch of batches) {
		const promises = batch.map(async (cand) => {
			const lang = cand.u.profile?.botLang || 'en';
			const botUsername = env.BOT_USERNAME || 'PureTalkBot';
			const link = startLink(`${groupId}`);

			const roomName = lobbyDef ? t(lang, lobbyDef.name_key) : meta.isParty ? t(lang, 'label_room_party') : t(lang, 'label_room_group');

			let topicDisplay = esc(roomName);

			if (meta.topic && meta.topic !== lobbyDef?.name_key) {
				const rawTopic = meta.topic.startsWith('ib_') || meta.topic.startsWith('lobby_name_') ? t(lang, meta.topic) : meta.topic;

				if (rawTopic && rawTopic !== roomName) {
					topicDisplay = `${esc(roomName)} (<i>${esc(rawTopic)}</i>)`;
				}
			}

			const text = t(lang, 'msg_room_activity_alert', {
				room: topicDisplay,
				count: roster.length,
			});

			const buttons = [[{ text: t(lang, 'btn_join_active_room', { default: '💬 Enter Chat' }), url: link }]];

			await env.DB.prepare('INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES (?, ?)')
				.bind(`last_room_alert_to:${cand.id}`, now + USER_ROOM_ALERT_COOLDOWN_MS)
				.run();

			return sendMessageHTML(cand.id, text, token, { reply_markup: { inline_keyboard: buttons } }).catch(() => {});
		});

		await Promise.allSettled(promises);
		await sleep(ROOM_ALERT_BATCH_SLEEP_MS);
	}
}

export async function sweepInactiveRoomMembers(env, token) {
	const { GROUP_INACTIVITY_KICK_MS } = await import('../config/constants.js');
	const timeout = GROUP_INACTIVITY_KICK_MS || 2 * 24 * 60 * 60 * 1000;
	const now = Date.now();

	try {
		const { results } = await env.DB.prepare(
			"SELECT id FROM users WHERE state = 'in_group' AND group_id IS NOT NULL AND last_action_ts > 0 AND (? - last_action_ts) > ? AND id NOT IN (SELECT user_id FROM bots)",
		)
			.bind(now, timeout)
			.all();

		if (!results || results.length === 0) return;

		const { migrateUser } = await import('./user.js');

		for (const r of results) {
			const uid = r.id;
			let u = await getUser(env, uid);
			if (u && u.groupId) {
				u = migrateUser(u, uid, env.ADMIN_ID?.toString());

				await leaveGroup(env, uid, u, token);

				u.state = 'idle';
				u.groupId = null;
				await saveUser(env, uid, u);

				const lang = u.profile?.botLang || 'en';
				const alertMsg = t(lang, 'msg_group_inactivity_kick', {
					default:
						'💤 <b>Inactivity Notice:</b> You have been removed from your group chat due to inactivity. Feel free to join a new room whenever you are ready!',
				});

				await sendMessageHTML(uid, alertMsg, token).catch(() => {});
			}
		}
	} catch (e) {
		console.error('[SWEEPER-INACTIVE-ROOM-FAIL]', e);
	}
}

export async function sweepExpiredGhosts(env, token) {
	const now = Date.now();
	try {
		const { results } = await env.DB.prepare(
			`SELECT id FROM users
			 WHERE state = 'in_group'
			   AND group_id IS NOT NULL
			   AND ghost_enabled = 1
			   AND is_premium = 0
			   AND ghost_until > 0
			   AND ghost_until <= ?`,
		)
			.bind(now)
			.all();

		if (!results || results.length === 0) return;

		const { leaveGroup } = await import('./groups.js');
		const { saveUser } = await import('./user.js');

		for (const r of results) {
			const uid = r.id;
			let u = await getUser(env, uid);
			if (u && u.groupId) {
				u = migrateUser(u, uid, env.ADMIN_ID?.toString());

				await leaveGroup(env, uid, u, token);

				u.state = 'idle';
				u.groupId = null;
				u.ghostEnabled = false;
				await saveUser(env, uid, u);

				const lang = u.profile?.botLang || 'en';
				const expiredAlert =
					`🔒 <b>Ghost Mode Expired!</b>\n\n` +
					`Your active Ghost Pass has expired. To prevent your real identity from being revealed in the room roster, you have been automatically returned to the main menu.\n\n` +
					`Feel free to purchase another Ghost Pass in the shop to lurk again!`;

				await sendMessageHTML(uid, expiredAlert, token).catch(() => {});
			}
		}
	} catch (e) {
		console.error('[SWEEPER-GHOSTS-FAIL]', e);
	}
}

/**
 * Removes rooms nobody is in any more, every cron tick: finished or abandoned
 * temporary groups and parties (and room_members rows of people who already
 * left). Permanent lobbies, organizations (club_) and events that haven't
 * started yet stay. Parties that went silent for 6 hours end, as before.
 * Returns how many rooms were removed.
 */
export async function sweepIdleRooms(env, token, now = Date.now()) {
	const GRACE_MS = 10 * 60 * 1000; // a group that was just created may still be filling
	const PARTY_SILENCE_MS = 6 * 60 * 60 * 1000;
	const { getLobbyIds } = await import('../config/lobbies.js');
	const lobbies = new Set(getLobbyIds());

	// Members who aren't actually in that room any more (their user row says otherwise).
	// Only older rows: someone joining is added to the room a moment before their user row.
	await env.DB.prepare(
		`DELETE FROM room_members WHERE rowid IN (
			SELECT rm.rowid FROM room_members rm LEFT JOIN users u ON u.id = rm.user_id
			WHERE rm.joined_at < ? AND (u.id IS NULL OR u.group_id IS NULL OR u.group_id != rm.room_id)
			  AND rm.user_id NOT IN (SELECT user_id FROM bots))`, // bots can be in several rooms
	)
		.bind(now - 5 * 60 * 1000)
		.run()
		.catch((e) => console.error('[ROOM-SWEEP] stale members:', e?.message || e));

	const { results } = await env.DB.prepare(
		`SELECT r.id, r.status, r.is_party, r.start_time, r.created_at, r.last_activity_ts,
		        (SELECT COUNT(*) FROM room_members m WHERE m.room_id = r.id) AS members
		 FROM rooms r WHERE r.id NOT LIKE 'club_%'`,
	).all();

	let removed = 0;
	for (const r of results || []) {
		if (lobbies.has(r.id)) continue;
		if (r.status === 'scheduled' && (r.start_time || 0) > now) continue; // an event that hasn't started
		const lastSeen = Math.max(r.last_activity_ts || 0, r.created_at || 0);
		const empty = r.members === 0 && now - lastSeen > GRACE_MS;
		const silentParty = r.is_party && r.members > 0 && now - lastSeen > PARTY_SILENCE_MS;
		if (!empty && !silentParty) continue;

		if (silentParty) {
			for (const uid of (await getRoomRoster(env, r.id)).map((x) => String(x).split('|')[0])) {
				const u = await getUser(env, uid);
				if (u && u.groupId === r.id) {
					u.state = 'idle';
					u.groupId = null;
					await saveUser(env, uid, u);
					await sendMessageHTML(uid, t(u.profile?.botLang || 'en', 'msg_party_ended_inactivity'), token).catch(() => {});
				}
			}
		}
		await env.DB.batch([env.DB.prepare('DELETE FROM room_members WHERE room_id = ?').bind(r.id), env.DB.prepare('DELETE FROM rooms WHERE id = ?').bind(r.id)]);
		removed++;
	}
	if (removed) console.log(`[ROOM-SWEEP] removed ${removed} idle room(s)`);
	return removed;
}
