// src/games/poker_rules.js
//
// No-limit Texas Hold'em rules as pure functions over a table object, with no
// I/O, so they can be tested exhaustively. src/games/poker.js persists the table
// and turns the returned events into messages.
//
// Table fields used: seats[6] (user ids), players{uid: {stack, bet, committed,
// status, cards, acted, seatIdx, left}}, dealerIdx, smallBlind, bigBlind,
// currentBet, minRaise, pot, communityCards, deck, status, turnUserId.
//
// Player status: waiting (seated, between hands) | active (can still act) |
// allin | folded | busted (no chips).
// Table status: lobby | preflop | flop | turn | river.

import { evaluateBestHand, compareHands } from '../lib/poker_eval.js';

export const SEATS = 6;
export const STREETS = ['preflop', 'flop', 'turn', 'river'];

const inHand = (p) => p && (p.status === 'active' || p.status === 'allin');

/** Next seat index after `from` (exclusive) whose player matches `pred`, or -1. */
export function nextSeat(table, from, pred) {
	for (let i = 1; i <= SEATS; i++) {
		const idx = (from + i) % SEATS;
		const uid = table.seats[idx];
		if (uid && table.players[uid] && pred(table.players[uid], uid)) return idx;
	}
	return -1;
}

function put(table, p, amount) {
	const n = Math.max(0, Math.min(amount, p.stack));
	p.stack -= n;
	p.bet += n;
	p.committed += n;
	table.pot += n;
	if (p.stack === 0 && p.status === 'active') p.status = 'allin';
	return n;
}

/** Players who can still act this street and haven't closed the action. */
const needsToAct = (table) => (p) => p.status === 'active' && (!p.acted || p.bet < table.currentBet);

/**
 * Deals a new hand. `deck` is a shuffled array of cards (popped from the end).
 * @returns {{ok: boolean, error?: string, events: object[]}}
 */
export function startHand(table, deck) {
	const funded = Object.entries(table.players).filter(([, p]) => !p.left && p.stack > 0);
	if (funded.length < 2) return { ok: false, error: 'not_enough_players', events: [] };

	table.deck = deck;
	table.communityCards = [];
	table.pot = 0;
	table.handNo = (table.handNo || 0) + 1;
	for (const p of Object.values(table.players)) {
		p.bet = 0;
		p.committed = 0;
		p.acted = false;
		p.cards = [];
		p.status = !p.left && p.stack > 0 ? 'active' : 'busted';
	}
	for (const [, p] of funded) p.cards = [deck.pop(), deck.pop()];

	const active = (p) => p.status === 'active';
	table.dealerIdx = nextSeat(table, table.dealerIdx ?? SEATS - 1, active);
	const headsUp = funded.length === 2;
	const sbIdx = headsUp ? table.dealerIdx : nextSeat(table, table.dealerIdx, active);
	const bbIdx = nextSeat(table, sbIdx, active);
	const sb = table.players[table.seats[sbIdx]];
	const bb = table.players[table.seats[bbIdx]];

	put(table, sb, table.smallBlind);
	put(table, bb, table.bigBlind);
	table.currentBet = table.bigBlind;
	table.minRaise = table.bigBlind;
	table.status = 'preflop';

	const events = [{ type: 'hand_started', dealer: table.seats[table.dealerIdx], sb: table.seats[sbIdx], bb: table.seats[bbIdx] }];
	// Preflop the player after the big blind opens (heads-up: the dealer / small blind).
	const firstIdx = nextSeat(table, bbIdx, needsToAct(table));
	if (firstIdx === -1) {
		events.push(...finishBetting(table));
	} else {
		table.turnUserId = table.seats[firstIdx];
	}
	return { ok: true, events };
}

/** What the player whose turn it is may do, for building buttons. */
export function legalActions(table, uid) {
	const p = table.players[uid];
	if (!p || p.status !== 'active' || table.turnUserId !== uid) return null;
	const toCall = Math.max(0, table.currentBet - p.bet);
	const maxTo = p.bet + p.stack;
	const minTo = Math.min(maxTo, table.currentBet + table.minRaise);
	return {
		toCall: Math.min(toCall, p.stack),
		canCheck: toCall === 0,
		canRaise: maxTo > table.currentBet,
		minRaiseTo: minTo,
		maxRaiseTo: maxTo,
	};
}

/**
 * Applies one action. `action` is fold | check | call | raise; for raise,
 * `amount` is the total bet this street to raise to (all-in if larger than the stack).
 * @returns {{ok: boolean, error?: string, events: object[]}}
 */
export function applyAction(table, uid, action, amount = 0) {
	const p = table.players[uid];
	if (!STREETS.includes(table.status)) return { ok: false, error: 'no_hand', events: [] };
	if (table.turnUserId !== uid) return { ok: false, error: 'not_your_turn', events: [] };
	if (!p || p.status !== 'active') return { ok: false, error: 'not_in_hand', events: [] };

	const toCall = table.currentBet - p.bet;
	const events = [];

	if (action === 'call' && toCall <= 0) action = 'check';

	if (action === 'fold') {
		p.status = 'folded';
		events.push({ type: 'action', uid, action: 'fold' });
	} else if (action === 'check') {
		if (toCall > 0) return { ok: false, error: 'cannot_check', events: [] };
		events.push({ type: 'action', uid, action: 'check' });
	} else if (action === 'call') {
		const paid = put(table, p, toCall);
		events.push({ type: 'action', uid, action: p.status === 'allin' ? 'allin' : 'call', amount: paid });
	} else if (action === 'raise') {
		const maxTo = p.bet + p.stack;
		let to = Math.min(Math.floor(Number(amount) || 0), maxTo);
		const minTo = table.currentBet + table.minRaise;
		if (to <= table.currentBet) return { ok: false, error: 'raise_too_small', events: [] };
		if (to < minTo && to < maxTo) return { ok: false, error: 'raise_too_small', events: [] };
		const raiseBy = to - table.currentBet;
		put(table, p, to - p.bet);
		// A full raise reopens the betting for everyone; a short all-in only has to be called.
		if (raiseBy >= table.minRaise) {
			table.minRaise = raiseBy;
			for (const o of Object.values(table.players)) if (o !== p && o.status === 'active') o.acted = false;
		}
		table.currentBet = to;
		events.push({ type: 'action', uid, action: p.status === 'allin' ? 'allin' : 'raise', amount: to });
	} else {
		return { ok: false, error: 'unknown_action', events: [] };
	}

	p.acted = true;
	events.push(...advance(table, p.seatIdx));
	return { ok: true, events };
}

/** A player leaves the table: folds if they're in the hand; seat is freed after it. */
export function removePlayer(table, uid) {
	const p = table.players[uid];
	if (!p) return { events: [] };
	if (!STREETS.includes(table.status) || !inHand(p)) {
		table.seats[p.seatIdx] = null;
		delete table.players[uid];
		return { events: [] };
	}
	p.left = true;
	const hadTurn = table.turnUserId === uid;
	p.status = 'folded';
	p.acted = true;
	const events = [{ type: 'action', uid, action: 'fold', reason: 'left' }];
	if (hadTurn) events.push(...advance(table, p.seatIdx));
	else if (Object.values(table.players).filter(inHand).length === 1) events.push(...awardUncontested(table));
	return { events };
}

/** Moves the hand forward after an action by the player at `fromIdx`. */
function advance(table, fromIdx) {
	const alive = Object.values(table.players).filter(inHand);
	if (alive.length === 1) return awardUncontested(table);

	const next = nextSeat(table, fromIdx, needsToAct(table));
	if (next !== -1) {
		table.turnUserId = table.seats[next];
		return [{ type: 'turn', uid: table.turnUserId }];
	}
	return finishBetting(table);
}

/** The street's betting is closed: deal the next street, run it out, or show down. */
function finishBetting(table) {
	const events = [];
	const canBet = () => Object.values(table.players).filter((p) => p.status === 'active').length >= 2;

	while (true) {
		for (const p of Object.values(table.players)) {
			p.bet = 0;
			p.acted = false;
		}
		table.currentBet = 0;
		table.minRaise = table.bigBlind;

		const i = STREETS.indexOf(table.status);
		if (i === STREETS.length - 1) return [...events, ...showdown(table)];
		table.status = STREETS[i + 1];
		const n = table.status === 'flop' ? 3 : 1;
		for (let k = 0; k < n; k++) table.communityCards.push(table.deck.pop());
		events.push({ type: 'street', street: table.status, board: [...table.communityCards] });

		if (canBet()) {
			// After the flop the first active player left of the dealer opens.
			const first = nextSeat(table, table.dealerIdx, (p) => p.status === 'active');
			table.turnUserId = table.seats[first];
			events.push({ type: 'turn', uid: table.turnUserId });
			return events;
		}
		// Nobody (or only one player) can bet any more: deal the rest without stopping.
	}
}

/** Refunds the part of the top bet nobody else matched. */
function returnUncalled(table) {
	const sorted = Object.entries(table.players)
		.filter(([, p]) => p.committed > 0)
		.sort((a, b) => b[1].committed - a[1].committed);
	if (sorted.length === 0) return null;
	const [topId, top] = sorted[0];
	const second = sorted[1]?.[1].committed || 0;
	const excess = top.committed - second;
	if (excess <= 0) return null;
	top.committed -= excess;
	top.stack += excess;
	table.pot -= excess;
	return { type: 'returned', uid: topId, amount: excess };
}

function rakeOf(table, amount) {
	return Math.floor(amount * (table.rakePct ?? 0.05));
}

function awardUncontested(table) {
	const events = [];
	const ret = returnUncalled(table);
	if (ret) events.push(ret);
	const [uid, p] = Object.entries(table.players).find(([, x]) => inHand(x));
	const rake = rakeOf(table, table.pot);
	const won = table.pot - rake;
	p.stack += won;
	events.push({ type: 'hand_over', uncontested: true, rake, pots: [{ amount: won, winners: [uid], share: won }] });
	endHand(table);
	return events;
}

/**
 * Splits the pot into main and side pots by contribution and awards each to the
 * best eligible hand(s). Odd chips go to the first winner left of the dealer.
 */
export function showdown(table) {
	const events = [];
	const ret = returnUncalled(table);
	if (ret) events.push(ret);

	const contenders = Object.entries(table.players).filter(([, p]) => inHand(p));
	const hands = {};
	for (const [uid, p] of contenders) hands[uid] = evaluateBestHand([...table.communityCards, ...p.cards]);
	events.push({
		type: 'reveal',
		hands: contenders.map(([uid, p]) => ({ uid, cards: p.cards, label: hands[uid].label })),
		board: [...table.communityCards],
	});

	const everyone = Object.values(table.players);
	const levels = [...new Set(contenders.map(([, p]) => p.committed))].sort((a, b) => a - b);
	const pots = [];
	let prev = 0;
	let totalRake = 0;
	for (let li = 0; li < levels.length; li++) {
		const level = levels[li];
		let amount = everyone.reduce((s, p) => s + Math.min(p.committed, level) - Math.min(p.committed, prev), 0);
		// Chips folded players put in above the last level still belong to the last pot.
		if (li === levels.length - 1) amount += everyone.reduce((s, p) => s + Math.max(0, p.committed - level), 0);
		prev = level;
		if (amount <= 0) continue;

		const eligible = contenders.filter(([, p]) => p.committed >= level).map(([uid]) => uid);
		let best = [];
		for (const uid of eligible) {
			if (best.length === 0) best = [uid];
			else {
				const c = compareHands(hands[uid], hands[best[0]]);
				if (c > 0) best = [uid];
				else if (c === 0) best.push(uid);
			}
		}
		const rake = rakeOf(table, amount);
		totalRake += rake;
		const net = amount - rake;
		const share = Math.floor(net / best.length);
		let odd = net - share * best.length;
		// Seat order from the dealer's left for odd chips.
		const order = [...best].sort(
			(a, b) =>
				((table.players[a].seatIdx - table.dealerIdx + SEATS - 1) % SEATS) - ((table.players[b].seatIdx - table.dealerIdx + SEATS - 1) % SEATS),
		);
		for (const uid of order) {
			table.players[uid].stack += share + (odd > 0 ? 1 : 0);
			if (odd > 0) odd--;
		}
		pots.push({ amount: net, winners: order, share, label: hands[order[0]].label });
	}

	events.push({ type: 'hand_over', uncontested: false, rake: totalRake, pots });
	endHand(table);
	return events;
}

function endHand(table) {
	table.status = 'lobby';
	table.pot = 0;
	table.currentBet = 0;
	table.turnUserId = null;
	for (const [uid, p] of Object.entries(table.players)) {
		if (p.left) {
			table.seats[p.seatIdx] = null;
			delete table.players[uid];
			continue;
		}
		p.bet = 0;
		p.committed = 0;
		p.acted = false;
		p.status = p.stack > 0 ? 'waiting' : 'busted';
	}
}

/** Sum of every chip at the table (stacks plus pot): constant within a hand. */
export function chipTotal(table) {
	return Object.values(table.players).reduce((s, p) => s + p.stack, 0) + table.pot;
}
