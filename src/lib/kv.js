// src/lib/kv.js

// Read a value directly from D1
export async function getKV(env, key, defaultVal) {
	try {
		const row = await env.DB.prepare('SELECT value FROM kv_store WHERE key = ?').bind(key).first();

		if (row && row.value !== null && row.value !== undefined && row.value !== '') {
			try {
				return JSON.parse(row.value);
			} catch {
				return row.value; // Text fallback
			}
		}
		return defaultVal;
	} catch (e) {
		console.error(`getKV failed for "${key}":`, e);
		return defaultVal;
	}
}

// Write a value directly to D1 with SQLite UPSERT
export async function putKV(env, key, val) {
	try {
		const newData = typeof val === 'string' ? val : JSON.stringify(val);
		let attempt = 0;
		while (attempt < 3) {
			try {
				await env.DB.prepare(
					`
					INSERT INTO kv_store (key, value, updated_at) 
					VALUES (?, ?, ?) 
					ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
				`,
				)
					.bind(key, newData, Date.now())
					.run();
				return;
			} catch (e) {
				if (e.message.includes('429') && attempt < 2) {
					attempt++;
					await new Promise((res) => setTimeout(res, 300));
				} else {
					throw e;
				}
			}
		}
	} catch (e) {
		console.error(`putKV failed for "${key}":`, e.message);
	}
}

// Delete a key directly from D1
export async function delKV(env, key) {
	try {
		await env.DB.prepare('DELETE FROM kv_store WHERE key = ?').bind(key).run();
	} catch (e) {
		console.error(`delKV failed for "${key}":`, e);
	}
}

// Append a unique value to an array
export async function appendUnique(env, key, value) {
	const list = await getKV(env, key, []);
	const currentArray = Array.isArray(list) ? list : [];

	if (!currentArray.includes(value)) {
		currentArray.push(value);
		await putKV(env, key, currentArray);
	}
	return currentArray;
}

// Remove a value from an array
export async function removeFromList(env, key, value, deleteIfEmpty = false) {
	const list = await getKV(env, key, []);
	const out = (Array.isArray(list) ? list : []).filter((v) => v !== value);
	if (out.length === 0 && deleteIfEmpty) {
		await delKV(env, key);
	} else {
		await putKV(env, key, out);
	}
	return out;
}

// Read an array and dedupe it on the way out
export async function getDedupedList(env, key) {
	const list = await getKV(env, key, []);
	if (!Array.isArray(list)) return [];
	const deduped = [...new Set(list)];
	if (deduped.length !== list.length) {
		await putKV(env, key, deduped);
	}
	return deduped;
}

// Increment a numeric counter
export async function incrementCounter(env, key, delta = 1) {
	const current = await getKV(env, key, 0);
	const next = (typeof current === 'number' ? current : 0) + delta;
	await putKV(env, key, next);
	return next;
}

// Increment a daily metric tracker
export async function incrementDailyCounter(env, type) {
	const date = new Date().toISOString().split('T')[0];
	const key = `daily:${type}:${date}`;
	const current = await getKV(env, key, 0);
	const next = current + 1;
	await putKV(env, key, next);
	return next;
}

// Resolves aliases using safe getKV calls
export async function resolveTID(env, input) {
	if (!input) return null;
	if (input.startsWith('u_')) {
		return await getKV(env, `alias:${input}`, null);
	}
	if (/^\d{7,}$/.test(input)) return input;
	return null;
}

// Links aliases safely via D1
export async function linkAlias(env, alias, tid) {
	await putKV(env, `alias:${alias}`, tid.toString());
}

// Maps local message IDs to global tracking IDs
export async function saveMsgMap(env, roomId, userId, msgId, globalId) {
	await putKV(env, `msg_map:${roomId}:${userId}:${msgId}`, globalId);
}

// Maps global tracking IDs back to local recipient message IDs
export async function saveMsgLink(env, roomId, globalId, userId, localId) {
	await putKV(env, `msg_link:${roomId}:${globalId}:${userId}`, localId.toString());
}

// Retrieves mapped message IDs
export async function getMsgLink(env, roomId, globalId, userId) {
	try {
		return await getKV(env, `msg_link:${roomId}:${globalId}:${userId}`, null);
	} catch (e) {
		return null;
	}
}

// Logs incoming/outgoing transaction flows in the economy
export async function trackEconomy(env, amount, type = 'faucet') {
	const date = new Date().toISOString().split('T')[0];
	const dailyKey = `econ:daily:${type}:${date}`;
	const currentDaily = await getKV(env, dailyKey, 0);
	await putKV(env, dailyKey, currentDaily + amount);
	await incrementCounter(env, `econ_total_${type}`, amount);
}
