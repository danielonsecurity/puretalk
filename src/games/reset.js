// src/games/reset.js
//
// Clearing a room's game: stuck lobbies, abandoned tables, or on request.
// Entry fees and chips go back to the players' wallets.
//
// Who may reset: the game's host, staff, or anyone once the game has been
// idle for STALE_MS. The cron clears lobbies nobody started after STALE_MS.

import { getUser, saveUser, logTransaction, trackEconomy, getMasqGame, deleteMasqGame } from '../lib/db.js';
import { sendMessageHTML } from '../lib/telegram.js';
import { getRoster } from '../core/groups.js';

export const STALE_MS = 15 * 60 * 1000;
export const KINDS = ['werewolf', 'poker', 'masquerade'];
const LABEL = { werewolf: '🐺 Werewolf', poker: '🎰 Poker', masquerade: '🎭 Masquerade' };

async function refund(env, userId, amount, reason) {
	if (!amount || amount <= 0) return;
	const u = await getUser(env, userId);
	if (!u) return;
	u.wallet.coins = (u.wallet.coins || 0) + amount;
	await saveUser(env, userId, u);
	await logTransaction(env, userId, amount, reason);
	await trackEconomy(env, amount, 'faucet');
}

/** The games currently open in a room. */
export async function roomGames(env, roomId) {
	const out = [];
	const ww = await env.DB.prepare('SELECT host_id, status, last_action_ts FROM werewolf_games WHERE group_id = ?').bind(roomId).first();
	if (ww) {
		const { results } = await env.DB.prepare('SELECT user_id FROM werewolf_players WHERE group_id = ?').bind(roomId).all();
		out.push({ kind: 'werewolf', hostId: ww.host_id, status: ww.status, lastActionTs: ww.last_action_ts || 0, players: results.map((r) => r.user_id) });
	}
	const { getPokerTable } = await import('./poker.js');
	const pk = await getPokerTable(env.DB, roomId);
	if (pk) out.push({ kind: 'poker', hostId: pk.hostId, status: pk.status, lastActionTs: pk.lastActionTs || 0, players: Object.keys(pk.players) });
	const mq = await getMasqGame(env.DB, roomId);
	if (mq) out.push({ kind: 'masquerade', hostId: mq.hostId, status: mq.status, lastActionTs: mq.lastActionTs || 0, players: Object.keys(mq.players || {}) });
	return out;
}

export function isStale(game, now = Date.now()) {
	return now - (game.lastActionTs || 0) >= STALE_MS;
}

export function canReset(user, game, now = Date.now()) {
	return !!(user?.isAdmin || user?.isMod || String(game.hostId) === String(user?.id) || isStale(game, now));
}

/** Minutes until anyone may reset this game. */
export function minutesUntilResettable(game, now = Date.now()) {
	return Math.max(1, Math.ceil((STALE_MS - (now - (game.lastActionTs || 0))) / 60000));
}

/** Clears one game in a room, refunding what players put in, and tells the room. */
export async function resetGame(env, roomId, kind, reason = 'reset') {
	const token = env.BOT_TOKEN;
	const players = (await roomGames(env, roomId)).find((g) => g.kind === kind)?.players || [];
	if (kind === 'werewolf') {
		const { ENTRY_COST } = await import('./werewolf.js');
		const { results } = await env.DB.prepare('SELECT user_id FROM werewolf_players WHERE group_id = ?').bind(roomId).all();
		const game = await env.DB.prepare('SELECT status FROM werewolf_games WHERE group_id = ?').bind(roomId).first();
		if (!game) return false;
		// Nobody wins an unfinished game: everyone gets their entry fee back.
		for (const r of results) await refund(env, r.user_id, ENTRY_COST, `werewolf_refund_${roomId}`);
		await env.DB.batch([
			env.DB.prepare('DELETE FROM werewolf_actions WHERE group_id = ?').bind(roomId),
			env.DB.prepare('DELETE FROM werewolf_players WHERE group_id = ?').bind(roomId),
			env.DB.prepare('DELETE FROM werewolf_games WHERE group_id = ?').bind(roomId),
		]);
	} else if (kind === 'poker') {
		const { getPokerTable, deletePokerTable } = await import('./poker.js');
		const table = await getPokerTable(env.DB, roomId);
		if (!table) return false;
		for (const [uid, p] of Object.entries(table.players)) await refund(env, uid, (p.stack || 0) + (p.committed || 0), `poker_reset_refund_${roomId}`);
		await deletePokerTable(env.DB, roomId);
	} else if (kind === 'masquerade') {
		const { ENTRY_COST } = await import('./masquerade.js');
		const game = await getMasqGame(env.DB, roomId);
		if (!game) return false;
		for (const uid of Object.keys(game.players || {})) await refund(env, uid, ENTRY_COST, `masq_refund_${roomId}`);
		await deleteMasqGame(env.DB, roomId);
	} else {
		return false;
	}

	const why = reason === 'stale' ? 'nobody played it for a while' : 'it was reset';
	// A sweep of an abandoned lobby only concerns its players; a manual reset, the whole room.
	const notify = reason === 'stale' ? players : (await getRoster(env, roomId)).map((i) => i.split('|')[0]);
	for (const mId of notify) {
		await sendMessageHTML(mId, `🧹 <b>${LABEL[kind]} cleared</b> (${why}). Entry fees were refunded; you can start a new game.`, token).catch(() => {});
	}
	return true;
}

/** "There's already a game here": what it is, with Join and, if allowed, Reset. */
export async function explainActiveGame(env, user, roomId, kind) {
	const game = (await roomGames(env, roomId)).find((g) => g.kind === kind);
	if (!game) return;
	const host = await getUser(env, game.hostId);
	const hostName = host?.profile?.nickname && host.profile.nickname !== 'identity_anon' ? host.profile.nickname : host?.tempName || 'someone';
	const idleMin = Math.floor((Date.now() - game.lastActionTs) / 60000);
	const joinData = { werewolf: `ww_join_${roomId}`, poker: `poker_join_${roomId}`, masquerade: `masq_join_${roomId}` }[kind];
	const buttons = [];
	if (game.status === 'lobby' && joinData) buttons.push([{ text: '🤝 Join it', callback_data: joinData }]);
	buttons.push([{ text: '🧹 Reset game', callback_data: `game_reset_${kind}` }]);
	const resetNote = canReset(user, game)
		? ''
		: `\n<i>The host or staff can reset it now; anyone can in ${minutesUntilResettable(game)} min if it stays idle.</i>`;
	await sendMessageHTML(
		user.id,
		`${LABEL[kind]} is already ${game.status === 'lobby' ? 'open (waiting for players)' : 'being played'} here.\n` +
			`Host: <b>${hostName.replace(/[<>&]/g, '')}</b> · ${game.players.length} player(s) · last activity ${idleMin} min ago${resetNote}`,
		env.BOT_TOKEN,
		{ reply_markup: { inline_keyboard: buttons } },
	);
}

/** Cron: clear lobbies nobody started, and games nobody touched for an hour. */
export async function sweepStaleGames(env, now = Date.now()) {
	const rows = [];
	const add = async (kind, sql) => {
		const { results } = await env.DB.prepare(sql).bind(now - STALE_MS, now - 4 * STALE_MS).all().catch(() => ({ results: [] }));
		for (const r of results || []) rows.push([kind, r.room]);
	};
	await add('werewolf', "SELECT group_id AS room FROM werewolf_games WHERE (status = 'lobby' AND last_action_ts < ?) OR (status != 'lobby' AND last_action_ts < ?)");
	await add('masquerade', "SELECT room_id AS room FROM masquerade_games WHERE (status = 'lobby' AND last_action_ts < ?) OR (status != 'lobby' AND last_action_ts < ?)");
	for (const [kind, room] of rows) await resetGame(env, room, kind, 'stale').catch((e) => console.error('[GAME-SWEEP]', kind, room, e));
	return rows.length;
}

/**
 * /resetgame and the Reset button: resets what this user may reset in the room.
 * Returns a message for the user (the room is told separately).
 */
export async function resetRoomGamesFor(env, user, roomId, only = null) {
	const games = (await roomGames(env, roomId)).filter((g) => !only || g.kind === only);
	if (!games.length) return '❌ No game to reset in this room.';
	const done = [];
	const blocked = [];
	for (const g of games) {
		if (canReset(user, g)) {
			if (await resetGame(env, roomId, g.kind, 'reset')) done.push(LABEL[g.kind]);
		} else blocked.push(`${LABEL[g.kind]} (anyone can in ${minutesUntilResettable(g)} min; the host or staff now)`);
	}
	if (!blocked.length) return `✅ Reset: ${done.join(', ')}.`;
	return `${done.length ? `✅ Reset: ${done.join(', ')}.\n` : ''}⏳ Still running: ${blocked.join(', ')}.`;
}
