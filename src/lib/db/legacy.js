// src/lib/db/legacy.js

// Read a value directly from D1
export async function getDb(env, key, defaultVal) {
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
		console.error(`getDb failed for "${key}":`, e);
		return defaultVal;
	}
}

// Write a value directly to D1 with SQLite UPSERT
export async function putDb(env, key, val) {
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
		console.error(`putDb failed for "${key}":`, e.message);
	}
}

// Delete a key directly from D1
export async function delDb(env, key) {
	try {
		await env.DB.prepare('DELETE FROM kv_store WHERE key = ?').bind(key).run();
	} catch (e) {
		console.error(`delDb failed for "${key}":`, e);
	}
}

// Append a unique value to an array
export async function appendUnique(env, key, value) {
	const list = await getDb(env, key, []);
	const currentArray = Array.isArray(list) ? list : [];

	if (!currentArray.includes(value)) {
		currentArray.push(value);
		await putDb(env, key, currentArray);
	}
	return currentArray;
}

// Remove a value from an array
export async function removeFromList(env, key, value, deleteIfEmpty = false) {
	const list = await getDb(env, key, []);
	const out = (Array.isArray(list) ? list : []).filter((v) => v !== value);
	if (out.length === 0 && deleteIfEmpty) {
		await delDb(env, key);
	} else {
		await putDb(env, key, out);
	}
	return out;
}

// Read an array and dedupe it on the way out
export async function getDedupedList(env, key) {
	const list = await getDb(env, key, []);
	if (!Array.isArray(list)) return [];
	const deduped = [...new Set(list)];
	if (deduped.length !== list.length) {
		await putDb(env, key, deduped);
	}
	return deduped;
}

// Increment a numeric counter
export async function incrementCounter(env, key, delta = 1) {
	const current = await getDb(env, key, 0);
	const next = (typeof current === 'number' ? current : 0) + delta;
	await putDb(env, key, next);
	return next;
}

// Increment a daily metric tracker
export async function incrementDailyCounter(env, type) {
	const date = new Date().toISOString().split('T')[0];
	const key = `daily:${type}:${date}`;
	const current = await getDb(env, key, 0);
	const next = current + 1;
	await putDb(env, key, next);
	return next;
}
