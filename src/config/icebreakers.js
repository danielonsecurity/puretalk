// src/config/icebreakers.js
import { ALL_INTERESTS } from './constants.js';

const generateKeys = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix}_${i}`);

export const INTEREST_IB_MAP = {
	generic: generateKeys('ib_gen', 10),
	// Dynamically generate 10 keys for every interest in your constants
	...ALL_INTERESTS.reduce((acc, interest) => {
		acc[interest] = generateKeys(`ib_${interest}`, 10);
		return acc;
	}, {}),
};

export const NSFW_IB_MAP = {
	generic: generateKeys('ib_nsfw_gen', 20),
	// You can generate interest-based NSFW ones later (e.g. ib_nsfw_game_1)
	// but for now it will safely fall back to the generic spicy ones!
};
