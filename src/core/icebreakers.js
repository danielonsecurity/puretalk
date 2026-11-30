// src/core/icebreakers.js
import { INTEREST_IB_MAP, NSFW_IB_MAP } from '../config/icebreakers.js';

export function getSmartIcebreakerKey(rosterUsers, isNsfw = false) {
	const activeMap = isNsfw ? NSFW_IB_MAP : INTEREST_IB_MAP;

	// The "Lottery Drum"
	const weightedPool = [];

	// 1. Fill the drum with every interest from every user
	rosterUsers.forEach((u) => {
		const interests = u.profile?.interests || [];
		interests.forEach((id) => {
			// We only add the interest to the pool if we actually have questions for it
			if (activeMap[id] || activeMap.generic) {
				weightedPool.push(id);
			}
		});
	});

	// 2. Selection Logic
	let category = 'generic';

	if (weightedPool.length > 0) {
		// Pick a random "ticket" from the drum.
		// Because there are 4 'rel' tickets and 2 'game' tickets,
		// 'rel' is naturally twice as likely to be picked.
		category = weightedPool[Math.floor(Math.random() * weightedPool.length)];
	}

	// 3. Final key selection
	const keys = activeMap[category] || activeMap.generic;
	return keys[Math.floor(Math.random() * keys.length)];
}
