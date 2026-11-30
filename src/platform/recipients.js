// src/platform/recipients.js
//
// Decides which transport a chat_id is delivered on. Every outbound Bot API
// call goes through tg(), which asks this module whether the recipient is a
// Telegram chat or a web user. A user who has both (logged into the web app
// with Telegram) is delivered on whichever transport they used last.

const CACHE_TTL_MS = 5000;
const cache = new Map(); // chatId -> { value, expires }

const isNumeric = (s) => /^-?\d+$/.test(s);

export function forgetRecipient(chatId) {
	if (chatId === null || chatId === undefined) return;
	cache.delete(String(chatId));
}

/**
 * @returns {Promise<{kind:'telegram', chatId:string, userId:string|null} | {kind:'web', userId:string} | null>}
 */
export async function resolveRecipient(env, chatId) {
	if (chatId === null || chatId === undefined || chatId === '') return null;
	const s = String(chatId);

	// Negative ids are Telegram groups/channels; never web users.
	if (s.startsWith('-')) return { kind: 'telegram', chatId: s, userId: null };

	const hit = cache.get(s);
	if (hit && hit.expires > Date.now()) return hit.value;

	const value = await lookup(env, s);
	cache.set(s, { value, expires: Date.now() + CACHE_TTL_MS });
	if (cache.size > 5000) cache.delete(cache.keys().next().value);
	return value;
}

async function lookup(env, s) {
	const db = env?.DB;
	if (!db) return isNumeric(s) ? { kind: 'telegram', chatId: s, userId: null } : null;

	let userId = s;
	let tgId = null;

	if (isNumeric(s)) {
		// A Telegram id: find the account it belongs to (legacy accounts use the id itself as the PK).
		tgId = s;
		const idRow = await db.prepare('SELECT id FROM identities WHERE telegram_id = ?').bind(s).first();
		if (idRow) userId = idRow.id;
	} else {
		const idRow = await db.prepare('SELECT telegram_id FROM identities WHERE id = ?').bind(s).first();
		if (idRow?.telegram_id) tgId = String(idRow.telegram_id);
	}

	const row = await db.prepare('SELECT id, telegram_id, active_transport FROM users WHERE id = ?').bind(userId).first();
	if (!tgId && row?.telegram_id) tgId = String(row.telegram_id);

	if (!row) {
		// Unknown account: Telegram ids still go to Telegram (e.g. the admin chat).
		return tgId ? { kind: 'telegram', chatId: tgId, userId: null } : { kind: 'web', userId: s };
	}

	const primary = row.active_transport === 'web' || !tgId ? { kind: 'web', userId: row.id } : { kind: 'telegram', chatId: tgId, userId: row.id };
	// Signed in on both: the other app gets a copy of everything (see lib/telegram.js).
	if (tgId && env.MIRROR_DELIVERY !== 'off') {
		const web = await db
			.prepare("SELECT 1 FROM user_sessions WHERE user_id = ? AND expires_at > ? AND session_id NOT LIKE 'bot_%' AND session_id NOT LIKE 'fed_%' LIMIT 1")
			.bind(row.id, Date.now())
			.first()
			.catch(() => null);
		if (web) primary.mirror = primary.kind === 'web' ? { kind: 'telegram', chatId: tgId, userId: row.id } : { kind: 'web', userId: row.id };
	}
	return primary;
}

/**
 * Records which transport the user just spoke on, so replies and notifications follow them.
 */
export async function noteActiveTransport(env, user, transport) {
	if (!user?.id) return;
	if (transport !== 'web' && transport !== 'telegram') return; // e.g. 'internal': the system acting for the user
	if ((user.activeTransport || null) === transport) return;
	// Telegram is the implicit default for accounts that have a Telegram identity,
	// so only write when switching to or away from 'web'.
	if (transport === 'telegram' && !user.activeTransport) return;

	await env.DB.prepare('UPDATE users SET active_transport = ? WHERE id = ?').bind(transport, user.id).run();
	user.activeTransport = transport;
	forgetRecipient(user.id);
	const tgRow = await env.DB.prepare('SELECT telegram_id FROM identities WHERE id = ?').bind(user.id).first().catch(() => null);
	if (tgRow?.telegram_id) forgetRecipient(tgRow.telegram_id);
}
