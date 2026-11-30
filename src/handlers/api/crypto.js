// src/handlers/api/crypto.js

/**
 * Hash a password using PBKDF2 with SHA-256 (Native Web Crypto)
 */
export async function hashPassword(password) {
	const encoder = new TextEncoder();
	const salt = crypto.getRandomValues(new Uint8Array(16));
	const keyMaterial = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits', 'deriveKey']);
	const pbkdf2Key = await crypto.subtle.deriveKey(
		{
			name: 'PBKDF2',
			salt: salt,
			iterations: 100000,
			hash: 'SHA-256',
		},
		keyMaterial,
		{ name: 'AES-GCM', length: 256 },
		true,
		['encrypt', 'decrypt'],
	);
	const exportedKey = await crypto.subtle.exportKey('raw', pbkdf2Key);
	const hashBuffer = new Uint8Array(exportedKey);

	const saltHex = Array.from(salt)
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');
	const hashHex = Array.from(hashBuffer)
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');
	return `${saltHex}:${hashHex}`;
}

/**
 * Verify a password against a stored PBKDF2 hash (Native Web Crypto)
 */
export async function verifyPassword(password, storedHash) {
	const parts = storedHash.split(':');
	if (parts.length !== 2) return false;
	const [saltHex, hashHex] = parts;
	const salt = new Uint8Array(saltHex.match(/.{1,2}/g).map((byte) => parseInt(byte, 16)));

	const encoder = new TextEncoder();
	const keyMaterial = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits', 'deriveKey']);
	const pbkdf2Key = await crypto.subtle.deriveKey(
		{
			name: 'PBKDF2',
			salt: salt,
			iterations: 100000,
			hash: 'SHA-256',
		},
		keyMaterial,
		{ name: 'AES-GCM', length: 256 },
		true,
		['encrypt', 'decrypt'],
	);
	const exportedKey = await crypto.subtle.exportKey('raw', pbkdf2Key);
	const hashBuffer = new Uint8Array(exportedKey);
	const currentHashHex = Array.from(hashBuffer)
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');
	return currentHashHex === hashHex;
}

/**
 * Validates the HMAC-SHA-256 signature provided by the Telegram Login Widget
 */
export async function verifyTelegramHash(data, botToken) {
	const { hash, ...dataCheck } = data;
	const checkString = Object.keys(dataCheck)
		.sort()
		.map((k) => `${k}=${dataCheck[k]}`)
		.join('\n');

	const encoder = new TextEncoder();
	const tokenHash = await crypto.subtle.digest('SHA-256', encoder.encode(botToken));
	const secretKey = await crypto.subtle.importKey('raw', tokenHash, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);

	const signature = await crypto.subtle.sign('HMAC', secretKey, encoder.encode(checkString));
	const computedHash = Array.from(new Uint8Array(signature))
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');

	return computedHash === hash;
}

/**
 * Parse and securely verify RS256 signatures of Google ID Tokens (JWT)
 */
export async function verifyGoogleIdToken(token, clientId) {
	try {
		const [headerB64, payloadB64, signatureB64] = token.split('.');
		const payload = JSON.parse(atob(payloadB64.replace(/-/g, '+').replace(/_/g, '/')));

		const nowSec = Math.floor(Date.now() / 1000);
		if (payload.aud !== clientId) return null;
		if (payload.iss !== 'accounts.google.com' && payload.iss !== 'https://accounts.google.com') return null;
		if (payload.exp < nowSec) return null;

		const res = await fetch('https://www.googleapis.com/oauth2/v3/certs');
		const { keys } = await res.json();
		const header = JSON.parse(atob(headerB64));
		const jwk = keys.find((k) => k.kid === header.kid);
		if (!jwk) return null;

		const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);

		const data = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
		const signature = new Uint8Array(
			atob(signatureB64.replace(/-/g, '+').replace(/_/g, '/'))
				.split('')
				.map((c) => c.charCodeAt(0)),
		);

		const isValid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, data);
		return isValid ? payload : null;
	} catch (e) {
		console.error('[GOOGLE-ID-TOKEN-FAIL]', e);
		return null;
	}
}
