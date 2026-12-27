// A complete server for the PureTalk network in one file, written from
// docs/PROTOCOL.md alone: it shares no code with PureTalk and needs only Node.
// It has one user, "Echo", a program that repeats what it's told. Programs don't meet
// people: it only takes part in test chats, unless you give it a person as its user.
//
//   node tiny-server.mjs https://my.example.com 8080 https://puretalk.chat
//                        (our public address)    (port) (a server to join)
//
// It listens on 127.0.0.1: put a reverse proxy with https (Caddy, nginx) in front.
// State is in memory and the key is new on every start; a real server keeps its key.

import http from 'node:http';
import { createHash, generateKeyPairSync, createPublicKey, randomUUID, sign, verify } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const API = '/api/federation/v1';
const sha256 = (body) => createHash('sha256').update(body).digest('base64url');

/** The text both sides sign: eight lines and the body's hash (PROTOCOL.md, "Signing"). */
export const signedText = ({ from, to, method, path, time, nonce, body }) =>
	['puretalk-fed-2', from, to, method, path, time, nonce, sha256(body)].join('\n');

export function createTinyServer({ url, user = { nickname: 'Echo', bot: true, gender: 'a' }, reply = (text) => `You said: ${text}`, blocklist = null, listed = false }) {
	const name = new URL(url).host.toLowerCase();
	const { publicKey, privateKey } = generateKeyPairSync('ed25519');
	const myKey = publicKey.export({ format: 'jwk' }).x;
	const me = { id: 'echo', nsfwEnabled: false, botLang: 'en', verified: true, ...user };

	const peers = new Map(); // name -> { url, key }
	const seen = new Map(); // nonces and message refs -> expiry
	const once = (key) => {
		const now = Date.now();
		for (const [k, until] of seen) if (until < now) seen.delete(k);
		if (seen.has(key)) return false;
		seen.set(key, now + 60 * 60 * 1000);
		return true;
	};
	let held = null; // { ticket, peer, until }: reserved, not confirmed yet
	let chat = null; // { id, peer, them }

	const about = { network: 'puretalk', software: 'tiny-server', name, url, key: myKey, protocol: 2, min_protocol: 2, mode: 'open', capabilities: [...(me.bot ? ['test'] : []), ...(blocklist ? ['blocklist'] : [])], listed, online: 1, rooms: 0, nsfw: false };

	async function call(server, path, payload) {
		const body = JSON.stringify(payload);
		const f = { from: name, to: new URL(server).host.toLowerCase(), method: 'POST', path: API + path, time: String(Date.now()), nonce: randomUUID(), body };
		const res = await fetch(server + f.path, {
			method: 'POST',
			redirect: 'manual',
			signal: AbortSignal.timeout(8000),
			headers: {
				'Content-Type': 'application/json',
				'X-PT-Server': name,
				'X-PT-Key': myKey,
				'X-PT-To': f.to,
				'X-PT-Time': f.time,
				'X-PT-Nonce': f.nonce,
				'X-PT-Signature-2': sign(null, Buffer.from(signedText(f)), privateKey).toString('base64url'),
			},
			body,
		});
		return { status: res.status, data: await res.json().catch(() => ({})) };
	}

	/** A server is what its own address says it is. */
	async function ask(server) {
		const info = await (await fetch(`${server}${API}/server`, { redirect: 'manual', signal: AbortSignal.timeout(8000) })).json();
		if (info.network !== 'puretalk' || String(info.name).toLowerCase() !== new URL(server).host.toLowerCase()) throw new Error('not who it says it is');
		return { url: server, key: info.key };
	}

	function authenticate(req, body) {
		const h = (k) => String(req.headers[k] || '');
		const f = { from: h('x-pt-server').toLowerCase(), to: h('x-pt-to').toLowerCase(), method: req.method, path: req.url, time: h('x-pt-time'), nonce: h('x-pt-nonce'), body };
		if (f.to !== name) throw [401, 'wrong_destination'];
		if (!(Math.abs(Date.now() - Number(f.time)) < 5 * 60 * 1000)) throw [401, 'clock_skew'];
		if (!/^[\w-]{16,64}$/.test(f.nonce)) throw [401, 'bad_nonce'];
		let ok = false;
		try {
			const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: h('x-pt-key') }, format: 'jwk' });
			ok = verify(null, Buffer.from(signedText(f)), key, Buffer.from(h('x-pt-signature-2'), 'base64url'));
		} catch {}
		if (!ok) throw [401, 'bad_signature'];
		return { name: f.from, key: h('x-pt-key'), nonce: f.nonce };
	}

	const hold = (peer, b) => {
		if (chat || held?.until > Date.now() || typeof b.ticket !== 'string' || !b.user) return { candidate: null };
		held = { ticket: b.ticket, peer, them: b.user, until: Date.now() + 30000 };
		const { nickname, bio, country, ...lean } = me; // the name comes with the confirmation
		return { candidate: lean };
	};

	const handlers = {
		'/match/offer': (peer, b) => {
			const minor = !(Number(b.user?.age) >= 18);
			return me.bot || b.user?.bot || minor ? { candidate: null } : hold(peer, b);
		},
		'/match/test': (peer, b) => {
			if (!me.bot) throw [404, 'not_found'];
			return hold(peer, b);
		},
		'/match/confirm': (peer, b) => {
			const t = held;
			if (!t || t.ticket !== b.ticket || t.peer !== peer) throw [404, 'unknown_ticket'];
			held = null;
			if (b.accept !== true) return { ok: true };
			if (t.until < Date.now()) throw [409, 'gone'];
			chat = { id: t.ticket, peer, them: String(t.them.id) };
			return { ok: true, user: me };
		},
		'/chat/send': (peer, b) => {
			if (!chat || chat.peer !== peer || chat.them !== b.from || b.to !== me.id || b.chat !== chat.id) throw [409, 'no_chat'];
			if (b.ref && !once(`msg:${peer}:${b.ref}`)) return { ok: true };
			const c = chat;
			const text = b.text || (b.media ? `a ${b.media.kind}` : '');
			setImmediate(() => call(peers.get(peer).url, '/chat/send', { chat: c.id, from: me.id, to: c.them, ref: randomUUID(), reply_ref: b.ref, text: reply(text) }).then(
				(r) => r.status === 409 && chat === c && (chat = null), // they no longer have this chat
				() => {},
			));
			return { ok: true };
		},
		'/chat/end': (peer, b) => {
			if (chat && chat.peer === peer && chat.them === b.from && b.chat === chat.id) chat = null;
			return { ok: true };
		},
		'/blocklist': () => ({ servers: blocklist?.() || [] }), // servers we'd warn others about
		'/peers': () => ({ peers: [...peers].map(([n, p]) => ({ name: n, ...p })) }),
	};

	const server = http.createServer(async (req, res) => {
		const send = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
		try {
			if (req.url === `${API}/server`) return send(200, about);
			const chunks = [];
			let size = 0;
			for await (const c of req) {
				if ((size += c.length) > 16384) return send(413, { error: 'too_large' });
				chunks.push(c);
			}
			const body = Buffer.concat(chunks);
			const caller = authenticate(req, body);
			const data = JSON.parse(body.toString() || '{}');
			const path = req.url.slice(API.length);
			if (path === '/hello') {
				if (new URL(data.url).host.toLowerCase() !== caller.name) throw [400, 'name_mismatch'];
				const info = await ask(new URL(data.url).origin);
				if (info.key !== caller.key) throw [403, 'key_mismatch'];
				peers.set(caller.name, info);
				return send(200, { status: 'approved', name });
			}
			const known = peers.get(caller.name);
			if (!known) throw [403, 'pending_approval'];
			if (known.key !== caller.key) throw [403, 'key_mismatch'];
			if (!once(`req:${caller.name}:${caller.nonce}`)) throw [401, 'replayed'];
			if (!Object.hasOwn(handlers, path)) throw [404, 'not_found'];
			return send(200, handlers[path](caller.name, data));
		} catch (e) {
			return Array.isArray(e) ? send(e[0], { error: e[1] }) : send(400, { error: 'bad_request' });
		}
	});

	return {
		server,
		peers,
		call,
		get chat() {
			return chat;
		},
		listen: (port, host) => new Promise((r) => server.listen(port, host, r)),
		/** Joins the network through a server already on it. */
		async join(other) {
			other = new URL(other).origin;
			peers.set(new URL(other).host.toLowerCase(), await ask(other));
			return call(other, '/hello', { url });
		},
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const [url, port, other] = process.argv.slice(2);
	if (!url || !port || !other) {
		console.error('usage: node tiny-server.mjs <our public url> <port> <server to join>');
		process.exit(1);
	}
	const tiny = createTinyServer({ url: new URL(url).origin });
	await tiny.listen(Number(port), '127.0.0.1');
	console.log('joined:', await tiny.join(other));
}
