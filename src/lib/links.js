// src/lib/links.js
//
// Shareable PureTalk links (invites, inbox, referrals, rooms, parties). They
// point at the web app, which offers "Open in Telegram" or "Continue in the
// browser", so they work for people on either app:
//
//   https://app.puretalk.chat/start/<payload>   (WEBAPP_URL on other instances)
//
// Both lead to the same /start <payload> handling as t.me/<bot>?start=<payload>.

export function startLink(payload, env = globalThis.env) {
	// The web app is wherever WEBAPP_URL says, else served by this server itself.
	const base = (env?.WEBAPP_URL || env?.PUBLIC_BASE_URL || 'https://app.puretalk.chat').replace(/\/$/, '');
	return `${base}/start/${encodeURIComponent(String(payload))}`;
}

/** The Telegram-only form, for places that must open the Telegram app directly. */
export function telegramStartLink(payload, env = globalThis.env) {
	return `https://t.me/${env?.BOT_USERNAME || 'PureTalkBot'}?start=${encodeURIComponent(String(payload))}`;
}
