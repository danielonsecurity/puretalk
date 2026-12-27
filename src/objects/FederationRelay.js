// src/objects/FederationRelay.js
//
// One Durable Object per relayed server (platform/federation/relay.js): it holds that
// server's WebSocket and passes requests through it. The Worker has checked who is
// connecting before it forwards /connect here; nothing reaches this object directly.
// Between requests it hibernates, so an idle server costs nothing.

import { createLink } from '../platform/federation/relay.js';

export class FederationRelay {
	constructor(state, env) {
		this.state = state;
		this.env = env;
		this.link = createLink((text) => {
			// The newest socket: an older one may still be closing.
			const ws = this.state.getWebSockets().sort((a, b) => (b.deserializeAttachment()?.at || 0) - (a.deserializeAttachment()?.at || 0))[0];
			if (!ws) return false;
			try {
				ws.send(text);
				return true;
			} catch {
				return false;
			}
		});
		if (typeof WebSocketRequestResponsePair !== 'undefined') state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
	}

	async fetch(request) {
		const { pathname } = new URL(request.url);
		if (pathname === '/request') return Response.json(await this.link.request(await request.json()));
		if (pathname === '/connect') {
			const [client, server] = Object.values(new WebSocketPair());
			for (const old of this.state.getWebSockets()) {
				try {
					old.close(4001, 'replaced');
				} catch {}
			}
			this.state.acceptWebSocket(server);
			server.serializeAttachment({ at: Date.now() });
			return new Response(null, { status: 101, webSocket: client });
		}
		return new Response('Not Found', { status: 404 });
	}

	webSocketMessage(ws, raw) {
		this.link.message(raw);
	}

	webSocketClose(ws) {
		// Not when a newer connection took over: that one answers.
		if (!this.state.getWebSockets().some((s) => s !== ws)) this.link.closed();
	}
	webSocketError(ws) {
		this.webSocketClose(ws);
	}
}
