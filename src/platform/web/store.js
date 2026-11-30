// src/platform/web/store.js
//
// Persistent per-user "bot chat" for web users. Message payloads have this shape
// (also what the client receives):
//
// {
//   message_id, rev, date (unix s), direction: 'in' | 'out',
//   html,                    // Telegram-HTML body (text or caption)
//   text,                    // plain-text version, used for reply_to_message / copies
//   media?: { kind, url, format?, spoiler?, tg_file_id?, mime? },
//   dice?: { emoji, value },
//   reply_markup?: { inline_keyboard },
//   reply_to_message_id?, edit_date?, deleted?,
//   meta?: { kind: 'relay', sender: { name } } | { kind: 'invoice' },
//   client_id?               // echo of the client's optimistic id (direction 'in')
// }

export const HISTORY_LIMIT = 100;
// Web message ids start here, so they never collide with Telegram message ids
// (which stay far below): an id alone says which app it belongs to.
export const WEB_ID_BASE = 1_000_000_000_000;
export const RETENTION_MS = 24 * 60 * 60 * 1000;

async function bump(env, userId, newMessage) {
	const sql = newMessage
		? `INSERT INTO web_chats (user_id, last_message_id, last_rev) VALUES (?, ${WEB_ID_BASE}, 1)
		   ON CONFLICT(user_id) DO UPDATE SET last_message_id = MAX(last_message_id + 1, ${WEB_ID_BASE}), last_rev = last_rev + 1
		   RETURNING last_message_id, last_rev`
		: `INSERT INTO web_chats (user_id, last_message_id, last_rev) VALUES (?, 0, 1)
		   ON CONFLICT(user_id) DO UPDATE SET last_rev = last_rev + 1
		   RETURNING last_message_id, last_rev`;
	const row = await env.DB.prepare(sql).bind(String(userId)).first();
	return { messageId: row.last_message_id, rev: row.last_rev };
}

export async function insertMessage(env, userId, direction, payload) {
	const { messageId, rev } = await bump(env, userId, true);
	const msg = {
		...payload,
		message_id: messageId,
		rev,
		direction,
		date: payload.date || Math.floor(Date.now() / 1000),
	};
	await env.DB.prepare(
		'INSERT INTO web_messages (user_id, message_id, rev, direction, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)',
	)
		.bind(String(userId), messageId, rev, direction, JSON.stringify(msg), Date.now())
		.run();
	return msg;
}

export async function getMessage(env, userId, messageId) {
	const id = Number(messageId);
	if (!Number.isFinite(id)) return null;
	const row = await env.DB.prepare('SELECT payload, deleted FROM web_messages WHERE user_id = ? AND message_id = ?')
		.bind(String(userId), id)
		.first();
	if (!row || row.deleted) return null;
	return JSON.parse(row.payload);
}

/** Applies `patch` to a stored message and bumps its rev. Returns the new payload or null. */
export async function updateMessage(env, userId, messageId, patch) {
	const current = await getMessage(env, userId, messageId);
	if (!current) return null;
	const { rev } = await bump(env, userId, false);
	const next = { ...current, ...patch, rev };
	for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
	await env.DB.prepare('UPDATE web_messages SET payload = ?, rev = ? WHERE user_id = ? AND message_id = ?')
		.bind(JSON.stringify(next), rev, String(userId), current.message_id)
		.run();
	return next;
}

export async function deleteMessage(env, userId, messageId) {
	const current = await getMessage(env, userId, messageId);
	if (!current) return null;
	const { rev } = await bump(env, userId, false);
	const tomb = { message_id: current.message_id, rev, direction: current.direction, date: current.date, deleted: true };
	await env.DB.prepare('UPDATE web_messages SET payload = ?, rev = ?, deleted = 1 WHERE user_id = ? AND message_id = ?')
		.bind(JSON.stringify(tomb), rev, String(userId), current.message_id)
		.run();
	return tomb;
}

/**
 * Messages changed after `afterRev` (including tombstones), or the latest
 * HISTORY_LIMIT messages when afterRev is 0.
 */
export async function listSince(env, userId, afterRev = 0) {
	const uid = String(userId);
	let rows;
	if (!afterRev) {
		({ results: rows } = await env.DB.prepare(
			'SELECT payload FROM web_messages WHERE user_id = ? AND deleted = 0 ORDER BY message_id DESC LIMIT ?',
		)
			.bind(uid, HISTORY_LIMIT)
			.all());
		rows.reverse();
	} else {
		({ results: rows } = await env.DB.prepare('SELECT payload FROM web_messages WHERE user_id = ? AND rev > ? ORDER BY rev ASC LIMIT 500')
			.bind(uid, Number(afterRev))
			.all());
	}
	const chat = await env.DB.prepare('SELECT last_rev FROM web_chats WHERE user_id = ?').bind(uid).first();
	return { messages: rows.map((r) => JSON.parse(r.payload)), rev: chat?.last_rev || 0 };
}

export async function recentIncoming(env, userId, limit = 3) {
	const { results } = await env.DB.prepare(
		"SELECT payload FROM web_messages WHERE user_id = ? AND direction = 'in' ORDER BY message_id DESC LIMIT ?",
	)
		.bind(String(userId), limit)
		.all();
	return results.map((r) => JSON.parse(r.payload));
}

export async function getReplyKeyboard(env, userId) {
	const row = await env.DB.prepare('SELECT reply_keyboard FROM web_chats WHERE user_id = ?').bind(String(userId)).first();
	return row?.reply_keyboard ? JSON.parse(row.reply_keyboard) : null;
}

export async function setReplyKeyboard(env, userId, keyboard) {
	await env.DB.prepare(
		`INSERT INTO web_chats (user_id, reply_keyboard) VALUES (?, ?)
		 ON CONFLICT(user_id) DO UPDATE SET reply_keyboard = excluded.reply_keyboard`,
	)
		.bind(String(userId), keyboard ? JSON.stringify(keyboard) : null)
		.run();
}

/**
 * Drops a message's content once it has reached the user (ephemeral by design).
 * The row stays as a tombstone so its id still works for replies; the rev is
 * unchanged, so clients that already have the message keep it.
 */
export async function forgetContent(env, userId, messageId, keep = {}) {
	const current = await getMessage(env, userId, messageId);
	if (!current) return;
	const stub = { message_id: current.message_id, rev: current.rev, direction: current.direction, date: current.date, deleted: true, expired: true, ...keep };
	await env.DB.prepare('UPDATE web_messages SET payload = ?, deleted = 1 WHERE user_id = ? AND message_id = ?')
		.bind(JSON.stringify(stub), String(userId), current.message_id)
		.run();
}

/** The message, or just its id/direction if its content was already delivered and forgotten. */
export async function getMessageRef(env, userId, messageId) {
	const id = Number(messageId);
	if (!Number.isFinite(id)) return null;
	const row = await env.DB.prepare('SELECT payload FROM web_messages WHERE user_id = ? AND message_id = ?').bind(String(userId), id).first();
	return row ? JSON.parse(row.payload) : null;
}

export async function purgeOldWebMessages(env) {
	await env.DB.prepare('DELETE FROM web_messages WHERE created_at < ?')
		.bind(Date.now() - RETENTION_MS)
		.run();
}

/** Builds the Telegram Message object handlers expect (e.g. for reply_to_message or callback.message). */
export function toTelegramMessage(userId, stored) {
	if (!stored) return null;
	const isOut = stored.direction === 'out';
	const msg = {
		message_id: stored.message_id,
		date: stored.date,
		chat: { id: String(userId), type: 'private' },
		from: isOut ? { id: 0, is_bot: true, first_name: 'PureTalk' } : { id: String(userId), is_bot: false },
	};
	if (stored.media) msg.caption = stored.text || '';
	else msg.text = stored.text || '';
	if (stored.reply_markup) msg.reply_markup = stored.reply_markup;
	if (stored.media?.kind === 'sticker') msg.sticker = { file_id: stored.media.tg_file_id || stored.media.url, emoji: stored.media.emoji };
	if (stored.dice) msg.dice = stored.dice;
	return msg;
}
