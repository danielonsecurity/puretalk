// src/platform/federation/keys.js
//
// Each instance has a name and an Ed25519 key pair. Server-to-server requests
// are signed; hosts only accept servers their admin approved (fed_peers).

import { getKV, putKV } from '../../lib/kv.js';

const ALG = { name: 'Ed25519' };
const MAX_SKEW_MS = 5 * 60 * 1000;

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

/** Headers that authenticate a request from this server. body: text, or bytes (media). */
export async function signRequest(env, method, url, body = '') {
	const key = await serverKey(env);
	const time = String(Date.now());
	const path = new URL(url).pathname;
	const sig = await crypto.subtle.sign(ALG, key.privateKey, new TextEncoder().encode(canonical(method, path, time, await digest(body))));
	return {
		'X-PT-Server': key.name,
		'X-PT-Key': key.publicKey,
		'X-PT-Time': time,
		'X-PT-Signature': b64u(sig),
	};
}

/**
 * Checks a signed request. Returns { name, publicKey } of the sending server,
 * or throws { status, error }.
 */
export async function verifyRequest(request, body) {
	const name = request.headers.get('X-PT-Server');
	const publicKey = request.headers.get('X-PT-Key');
	const time = Number(request.headers.get('X-PT-Time'));
	const sig = request.headers.get('X-PT-Signature');
	if (!name || !publicKey || !time || !sig) throw { status: 401, error: 'unsigned' };
	if (!/^[a-z0-9.:-]{1,100}$/i.test(name)) throw { status: 400, error: 'bad_server_name' };
	if (Math.abs(Date.now() - time) > MAX_SKEW_MS) throw { status: 401, error: 'clock_skew' };
	let ok = false;
	try {
		const key = await crypto.subtle.importKey('raw', unb64u(publicKey), ALG, false, ['verify']);
		const path = new URL(request.url).pathname;
		ok = await crypto.subtle.verify(ALG, key, unb64u(sig), new TextEncoder().encode(canonical(request.method, path, time, await digest(body))));
	} catch {
		ok = false;
	}
	if (!ok) throw { status: 401, error: 'bad_signature' };
	return { name, publicKey };
}
