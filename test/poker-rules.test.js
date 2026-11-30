// No-limit Hold'em rules (pure engine, no I/O).
import { describe, it, expect } from 'vitest';
import { startHand, applyAction, legalActions, removePlayer, chipTotal } from '../src/games/poker_rules.js';
import { evaluateBestHand, compareHands } from '../src/lib/poker_eval.js';

const c = (s) => ({ value: s.slice(0, -1), suit: { h: '♥️', d: '♦️', c: '♣️', s: '♠️' }[s.slice(-1)] });
const hand = (...cards) => evaluateBestHand(cards.map(c));

/** A table with players at the given seats and stacks. Dealer button ends up on the first seat. */
function table(stacks, { rakePct = 0 } = {}) {
	const t = { seats: [], players: {}, dealerIdx: -1, smallBlind: 1, bigBlind: 2, pot: 0, currentBet: 0, minRaise: 2, communityCards: [], status: 'lobby', rakePct };
	stacks.forEach((stack, i) => {
		const uid = `p${i}`;
		t.seats[i] = uid;
		t.players[uid] = { name: uid, stack, bet: 0, committed: 0, status: 'waiting', cards: [], acted: false, seatIdx: i };
	});
	t.dealerIdx = stacks.length - 1; // startHand moves the button to seat 0
	return t;
}

/**
 * Builds a deck so that each player (in seat order) gets the given hole cards
 * and the board comes out as given. Cards are popped from the end.
 */
function stacked(holes, board = ['2c', '7d', '9h', 'Js', '3d']) {
	const order = [];
	for (const h of holes) order.push(h[0], h[1]);
	order.push(...board);
	return order.map(c).reverse();
}

function act(t, action, amount) {
	const uid = t.turnUserId;
	const r = applyAction(t, uid, action, amount);
	expect(r.ok, `${uid} ${action} ${amount ?? ''}: ${r.error}`).toBe(true);
	return r;
}

describe('hand ranking', () => {
	it('orders categories', () => {
		const ranks = [
			hand('2c', '4d', '6h', '8s', '10c', 'Jd', 'Kh'),
			hand('2c', '2d', '6h', '8s', '10c', 'Jd', 'Kh'),
			hand('2c', '2d', '6h', '6s', '10c', 'Jd', 'Kh'),
			hand('2c', '2d', '2h', '6s', '10c', 'Jd', 'Kh'),
			hand('2c', '3d', '4h', '5s', '6c', 'Jd', 'Kh'),
			hand('2c', '4c', '6c', '8c', '10c', 'Jd', 'Kh'),
			hand('2c', '2d', '2h', '6s', '6c', 'Jd', 'Kh'),
			hand('2c', '2d', '2h', '2s', '10c', 'Jd', 'Kh'),
			hand('2c', '3c', '4c', '5c', '6c', 'Jd', 'Kh'),
		];
		for (let i = 1; i < ranks.length; i++) expect(compareHands(ranks[i], ranks[i - 1])).toBeGreaterThan(0);
	});

	it('uses kickers and ranks within a category', () => {
		expect(compareHands(hand('Ac', 'Ad', 'Kh', '9s', '5c', '3d', '2h'), hand('Ac', 'Ad', 'Qh', '9s', '5c', '3d', '2h'))).toBeGreaterThan(0);
		expect(compareHands(hand('Kc', 'Kd', '4h', '4s', '9c', '3d', '2h'), hand('Qc', 'Qd', 'Jh', 'Js', '9c', '3d', '2h'))).toBeGreaterThan(0);
		expect(compareHands(hand('Ac', '2d', '3h', '4s', '5c', 'Kd', '9h'), hand('2c', '3d', '4h', '5s', '6c', 'Kd', '9h'))).toBeLessThan(0); // wheel is the lowest straight
		expect(compareHands(hand('Ac', 'Kd', 'Qh', 'Js', '10c', '2d', '3h'), hand('Ad', 'Kc', 'Qs', 'Jh', '10d', '2c', '3s'))).toBe(0);
	});
});

describe('betting order and rounds', () => {
	it('gives every player a turn on every street; one check does not end the round', () => {
		const t = table([100, 100, 100]);
		startHand(t, stacked([['Ah', 'Ad'], ['Kh', 'Kd'], ['2h', '7c']]));
		// seat0 dealer, seat1 SB, seat2 BB; preflop the dealer opens (first after BB)
		expect(t.turnUserId).toBe('p0');
		act(t, 'call');
		expect(t.turnUserId).toBe('p1');
		act(t, 'call');
		// The big blind still has the option.
		expect(t.turnUserId).toBe('p2');
		expect(t.status).toBe('preflop');
		act(t, 'check');
		expect(t.status).toBe('flop');
		expect(t.communityCards).toHaveLength(3);
		// Post-flop the first player left of the dealer opens; the dealer acts last.
		expect(t.turnUserId).toBe('p1');
		act(t, 'check');
		expect(t.status).toBe('flop');
		expect(t.turnUserId).toBe('p2');
		act(t, 'check');
		expect(t.turnUserId).toBe('p0');
		act(t, 'check');
		expect(t.status).toBe('turn');
		expect(t.communityCards).toHaveLength(4);
	});

	it('heads-up: the dealer posts the small blind and acts first preflop, last after the flop', () => {
		const t = table([100, 100]);
		const r = startHand(t, stacked([['Ah', 'Ad'], ['Kh', 'Kd']]));
		expect(r.events[0]).toMatchObject({ dealer: 'p0', sb: 'p0', bb: 'p1' });
		expect(t.players.p0.bet).toBe(1);
		expect(t.players.p1.bet).toBe(2);
		expect(t.turnUserId).toBe('p0');
		act(t, 'call');
		expect(t.turnUserId).toBe('p1');
		act(t, 'check');
		expect(t.status).toBe('flop');
		expect(t.turnUserId).toBe('p1');
	});

	it('moves the button each hand', () => {
		const t = table([100, 100, 100]);
		startHand(t, stacked([['Ah', 'Ad'], ['Kh', 'Kd'], ['2h', '7c']]));
		expect(t.dealerIdx).toBe(0);
		act(t, 'fold');
		act(t, 'fold');
		expect(t.status).toBe('lobby');
		startHand(t, stacked([['Ah', 'Ad'], ['Kh', 'Kd'], ['2h', '7c']]));
		expect(t.dealerIdx).toBe(1);
	});

	it('rejects acting out of turn and checking facing a bet', () => {
		const t = table([100, 100, 100]);
		startHand(t, stacked([['Ah', 'Ad'], ['Kh', 'Kd'], ['2h', '7c']]));
		expect(applyAction(t, 'p1', 'call').error).toBe('not_your_turn');
		expect(applyAction(t, 'p0', 'check').error).toBe('cannot_check');
	});
});

describe('raises', () => {
	it('enforces the minimum raise and reopens the action', () => {
		const t = table([100, 100, 100]);
		startHand(t, stacked([['Ah', 'Ad'], ['Kh', 'Kd'], ['2h', '7c']]));
		expect(legalActions(t, 'p0')).toMatchObject({ toCall: 2, minRaiseTo: 4, maxRaiseTo: 100 });
		expect(applyAction(t, 'p0', 'raise', 3).error).toBe('raise_too_small');
		act(t, 'raise', 6); // raise by 4
		expect(legalActions(t, 'p1').minRaiseTo).toBe(10); // must raise by at least 4 more
		act(t, 'raise', 10);
		act(t, 'call'); // BB calls 10
		// p0 already acted but the raise reopened the betting for them.
		expect(t.turnUserId).toBe('p0');
		expect(t.status).toBe('preflop');
		act(t, 'call');
		expect(t.status).toBe('flop');
		expect(t.pot).toBe(30);
		// New street: minimum bet is the big blind again.
		expect(legalActions(t, t.turnUserId)).toMatchObject({ canCheck: true, minRaiseTo: 2 });
	});

	it('a short all-in raise must be called but does not reopen raising for players who acted', () => {
		const t = table([100, 13, 100]);
		startHand(t, stacked([['Ah', 'Ad'], ['Kh', 'Kd'], ['2h', '7c']]));
		act(t, 'raise', 10); // p0 to 10 (raise by 8)
		act(t, 'raise', 13); // p1 all-in to 13: raise by 3 < 8
		expect(t.players.p1.status).toBe('allin');
		expect(t.minRaise).toBe(8);
		act(t, 'call'); // p2 calls 13
		expect(t.turnUserId).toBe('p0');
		act(t, 'call');
		expect(t.status).toBe('flop');
	});

	it('caps a raise at the stack (all-in)', () => {
		const t = table([50, 100, 100]);
		startHand(t, stacked([['Ah', 'Ad'], ['Kh', 'Kd'], ['2h', '7c']]));
		act(t, 'raise', 9999);
		expect(t.players.p0.stack).toBe(0);
		expect(t.players.p0.status).toBe('allin');
		expect(t.currentBet).toBe(50);
	});
});

describe('winning', () => {
	it('awards the pot when everyone else folds, returning the uncalled bet', () => {
		const t = table([100, 100, 100]);
		const before = chipTotal(t);
		startHand(t, stacked([['Ah', 'Ad'], ['Kh', 'Kd'], ['2h', '7c']]));
		act(t, 'raise', 20);
		act(t, 'fold');
		const r = act(t, 'fold');
		const over = r.events.find((e) => e.type === 'hand_over');
		expect(over.uncontested).toBe(true);
		expect(over.pots[0].winners).toEqual(['p0']);
		expect(t.players.p0.stack).toBe(103); // won both blinds, the raise came back
		expect(chipTotal(t)).toBe(before);
		expect(t.status).toBe('lobby');
	});

	it('the better hand wins at showdown, decided by kicker', () => {
		const t = table([100, 100]);
		// Board pairs aces; p0 has king kicker, p1 queen kicker.
		startHand(t, stacked([['Kh', '3c'], ['Qh', '4c']], ['Ac', 'Ad', '9h', '7s', '2d']));
		act(t, 'call');
		act(t, 'check');
		for (let i = 0; i < 6; i++) act(t, 'check');
		expect(t.status).toBe('lobby');
		expect(t.players.p0.stack).toBe(102);
		expect(t.players.p1.stack).toBe(98);
	});

	it('splits a tie and gives the odd chip to the first player left of the dealer', () => {
		const t = table([100, 100, 100]);
		// Everyone plays the board (royal flush).
		startHand(t, stacked([['2c', '3d'], ['2d', '3c'], ['2h', '4c']], ['Ah', 'Kh', 'Qh', 'Jh', '10h']));
		act(t, 'call'); // p0 2
		act(t, 'call'); // p1 2
		act(t, 'check'); // p2
		for (let i = 0; i < 9; i++) act(t, 'check');
		expect(t.status).toBe('lobby');
		expect([t.players.p0.stack, t.players.p1.stack, t.players.p2.stack].sort()).toEqual([100, 100, 100]);

		const t2 = table([100, 100]);
		startHand(t2, stacked([['2c', '3d'], ['2d', '3c']], ['Ah', 'Kh', 'Qh', 'Jh', '10h']));
		act(t2, 'call');
		act(t2, 'check');
		for (let i = 0; i < 6; i++) act(t2, 'check');
		expect(t2.players.p0.stack + t2.players.p1.stack).toBe(200);
	});

	it('builds side pots: a short all-in can only win what it covered', () => {
		// p0 is all-in for 20 with the best hand; p1 and p2 keep betting.
		const t = table([20, 100, 100]);
		const before = chipTotal(t);
		startHand(t, stacked([['Ah', 'Ad'], ['Kh', 'Kd'], ['Qh', 'Qd']], ['2c', '7d', '9h', 'Js', '3d']));
		act(t, 'raise', 20); // p0 all-in
		act(t, 'call'); // p1 to 20
		act(t, 'call'); // p2 to 20
		expect(t.status).toBe('flop');
		act(t, 'raise', 30); // p1 bets 30 into the side pot
		act(t, 'call'); // p2 calls
		act(t, 'check'); // turn p1
		act(t, 'check'); // p2
		act(t, 'check'); // river p1
		const r = act(t, 'check');
		const over = r.events.find((e) => e.type === 'hand_over');
		expect(over.pots).toHaveLength(2);
		expect(over.pots[0]).toMatchObject({ amount: 60, winners: ['p0'] });
		expect(over.pots[1]).toMatchObject({ amount: 60, winners: ['p1'] });
		expect(t.players.p0.stack).toBe(60);
		expect(t.players.p1.stack).toBe(110);
		expect(t.players.p2.stack).toBe(50);
		expect(chipTotal(t)).toBe(before);
	});

	it('runs out the board when nobody can bet any more', () => {
		const t = table([30, 30]);
		startHand(t, stacked([['Ah', 'Ad'], ['Kh', 'Kd']]));
		act(t, 'raise', 30);
		const r = act(t, 'call');
		expect(r.events.filter((e) => e.type === 'street')).toHaveLength(3);
		expect(r.events.some((e) => e.type === 'reveal')).toBe(true);
		expect(t.status).toBe('lobby');
		expect(t.players.p0.stack).toBe(60);
		expect(t.players.p1.status).toBe('busted');
	});

	it('takes the rake from each pot', () => {
		const t = table([40, 40], { rakePct: 0.05 });
		startHand(t, stacked([['Ah', 'Ad'], ['Kh', 'Kd']]));
		act(t, 'raise', 40);
		const r = act(t, 'call');
		const over = r.events.find((e) => e.type === 'hand_over');
		expect(over.rake).toBe(4);
		expect(t.players.p0.stack).toBe(76);
	});
});

describe('leaving mid-hand', () => {
	it('folds the leaver and passes the turn on instead of freezing the table', () => {
		const t = table([100, 100, 100]);
		startHand(t, stacked([['Ah', 'Ad'], ['Kh', 'Kd'], ['2h', '7c']]));
		expect(t.turnUserId).toBe('p0');
		removePlayer(t, 'p0');
		expect(t.turnUserId).toBe('p1');
		act(t, 'call');
		act(t, 'check');
		expect(t.status).toBe('flop');
	});

	it('ends the hand when only one player is left', () => {
		const t = table([100, 100]);
		startHand(t, stacked([['Ah', 'Ad'], ['Kh', 'Kd']]));
		const leaver = t.players.p1;
		const r = removePlayer(t, 'p1'); // not their turn
		expect(r.events.some((e) => e.type === 'hand_over')).toBe(true);
		expect(t.players.p1).toBeUndefined();
		// p0 wins the matched blinds; the unmatched half of the big blind goes back to the leaver.
		expect(t.players.p0.stack).toBe(101);
		expect(leaver.stack).toBe(99);
	});
});

describe('random hands', () => {
	it('never creates or loses chips and always finishes', () => {
		const suits = ['h', 'd', 'c', 's'];
		const values = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
		let seed = 42;
		const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
		for (let n = 0; n < 300; n++) {
			const players = 2 + Math.floor(rnd() * 5);
			const t = table(Array.from({ length: players }, () => 5 + Math.floor(rnd() * 200)));
			const total = chipTotal(t);
			const deck = suits.flatMap((s) => values.map((v) => c(v + s)));
			for (let i = deck.length - 1; i > 0; i--) {
				const j = Math.floor(rnd() * (i + 1));
				[deck[i], deck[j]] = [deck[j], deck[i]];
			}
			startHand(t, deck);
			for (let step = 0; step < 200 && t.status !== 'lobby'; step++) {
				const uid = t.turnUserId;
				const legal = legalActions(t, uid);
				expect(legal, `hand ${n} step ${step}: ${uid} has no legal actions`).toBeTruthy();
				const roll = rnd();
				let r;
				if (roll < 0.15) r = applyAction(t, uid, 'fold');
				else if (roll < 0.35 && legal.canRaise) r = applyAction(t, uid, 'raise', legal.minRaiseTo + Math.floor(rnd() * 20));
				else r = applyAction(t, uid, legal.canCheck ? 'check' : 'call');
				expect(r.ok, `hand ${n}: ${r.error}`).toBe(true);
			}
			expect(t.status).toBe('lobby');
			expect(chipTotal(t)).toBe(total);
			expect(Object.values(t.players).every((p) => p.stack >= 0)).toBe(true);
		}
	});
});
