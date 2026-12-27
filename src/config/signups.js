// src/config/signups.js
//
// Who may make an account on this server:
//
// - open (default): anyone.
// - invite: only people with the admin's invite link (setup wizard, "Content" step).
// - setup: with SETUP_LINK=required, a new server without an admin takes one person:
//   whoever has its setup link, once (`puretalk-admin setup-link`). Without this the
//   first to sign up becomes admin, and a new address can be found by strangers
//   (HTTPS certificates are listed publicly).
//
// Every way to get an account asks checkSignup() first. People with an account, bots,
// visitors from other servers don't. Members of a Telegram group connected by someone with
// an account can chat in that group, but need the link to open the bot or log in on the web.

import { hasAdmin, instanceSettings } from './instance.js';

export const SETUP_KEY = 'setup_link'; // kv_store: { hash, expires_at }
export const SETUP_LINK_DAYS = 7;

export async function hashCode(code) {
	const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(code)));
	return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 128 random bits, fit for a link and for Telegram's /start. */
export const newCode = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');

/** 'open' | 'invite' | 'setup' */
export async function signupMode(env) {
	if (env.SETUP_LINK === 'required' && !(await hasAdmin(env))) return 'setup';
	return inviteOnly(env) ? 'invite' : 'open';
}

/** The admin's choice; SIGNUPS=invite is where a server starts before they made one. */
export const inviteOnly = (env) => (instanceSettings().signups || env.SIGNUPS) === 'invite';

/** null if this person may make an account, else { error, message }. guest: an account without email. */
export async function checkSignup(env, code, { guest = false } = {}) {
	const mode = await signupMode(env);
	if (mode === 'open') return null;
	const given = typeof code === 'string' && code.length <= 100 ? await hashCode(code) : '';
	if (mode === 'invite') {
		const invite = instanceSettings().inviteCode;
		if (invite && given === (await hashCode(invite))) return null;
		return { error: 'invite_only', message: 'This server is invite-only. Ask its admin for an invite link.' };
	}
	const row = await env.DB.prepare('SELECT value FROM kv_store WHERE key = ?').bind(SETUP_KEY).first();
	const link = row ? JSON.parse(row.value) : null;
	if (guest || !link || !given || given !== link.hash) return { error: 'not_open_yet', message: 'This server isn’t open yet. Its owner sets it up with their setup link.' };
	if (link.expires_at < Date.now()) return { error: 'setup_link_expired', message: 'This setup link has expired. Ask for a new one.' };
	return null;
}

/** 403 for the web, or null. */
export async function refuseSignup(env, code, opts) {
	const no = await checkSignup(env, code, opts);
	return no ? Response.json(no, { status: 403 }) : null;
}
