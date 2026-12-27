// src/platform/federation/client.js
//
// Signed JSON requests to other servers.

import { signRequest } from './keys.js';
import { fedFetch } from './relay.js';

/** @returns {{status: number, data: object}} status 0: no answer. Never throws. */
export async function signedFetch(env, method, url, payload, { timeout = 8000 } = {}) {
	try {
		const body = payload === undefined ? '' : JSON.stringify(payload);
		const headers = { ...(await signRequest(env, method, url, body)), ...(body ? { 'Content-Type': 'application/json' } : {}) };
		const res = await fedFetch(env, url, { method, headers, body: body || undefined, redirect: 'manual', signal: AbortSignal.timeout(timeout) });
		const data = await res.json().catch(() => null);
		return { status: res.status, data: data && typeof data === 'object' ? data : {} };
	} catch (e) {
		return { status: 0, data: { error: e?.name || 'network_error' } };
	}
}

export const signedPost = (env, url, payload, opts) => signedFetch(env, 'POST', url, payload, opts);
