// src/handlers/admin/send.js
//
// What the staff tools (/admin, /mod, the web admin's Tools) send, with every
// account shown the same way: a uuid in their output becomes
// "<code>u_alias</code> · <code>uuid</code>" (one lookup per message), so staff
// can copy whichever they need. Both forms work as input everywhere.

import { sendMessage as rawSendMessage, sendMessageHTML as rawSendMessageHTML, sendMenu as rawSendMenu, sendMenuOrEdit as rawSendMenuOrEdit } from '../../lib/telegram.js';

const UUID_CODE = /(?:\b(?:UUID|ID|Alias):\s*)?<code>([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})<\/code>/gi;

export async function withAliases(text) {
	const env = globalThis.env;
	if (typeof text !== 'string' || !env?.DB) return text;
	const ids = [...new Set([...text.matchAll(UUID_CODE)].map((m) => m[1].toLowerCase()))];
	if (!ids.length) return text;
	const { results } = await env.DB.prepare(`SELECT id, bot_id FROM users WHERE id IN (${ids.map(() => '?').join(',')})`)
		.bind(...ids)
		.all()
		.catch(() => ({ results: [] }));
	const alias = new Map((results || []).map((r) => [String(r.id).toLowerCase(), r.bot_id]));
	return text.replace(UUID_CODE, (whole, id) => {
		const a = alias.get(id.toLowerCase());
		// Already next to its alias ("Alias: <code>u_x</code> | ID: <code>uuid</code>")? Keep it short.
		if (a && text.includes(`<code>${a}</code>`)) return `<code>${id}</code>`;
		return a ? `<code>${a}</code> · <code>${id}</code>` : `<code>${id}</code>`;
	});
}

export const sendMessageHTML = async (chatId, text, token, opts) => rawSendMessageHTML(chatId, await withAliases(text), token, opts);
export const sendMessage = async (chatId, text, token, opts) => rawSendMessage(chatId, await withAliases(text), token, opts);
export const sendMenu = async (chatId, text, buttons, token, mode) => rawSendMenu(chatId, await withAliases(text), buttons, token, mode);
export const sendMenuOrEdit = async (chatId, text, buttons, token, msgId, mode) => rawSendMenuOrEdit(chatId, await withAliases(text), buttons, token, msgId, mode);
