// src/lib/poker_eval.js

const VALUES = {
	2: 2,
	3: 3,
	4: 4,
	5: 5,
	6: 6,
	7: 7,
	8: 8,
	9: 9,
	10: 10,
	J: 11,
	Q: 12,
	K: 13,
	A: 14,
};

function getCombinations(array, k) {
	const result = [];
	function helper(start, combo) {
		if (combo.length === k) {
			result.push([...combo]);
			return;
		}
		for (let i = start; i < array.length; i++) {
			combo.push(array[i]);
			helper(i + 1, combo);
			combo.pop();
		}
	}
	helper(0, []);
	return result;
}

export function evaluateBestHand(sevenCards) {
	const combos = getCombinations(sevenCards, 5);
	let bestHand = null;

	for (const combo of combos) {
		const rank = scoreFiveCardHand(combo);
		if (!bestHand || compareHands(rank, bestHand) > 0) {
			bestHand = rank;
		}
	}
	return bestHand;
}

function scoreFiveCardHand(hand) {
	const sorted = [...hand].sort((a, b) => VALUES[b.value] - VALUES[a.value]);
	const vals = sorted.map((c) => VALUES[c.value]);
	const suits = sorted.map((c) => c.suit);

	const isFlush = suits.every((s) => s === suits[0]);

	let isStraight = false;
	let straightHigh = vals[0];
	if (vals[0] - vals[4] === 4 && new Set(vals).size === 5) {
		isStraight = true;
	} else if (vals[0] === 14 && vals[1] === 5 && vals[2] === 4 && vals[3] === 3 && vals[4] === 2) {
		isStraight = true;
		straightHigh = 5; // 5 is high for the Ace-low straight wheel
	}

	const counts = {};
	vals.forEach((v) => (counts[v] = (counts[v] || 0) + 1));
	const countPairs = Object.entries(counts)
		.map(([val, qty]) => ({ val: parseInt(val, 10), qty }))
		.sort((a, b) => b.qty - a.qty || b.val - a.val);

	if (isFlush && isStraight) return { type: 9, label: 'Straight Flush', score: [straightHigh] };
	if (countPairs[0].qty === 4) return { type: 8, label: 'Four of a Kind', score: [countPairs[0].val, countPairs[1].val] };
	if (countPairs[0].qty === 3 && countPairs[1].qty === 2)
		return { type: 7, label: 'Full House', score: [countPairs[0].val, countPairs[1].val] };
	if (isFlush) return { type: 6, label: 'Flush', score: vals };
	if (isStraight) return { type: 5, label: 'Straight', score: [straightHigh] };
	if (countPairs[0].qty === 3)
		return { type: 4, label: 'Three of a Kind', score: [countPairs[0].val, countPairs[1].val, countPairs[2].val] };
	if (countPairs[0].qty === 2 && countPairs[1].qty === 2)
		return { type: 3, label: 'Two Pair', score: [countPairs[0].val, countPairs[1].val, countPairs[2].val] };
	if (countPairs[0].qty === 2)
		return { type: 2, label: 'One Pair', score: [countPairs[0].val, ...countPairs.slice(1).map((cp) => cp.val)] };
	return { type: 1, label: 'High Card', score: vals };
}

export function compareHands(handA, handB) {
	if (handA.type !== handB.type) return handA.type - handB.type;
	for (let i = 0; i < handA.score.length; i++) {
		if (handA.score[i] !== handB.score[i]) {
			return handA.score[i] - handB.score[i];
		}
	}
	return 0;
}
