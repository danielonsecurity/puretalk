// src/platform/federation/keys.js
//
// Each instance has a name and an Ed25519 key pair. Server-to-server requests
// are signed; hosts only accept servers their admin approved (fed_peers).
//
// Protocol 1 signed only method, path, time and body, so a server could pass a
// request it received on to another one. Protocol 2 also signs who it's for and a
// nonce. Old signatures are still taken from servers that can't do better.

import { getKV, putKV } from '../../lib/kv.js';
import { supports } from './protocol.js';

const ALG = { name: 'Ed25519' };
export const MAX_SKEW_MS = 5 * 60 * 1000;

const b64u = (buf) => {
	let s = '';
	for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

export function serverName(env) {
	if (env.FEDERATION_NAME) return env.FEDERATION_NAME;
	try {
		return new URL(env.PUBLIC_BASE_URL).host;
	} catch {
		return 'puretalk.chat';
	}
}

let cached = null;

/** Loads (or creates once) this server's signing key. */
export async function serverKey(env) {
	if (cached?.name === serverName(env)) return cached;
	let stored = await getKV(env, 'federation_key', null);
	if (!stored?.private) {
		const pair = await crypto.subtle.generateKey(ALG, true, ['sign', 'verify']);
		stored = {
			private: await crypto.subtle.exportKey('jwk', pair.privateKey),
			public: b64u(await crypto.subtle.exportKey('raw', pair.publicKey)),
		};
		await putKV(env, 'federation_key', stored);
	}
	const privateKey = await crypto.subtle.importKey('jwk', stored.private, ALG, false, ['sign']);
	cached = { name: serverName(env), publicKey: stored.public, privateKey };
	return cached;
}

async function digest(body) {
	return b64u(await crypto.subtle.digest('SHA-256', body instanceof Uint8Array ? body : new TextEncoder().encode(body || '')));
}

const canonical = (method, path, time, bodyHash) => `${method.toUpperCase()}\n${path}\n${time}\n${bodyHash}`;

/** Protocol 2: names both servers and a nonce, so a request can't be used anywhere else, or twice. */
const canonical2 = ({ from, to, method, path, time, nonce, bodyHash }) =>
	['puretalk-fed-2', from, to, method.toUpperCase(), path, time, nonce, bodyHash].join('\n');

/**
 * Headers that authenticate a request from this server. body: text, or bytes (media).
 * Sign again for every attempt: a signature is accepted once.
 */
export async function signRequest(env, method, url, body = '') {
	const key = await serverKey(env);
	const time = String(Date.now());
	const { pathname: path, host } = new URL(url);
	const to = host.toLowerCase();
	const nonce = crypto.randomUUID();
	const bodyHash = await digest(body);
	const sign = async (text) => b64u(await crypto.subtle.sign(ALG, key.privateKey, new TextEncoder().encode(text)));
	const headers = {
		'X-PT-Server': key.name,
		'X-PT-Key': key.publicKey,
		'X-PT-Time': time,
		'X-PT-To': to,
		'X-PT-Nonce': nonce,
		'X-PT-Signature-2': await sign(canonical2({ from: key.name.toLowerCase(), to, method, path, time, nonce, bodyHash })),
	};
	// Only for servers that don't know better: the old signature isn't tied to one server.
	if (!(await supports(env, url, 'sig2'))) headers['X-PT-Signature'] = await sign(canonical(method, path, time, bodyHash));
	return headers;
}

/**
 * Checks a signed request. Returns { name, publicKey, version, onceKey } of the
 * sending server, or throws { status, error }. The caller refuses an onceKey it
 * has seen (host.js authorizePeer).
 */
export async function verifyRequest(env, request, body) {
	const name = request.headers.get('X-PT-Server')?.toLowerCase();
	const publicKey = request.headers.get('X-PT-Key');
	const time = Number(request.headers.get('X-PT-Time'));
	const sig2 = request.headers.get('X-PT-Signature-2');
	const sig = sig2 || request.headers.get('X-PT-Signature');
	if (!name || !publicKey || !time || !sig) throw { status: 401, error: 'unsigned' };
	if (!/^[a-z0-9.:[\]-]{1,100}$/.test(name)) throw { status: 400, error: 'bad_server_name' };
	if (Math.abs(Date.now() - time) > MAX_SKEW_MS) throw { status: 401, error: 'clock_skew' };

	const nonce = request.headers.get('X-PT-Nonce') || '';
	const to = (request.headers.get('X-PT-To') || '').toLowerCase();
	if (sig2) {
		if (to !== serverName(env).toLowerCase()) throw { status: 401, error: 'wrong_destination' };
		if (!/^[\w-]{16,64}$/.test(nonce)) throw { status: 401, error: 'bad_nonce' };
	} else if (env.FEDERATION_LEGACY_SIGNATURES === 'off') {
		throw { status: 401, error: 'signature_outdated' };
	}

	let ok = false;
	try {
		const key = await crypto.subtle.importKey('raw', unb64u(publicKey), ALG, false, ['verify']);
		const path = new URL(request.url).pathname;
		const bodyHash = await digest(body);
		const text = sig2 ? canonical2({ from: name, to, method: request.method, path, time, nonce, bodyHash }) : canonical(request.method, path, time, bodyHash);
		ok = await crypto.subtle.verify(ALG, key, unb64u(sig), new TextEncoder().encode(text));
	} catch {
		ok = false;
	}
	if (!ok) throw { status: 401, error: 'bad_signature' };
	return { name, publicKey, version: sig2 ? 2 : 1, onceKey: `req:${name}:${sig2 ? nonce : sig}` };
}
