// src/platform/federation/keyname.js
//
// Names made from a key: pt-<16 characters>, the start of the key's SHA-256 in base32.
// A server whose name begins with one must have that key, so whoever carries its traffic
// (a relay) can't pose as it.

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';

export const isKeyLabel = (label) => /^pt-[a-z2-7]{16}$/.test(label);

/** @param publicKey 32 raw bytes in unpadded base64url */
export async function keyLabel(publicKey) {
	const raw = Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
	const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', raw)).slice(0, 10);
	let bits = '';
	for (const b of hash) bits += b.toString(2).padStart(8, '0');
	return `pt-${bits.match(/.{5}/g).map((x) => B32[parseInt(x, 2)]).join('')}`;
}

/** False only for a name made from another key. */
export async function nameFitsKey(name, publicKey) {
	const label = String(name).split('.')[0];
	if (!isKeyLabel(label)) return true;
	return (await keyLabel(String(publicKey)).catch(() => null)) === label;
}
