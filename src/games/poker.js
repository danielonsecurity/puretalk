// src/games/poker.js
//
// Texas Hold'em tables in group rooms. The rules live in poker_rules.js; this
// file seats players (buy-in/cash-out against the wallet), persists the table,
// and turns rule events into messages for Telegram and web players alike.
//
// Every room member gets one table card that is edited in place. The player to
// act also gets a private prompt with their hole cards and legal actions.

import {
	getUser,
	saveUser,
	logTransaction,
	trackEconomy,
	getRoomRoster,
	getPokerTable,
	savePokerTable,
	deletePokerTable,
} from '../lib/db.js';
import { sendMessageHTML, tg } from '../lib/telegram.js';
import { esc } from '../lib/utils.js';
import { createDeck } from './helpers.js';
import * as rules from './poker_rules.js';

export const POKER_BUY_IN = 30;
const SMALL_BLIND = 1;
const BIG_BLIND = 2;
const TURN_TIMEOUT_MS = 45 * 1000;
const LOBBY_TIMEOUT_MS = 15 * 60 * 1000;

// Persistence lives in lib/db/poker.js; re-exported for the game handlers.
export { getPokerTable, savePokerTable, deletePokerTable };

const card = (c) => `${c.value}${c.suit}`;
const cards = (list) => (list.length ? list.map((c) => `[ ${card(c)} ]`).join(' ') : '—');

// ---------------------------------------------------------------------------
// Seating
// ---------------------------------------------------------------------------

export async function initPokerLobby(env, roomId, hostId) {
	hostId = String(hostId);
	const existing = await getPokerTable(env.DB, roomId);
	if (existing) return { success: false, err: 'poker_err_active', table: existing };

	const table = {
		roomId,
		hostId,
		status: 'lobby',
		pot: 0,
		currentBet: 0,
		minRaise: BIG_BLIND,
		turnUserId: null,
		deck: [],
		communityCards: [],
		dealerIdx: rules.SEATS - 1,
		smallBlind: SMALL_BLIND,
		bigBlind: BIG_BLIND,
		lastActionTs: Date.now(),
		messageIds: {},
		handNo: 0,
		players: {},
		seats: [],
	};
	await savePokerTable(env.DB, table);
	return { success: true, table };
}

export async function joinPokerTable(env, roomId, userId, name) {
	userId = String(userId);
	const table = await getPokerTable(env.DB, roomId);
	if (!table) return { success: false, err: 'poker_err_no_lobby' };
	if (table.players[userId] && !table.players[userId].left) return { success: true, alreadyIn: true };
	if (table.status !== 'lobby') return { success: false, err: 'poker_err_hand_running' };

	const seatIdx = [...Array(rules.SEATS).keys()].find((i) => !table.seats[i]);
	if (seatIdx === undefined) return { success: false, err: 'poker_err_table_full' };

	const uData = await getUser(env, userId);
	if (!uData || (uData.wallet?.coins || 0) < POKER_BUY_IN) return { success: false, err: 'poker_err_insufficient_coins' };

	uData.wallet.coins -= POKER_BUY_IN;
	await saveUser(env, userId, uData);
	await logTransaction(env, userId, -POKER_BUY_IN, `poker_buyin_${roomId}`);

	table.players[userId] = { name: name || 'Anon', stack: POKER_BUY_IN, bet: 0, committed: 0, status: 'waiting', seatIdx, cards: [], acted: false };
	table.seats[seatIdx] = userId;
	table.lastActionTs = Date.now();
	await savePokerTable(env.DB, table);
	return { success: true, table };
}

async function cashOut(env, roomId, userId, amount) {
	if (amount <= 0) return;
	const uData = await getUser(env, userId);
	if (!uData) return;
	uData.wallet.coins = (uData.wallet.coins || 0) + amount;
	await saveUser(env, userId, uData);
	await logTransaction(env, userId, amount, `poker_cashout_${roomId}`);
}

/** Leave the table: folds a live hand, refunds the stack, frees the seat. */
export async function leavePokerTable(env, roomId, userId, token = env.BOT_TOKEN) {
	userId = String(userId);
	const table = await getPokerTable(env.DB, roomId);
	const p = table?.players[userId];
	if (!p) return { success: false };

	const { events } = rules.removePlayer(table, userId);
	// Whatever is left in front of the player (incl. a returned uncalled bet) goes home.
	await cashOut(env, roomId, userId, p.stack);
	p.stack = 0;

	if (Object.keys(table.players).filter((id) => !table.players[id].left).length === 0) {
		await deletePokerTable(env.DB, roomId);
		return { success: true, closed: true };
	}
	if (table.hostId === userId) table.hostId = Object.keys(table.players).find((id) => !table.players[id].left);
	table.lastActionTs = Date.now();
	await savePokerTable(env.DB, table);
	await publish(env, table, [{ type: 'left', uid: userId, name: p.name }, ...events], token);
	return { success: true };
}

// ---------------------------------------------------------------------------
// Playing
// ---------------------------------------------------------------------------

export async function startPokerHand(env, roomId, token = env.BOT_TOKEN, deck = createDeck()) {
	const table = await getPokerTable(env.DB, roomId);
	if (!table || table.status !== 'lobby') return { ok: false, error: 'no_lobby' };

	// Busted players stand up so their seat is free for someone with chips.
	for (const [uid, p] of Object.entries(table.players)) if (p.stack <= 0) rules.removePlayer(table, uid);

	const r = rules.startHand(table, deck);
	if (!r.ok) {
		await savePokerTable(env.DB, table);
		return r;
	}
	table.lastActionTs = Date.now();
	await savePokerTable(env.DB, table);
	await publish(env, table, r.events, token);
	return r;
}

/** action: fold | check | call | raise (amount = total bet to raise to). */
export async function handlePokerAction(env, roomId, userId, action, amount, token = env.BOT_TOKEN) {
	userId = String(userId);
	const table = await getPokerTable(env.DB, roomId);
	if (!table) return { ok: false, error: 'no_table' };
	const r = rules.applyAction(table, userId, action, amount);
	if (!r.ok) return r;
	table.lastActionTs = Date.now();
	await savePokerTable(env.DB, table);
	await publish(env, table, r.events, token);
	return r;
}

export { legalActions } from './poker_rules.js';

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

const STATUS = { waiting: '🟢', active: '🟢', allin: '🔥 All-in', folded: '💤 Folded', busted: '💀 Busted' };
const STREET = { preflop: 'Pre-flop', flop: 'Flop', turn: 'Turn', river: 'River' };

export function getTableRenderText(table) {
	const playing = rules.STREETS.includes(table.status);
	let txt = `🎰 <b>Texas Hold'em</b> — ${playing ? STREET[table.status] : `Lobby (buy-in ${POKER_BUY_IN} 🪙, blinds ${table.smallBlind}/${table.bigBlind})`}\n`;
	txt += `──────────────────────\n`;
	if (playing) {
		txt += `🎴 Board: ${cards(table.communityCards)}\n`;
		txt += `📦 Pot: <b>${table.pot} 🪙</b>\n\n`;
	}
	for (let i = 0; i < rules.SEATS; i++) {
		const uid = table.seats[i];
		const p = uid && table.players[uid];
		if (!p) continue;
		const dealer = i === table.dealerIdx && (playing || table.handNo) ? ' Ⓓ' : '';
		const turn = playing && table.turnUserId === uid ? ' ⏳' : '';
		const host = uid === table.hostId ? ' 👑' : '';
		const bet = playing && p.bet ? ` · bet ${p.bet}` : '';
		txt += `${i + 1}. <b>${esc(p.name)}</b>${host}${dealer} — ${p.stack} 🪙${bet} ${STATUS[p.status] || ''}${turn}\n`;
	}
	if (!playing) {
		const funded = Object.values(table.players).filter((p) => p.stack > 0).length;
		txt += funded < 2 ? `\n<i>Waiting for at least 2 players.</i>` : `\n<i>The host 👑 deals the next hand.</i>`;
	}
	return txt;
}

function tableButtons(table) {
	if (rules.STREETS.includes(table.status)) return [[{ text: '🚶 Leave table', callback_data: `poker_leave_${table.roomId}` }]];
	return [
		[
			{ text: '🤝 Join (30 🪙)', callback_data: `poker_join_${table.roomId}` },
			{ text: '🚶 Leave', callback_data: `poker_leave_${table.roomId}` },
		],
		[{ text: table.handNo ? '🃏 Deal next hand' : '🚀 Start game', callback_data: `poker_start_${table.roomId}` }],
	];
}

/** Room members see one table card each, edited as the hand goes on. */
export async function broadcastTableUpdate(env, table, token = env.BOT_TOKEN, { fresh = false } = {}) {
	const text = getTableRenderText(table);
	const reply_markup = { inline_keyboard: tableButtons(table) };
	const roster = await getRoomRoster(env, table.roomId);
	const members = new Set([...roster.map((r) => r.split('|')[0]), ...Object.keys(table.players)]);
	table.messageIds = table.messageIds || {};
	let changed = false;

	for (const uid of members) {
		const mid = table.messageIds[uid];
		if (mid && !fresh) {
			const res = await tg('editMessageText', { chat_id: uid, message_id: mid, text, parse_mode: 'HTML', reply_markup }, token).catch(() => null);
			if (res?.ok !== false || /not modified/i.test(res?.description || '')) continue;
		}
		const sent = await sendMessageHTML(uid, text, token, { reply_markup }).catch(() => null);
		const newId = sent?.result?.message_id;
		if (newId) {
			if (mid) await tg('deleteMessage', { chat_id: uid, message_id: mid }, token).catch(() => {});
			table.messageIds[uid] = newId;
			changed = true;
		}
	}
	if (changed) await savePokerTable(env.DB, table);
}

export function turnPrompt(table, uid) {
	const p = table.players[uid];
	const legal = rules.legalActions(table, uid);
	if (!p || !legal) return null;
	const text =
		`⚡ <b>Your turn</b> — ${STREET[table.status]}\n\n` +
		`🎴 Your cards: <b>${cards(p.cards)}</b>\n` +
		`🃏 Board: ${cards(table.communityCards)}\n` +
		`📦 Pot: ${table.pot} 🪙 · Your stack: ${p.stack} 🪙\n` +
		(legal.canCheck ? `` : `⚠️ To call: <b>${legal.toCall} 🪙</b>\n`);
	const row = [
		legal.canCheck
			? { text: '✋ Check', callback_data: `poker_play_check_${table.roomId}` }
			: { text: `🤝 Call ${legal.toCall}`, callback_data: `poker_play_call_${table.roomId}` },
	];
	if (legal.canRaise) row.push({ text: '📈 Raise', callback_data: `poker_play_raisemenu_${table.roomId}` });
	row.push({ text: '🛑 Fold', callback_data: `poker_play_fold_${table.roomId}` });
	return { text, buttons: [row] };
}

export function raiseMenu(table, uid) {
	const legal = rules.legalActions(table, uid);
	if (!legal?.canRaise) return null;
	const options = new Map();
	const add = (label, to) => {
		to = Math.max(legal.minRaiseTo, Math.min(legal.maxRaiseTo, Math.floor(to)));
		if (!options.has(to)) options.set(to, label);
	};
	add('Min', legal.minRaiseTo);
	add('½ pot', table.currentBet + (table.pot + legal.toCall) / 2);
	add('Pot', table.currentBet + table.pot + legal.toCall);
	add('All-in', legal.maxRaiseTo);
	const buttons = [];
	const entries = [...options.entries()].sort((a, b) => a[0] - b[0]);
	for (let i = 0; i < entries.length; i += 2) {
		buttons.push(entries.slice(i, i + 2).map(([to, label]) => ({ text: `${to === legal.maxRaiseTo ? 'All-in' : label} → ${to}`, callback_data: `poker_raiseval_${table.roomId}_${to}` })));
	}
	buttons.push([{ text: '⬅️ Back', callback_data: `poker_play_back_${table.roomId}` }]);
	const p = table.players[uid];
	return { text: `📈 <b>Raise to…</b>\n🎴 Your cards: <b>${cards(p.cards)}</b>\n📦 Pot: ${table.pot} 🪙 · Stack: ${p.stack} 🪙`, buttons };
}

function describe(table, ev) {
	const name = (uid) => esc(table.players[uid]?.name || 'A player');
	switch (ev.type) {
		case 'hand_started':
			return `🃏 <b>Hand #${table.handNo}</b> — ${name(ev.dealer)} has the button. Blinds: ${name(ev.sb)} ${table.smallBlind}, ${name(ev.bb)} ${table.bigBlind}.`;
		case 'action': {
			const what = { fold: 'folds', check: 'checks', call: `calls ${ev.amount}`, raise: `raises to ${ev.amount}`, allin: `is ALL-IN (${ev.amount})` }[ev.action];
			return ev.reason === 'left' ? `🚶 ${name(ev.uid)} left the table and folds.` : `▫️ ${name(ev.uid)} ${what}.`;
		}
		case 'street':
			return `🎴 <b>${STREET[ev.street]}</b>: ${cards(ev.board)}`;
		case 'returned':
			return `↩️ ${ev.amount} 🪙 uncalled bet returned to ${name(ev.uid)}.`;
		case 'reveal':
			return `🃏 <b>Showdown</b> — board ${cards(ev.board)}\n` + ev.hands.map((h) => `• ${name(h.uid)}: ${cards(h.cards)} — ${h.label}`).join('\n');
		case 'hand_over': {
			const lines = ev.pots.map((pot, i) => {
				const label = ev.pots.length > 1 ? (i === 0 ? 'Main pot' : `Side pot ${i}`) : 'Pot';
				const who = pot.winners.map(name).join(' & ');
				return `🏆 ${label} (${pot.amount} 🪙): <b>${who}</b>${pot.winners.length > 1 ? ' split' : ''}${pot.label ? ` with ${pot.label}` : ''}`;
			});
			return lines.join('\n') + (ev.rake ? `\n<i>House rake: ${ev.rake} 🪙</i>` : '');
		}
		case 'left':
			return null;
		default:
			return null;
	}
}

/** Sends the play-by-play, refreshes table cards and prompts whoever acts next. */
async function publish(env, table, events, token) {
	const lines = events.map((e) => describe(table, e)).filter(Boolean);
	const rake = events.find((e) => e.type === 'hand_over')?.rake || 0;
	if (rake > 0) {
		await trackEconomy(env, rake, 'sink');
		await trackEconomy(env, rake, 'econ_spend_poker_rake');
	}
	const handOver = events.some((e) => e.type === 'hand_over');
	const seated = Object.keys(table.players);
	if (lines.length) {
		const text = lines.join('\n');
		for (const uid of seated) await sendMessageHTML(uid, text, token).catch(() => {});
	}
	// After the play-by-play, the table card moves to the bottom when a hand starts or ends.
	const fresh = events.some((e) => e.type === 'hand_started') || handOver;
	await broadcastTableUpdate(env, table, token, { fresh });

	if (rules.STREETS.includes(table.status) && events.some((e) => e.type === 'turn' || e.type === 'hand_started')) {
		const prompt = turnPrompt(table, table.turnUserId);
		if (prompt) await tg('sendMessage', { chat_id: table.turnUserId, text: prompt.text, parse_mode: 'HTML', reply_markup: { inline_keyboard: prompt.buttons } }, token).catch(() => {});
	}
}

// ---------------------------------------------------------------------------
// Timers (cron)
// ---------------------------------------------------------------------------

export async function tickPokerTables(env, token = env.BOT_TOKEN) {
	const { results } = await env.DB.prepare('SELECT room_id FROM poker_tables').all();
	const now = Date.now();
	for (const row of results || []) {
		const table = await getPokerTable(env.DB, row.room_id);
		if (!table) continue;
		const idle = now - (table.lastActionTs || 0);

		if (table.status === 'lobby') {
			if (idle >= LOBBY_TIMEOUT_MS) {
				for (const uid of Object.keys(table.players)) await cashOut(env, table.roomId, uid, table.players[uid].stack);
				await deletePokerTable(env.DB, table.roomId);
				for (const uid of Object.keys(table.messageIds || {})) {
					await tg('deleteMessage', { chat_id: uid, message_id: table.messageIds[uid] }, token).catch(() => {});
				}
			}
			continue;
		}

		if (table.turnUserId && idle >= TURN_TIMEOUT_MS) {
			const p = table.players[table.turnUserId];
			const legal = rules.legalActions(table, table.turnUserId);
			if (!p || !legal) continue;
			const action = legal.canCheck ? 'check' : 'fold';
			for (const uid of Object.keys(table.players)) {
				await sendMessageHTML(uid, `⏳ <b>${esc(p.name)}</b> ran out of time and ${action === 'check' ? 'checks' : 'folds'}.`, token).catch(() => {});
			}
			await handlePokerAction(env, table.roomId, table.turnUserId, action, 0, token);
		}
	}
}
