// src/handlers/update.js
//
// Runtime-independent entry points: Telegram updates and the scheduled sweeper.
// Used by the Cloudflare Worker (src/index.js), and usable from a Node server or tests.

import { handleMessage } from './message.js';
import { handleCallback } from './callback.js';
import { handlePreCheckout, handleSuccessfulPayment } from '../core/payments.js';

/**
 * Sequentially executes all background maintenance tasks
 */
export async function runScheduledSequencer(env, token) {
	try {
		const threeDaysAgo = Date.now() - 3 * 24 * 60 * 60 * 1000;
		await env.DB.prepare('DELETE FROM seen_updates WHERE created_at < ?')
			.bind(threeDaysAgo)
			.run()
			.catch((e) => console.error('[CLEANUP-SEEN-UPDATES-FAIL]', e));

		const { runBuiltinBots } = await import('../platform/bots/index.js');
		await runBuiltinBots(env).catch((e) => console.error('[BOTS-FAIL]', e));

		const { federationMaintenance } = await import('../platform/federation/peers.js');
		await federationMaintenance(env).catch((e) => console.error('[FEDERATION-FAIL]', e));
		await (await import('../platform/federation/testchat.js')).testTick(env).catch((e) => console.error('[FED-TEST-FAIL]', e));
		if (env.RELAY_DOMAIN) await (await import('../platform/federation/relay.js')).relayTick(env).catch((e) => console.error('[FED-RELAY-FAIL]', e));
		const { federatedMatchTick } = await import('../platform/federation/match.js');
		await federatedMatchTick(env).catch((e) => console.error('[FED-MATCH-FAIL]', e));

		const { sweepStaleGames } = await import('../games/reset.js');
		await sweepStaleGames(env).catch((e) => console.error('[GAME-SWEEP-FAIL]', e));

		const { purgeEphemeral } = await import('../lib/retention.js');
		await purgeEphemeral(env).catch((e) => console.error('[RETENTION-FAIL]', e));
		await env.DB.prepare('DELETE FROM rate_limits WHERE window_start < ?')
			.bind(Math.floor(Date.now() / 1000) - 3600)
			.run()
			.catch(() => {});

		const { handleGroupHeartbeat, processScheduledParties, sweepIdleRooms, sweepInactiveRoomMembers, sweepExpiredGhosts } = await import(
			'../core/groups.js'
		);
		const { purgeStale1v1s, processActiveQueueCampaigns } = await import('../core/matching.js');
		const { tickWerewolfGames } = await import('../games/werewolf.js'); // 🎯 Updated path!
		const { tickPokerTables } = await import('../games/poker.js'); // 🎯 Updated path!
		const { tickMasqueradeGames } = await import('../games/masquerade.js'); // 🎯 Updated path!

		await handleGroupHeartbeat(env).catch(() => {});
		await (await import('../core/events.js')).eventsTick(env, token).catch((e) => console.error('[EVENTS-FAIL]', e));
		await (await import('../core/clubs.js')).clubRewardsTick(env, token).catch((e) => console.error('[CLUB-REWARDS-FAIL]', e));
		await processScheduledParties(env).catch(() => {});
		await (await import('../core/shoutouts.js')).shoutoutMaintenance(env, token).catch((e) => console.error('[SHOUTOUT-FAIL]', e));
		await (await import('../core/greeters.js')).greeterTick(env, token).catch((e) => console.error('[GREETER-FAIL]', e));
		await (await import('../core/friends.js')).friendsTick(env, token).catch((e) => console.error('[FRIENDS-FAIL]', e));
		await (await import('../platform/telegram-groups/index.js')).groupsTick(env, token).catch((e) => console.error('[TG-GROUPS-FAIL]', e));
		await tickWerewolfGames(env, token).catch(() => {});
		await processActiveQueueCampaigns(env, token).catch(() => {});
		// Empty and abandoned rooms go away every tick. (purgeStaleGroups, which also
		// dissolves and reshuffles live temporary groups every 20 h, was never actually
		// running because of a missing import; it stays off until that's wanted.)
		await sweepIdleRooms(env, token).catch((e) => console.error('[ROOM-SWEEP-FAIL]', e));
		await purgeStale1v1s(env, token).catch(() => {});
		await sweepInactiveRoomMembers(env, token).catch(() => {});
		await (await import('../platform/bots/index.js')).sweepSilentBots(env, token).catch((e) => console.error('[BOT-SWEEP-FAIL]', e));
		await (await import('../platform/bots/rooms.js')).placeEverywhereBots(env).catch((e) => console.error('[BOT-PLACE-FAIL]', e));
		await (await import('../platform/bots/rooms.js')).placeGroupBots(env).catch((e) => console.error('[BOT-PLACE-FAIL]', e));
		await sweepExpiredGhosts(env, token).catch(() => {});
		await tickPokerTables(env, token).catch(() => {});
		await tickMasqueradeGames(env, token).catch(() => {});
	} catch (e) {
		console.error('[CRON-SEQUENCER-CRASH]', e);
	}
}

export async function processUpdate(payload, env, ctx) {
	try {
		const updateId = payload.update_id || payload.callback_query?.update_id || null;

		if (updateId) {
			const updateIdStr = updateId.toString();
			const res = await env.DB.prepare('INSERT OR IGNORE INTO seen_updates (update_id, created_at) VALUES (?, ?)')
				.bind(updateIdStr, Date.now())
				.run();

			if (res && res.meta && res.meta.changes === 0) return;
		}

		// Groups and channels: never handled as a person's chat (core of the safety fix).
		const { handleGroupUpdate } = await import('../platform/telegram-groups/index.js');
		if (await handleGroupUpdate(env, payload, ctx)) return;

		if (payload.pre_checkout_query) {
			await handlePreCheckout(payload.pre_checkout_query, env);
			return;
		}

		if (payload.my_chat_member) {
			const status = payload.my_chat_member.new_chat_member.status;
			const userId = payload.my_chat_member.from.id.toString();

			if (status === 'kicked') {
				const { destroyUser } = await import('../core/user.js');
				await destroyUser(env, userId);
				return;
			} else if (status === 'member') {
				const { getUser, saveUser } = await import('../lib/db.js');
				let targetUser = await getUser(env, userId);
				if (targetUser && targetUser.state === 'deactivated') {
					targetUser.state = 'idle';
					await saveUser(env, userId, targetUser);
				}
				return;
			}
		}

		if (payload.callback_query) {
			await handleCallback(payload.callback_query, env, ctx).catch((e) => console.error(e));
			return;
		}

		if (payload.message) {
			if (payload.message.successful_payment) {
				await handleSuccessfulPayment(payload.message, env);
			} else {
				await handleMessage(payload.message, env, ctx).catch((e) => console.error(e));
			}
		}
	} catch (e) {
		console.error('CRITICAL TOP-LEVEL ERROR:', e.stack || e);
	}
}
