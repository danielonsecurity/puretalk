// src/lib/socket-token.js
//
// Who opens a WebSocket. The token doesn't belong in the address: proxies write those to
// their logs. Programs send it as `Authorization: Bearer <token>`. A browser can't, so the web
// app offers two subprotocols, `puretalk` and `token.<token>`; the server picks `puretalk`.
// `?token=` still works, for programs that haven't changed.

export const SOCKET_PROTOCOL = 'puretalk';

const offers = (header) => String(header || '').split(',').map((s) => s.trim());
export const offersPureTalk = (header) => offers(header).includes(SOCKET_PROTOCOL);

export function socketToken(protocols, authorization, url) {
	const offered = offers(protocols).find((p) => p.startsWith('token.'));
	return offered?.slice(6) || /^Bearer\s+(\S+)$/i.exec(authorization || '')?.[1] || url.searchParams.get('token');
}
