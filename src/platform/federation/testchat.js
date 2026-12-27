// src/platform/federation/testchat.js
//
// Test chats: a 1-on-1 between two servers with no person in it, to see that everything
// works. They have an endpoint of their own (POST /match/test, capability 'test') and a
// table of their own (fed_tests). Nothing here reads or writes the queue, accounts or
// numbers, so a test can never reach someone who is looking for a chat.
//
//   echo    another server tests with us: "Test partner" repeats what it's told
//   check   we test with another server (admin panel → Federation → Check connection)

import { signedPost } from './client.js';
import { limited } from './limits.js';
import { fetchServerInfo, incompatibility } from './protocol.js';

export const TESTER = 'test-partner';
const CHECKER = 'connection-check';
const TESTS_PER_MINUTE = 10; // from one server
const MAX_MESSAGES = 30; // in one test
const TEST_MS = 10 * 60 * 1000;
const V1 = '/api/federation/v1';

const program = (id, nickname) => ({ id, bot: true, gender: 'a', nsfwEnabled: false, botLang: 'en', verified: true, filters: null, nickname, bio: "I'm a program, for testing.", country: '' });
const lean = ({ nickname, bio, country, ...rest }) => rest;
const ok = (data) => ({ status: 200, data });
const no = (status, error) => ({ status, data: { error } });

/** Is this one of our own test characters, rather than someone's id? */
export const isTestId = (id) => id === TESTER || id === CHECKER;

async function send(env, peer, path, payload) {
	const row = await env.DB.prepare("SELECT url FROM fed_peers WHERE name = ? AND status = 'approved'").bind(peer).first();
	return row?.url ? signedPost(env, `${row.url}${V1}${path}`, payload) : { status: 0, data: {} };
}

const later = (p) => (globalThis.ctx?.waitUntil ? globalThis.ctx.waitUntil(p) : p.catch(() => {}));

/** POST /match/test: like an offer, but only ever answered by the test partner. */
export async function handleTest(env, peer, body) {
	const ticket = String(body?.ticket || '');
	const from = String(body?.user?.id ?? '');
	if (!/^[\w-]{16,64}$/.test(ticket) || !/^[\w.:-]{1,100}$/.test(from) || from === TESTER) return no(400, 'bad_offer');
	if (await limited(env, `fedtest:${peer}`, TESTS_PER_MINUTE)) return no(429, 'slow_down');
	const saved = await env.DB.prepare("INSERT OR IGNORE INTO fed_tests (chat, peer, remote_user_id, kind, state, created_at) VALUES (?, ?, ?, 'echo', 'offered', ?)").bind(ticket, peer, from, Date.now()).run();
	if (!saved?.meta?.changes) return no(400, 'ticket_used');
	return ok({ candidate: lean(program(TESTER, 'Test partner')) });
}

const find = (env, peer, chat) => env.DB.prepare('SELECT * FROM fed_tests WHERE chat = ? AND peer = ? AND created_at > ?').bind(String(chat || ''), peer, Date.now() - TEST_MS).first();
const drop = (env, chat) => env.DB.prepare('DELETE FROM fed_tests WHERE chat = ?').bind(chat).run();

/** The confirmation of a test, or null when the ticket isn't one. */
export async function confirmTest(env, peer, body) {
	const t = await find(env, peer, body?.ticket);
	if (!t || t.kind !== 'echo' || t.state !== 'offered') return null;
	if (body.accept !== true) {
		await drop(env, t.chat);
		return ok({ ok: true });
	}
	await env.DB.prepare("UPDATE fed_tests SET state = 'active' WHERE chat = ?").bind(t.chat).run();
	later(say(env, t, "Hi! I'm the test partner. No person sees this chat; I repeat what you write."));
	return ok({ ok: true, user: program(TESTER, 'Test partner') });
}

/** Their side may still be setting the chat up: try again for a few seconds. */
async function say(env, t, text) {
	const payload = { chat: t.chat, from: TESTER, to: t.remote_user_id, ref: crypto.randomUUID(), text };
	for (let i = 0; i < 4; i++) {
		if (i) await new Promise((r) => setTimeout(r, 1000));
		if ((await send(env, t.peer, '/chat/send', payload)).status === 200) return true;
	}
	return false;
}

/** A message in a test chat. */
export async function testMessage(env, peer, body) {
	const t = await find(env, peer, body?.chat);
	if (!t || t.state === 'offered' || t.remote_user_id !== String(body?.from) || body.to !== (t.kind === 'echo' ? TESTER : CHECKER)) return no(409, 'no_chat');
	if (t.kind === 'check') {
		await env.DB.prepare("UPDATE fed_tests SET state = 'ok' WHERE chat = ?").bind(t.chat).run();
		return ok({ ok: true });
	}
	const slot = await env.DB.prepare('UPDATE fed_tests SET messages = messages + 1 WHERE chat = ? AND messages < ?').bind(t.chat, MAX_MESSAGES).run();
	if (!slot?.meta?.changes) {
		await drop(env, t.chat);
		return no(409, 'no_chat');
	}
	const text = typeof body.text === 'string' && body.text ? body.text.slice(0, 1000) : `a ${String(body.media?.kind || 'message').slice(0, 20)}`;
	later(say(env, t, `You said: ${text}`));
	return ok({ ok: true });
}

export async function endTest(env, peer, body) {
	const t = await find(env, peer, body?.chat);
	if (t) await drop(env, t.chat);
	return ok({ ok: true });
}

export const testTick = (env, now = Date.now()) => env.DB.prepare('DELETE FROM fed_tests WHERE created_at < ?').bind(now - TEST_MS).run();

// --- checking our own connection ----------------------------------------------------

/**
 * Tries everything a match needs, with another server (the first seed unless `url` is given).
 * @returns {{ ok, server, steps: [{ id, ok, message }] }} up to the first step that fails
 */
export async function checkConnection(env, url = null) {
	const { activePeers, introduce, normalizeUrl, ownUrl, seedUrls } = await import('./peers.js');
	const steps = [];
	const step = (id, good, message) => (steps.push({ id, ok: !!good, message }), !!good);
	const mine = ownUrl(env);
	const seeds = seedUrls(env).seeds;
	const target = normalizeUrl(url) || seeds.find((s) => s !== mine) || (await activePeers(env))[0]?.url;
	const result = () => ({ ok: steps.every((s) => s.ok), server: target ? new URL(target).host : null, steps });

	const https = mine?.startsWith('https://') || (mine && target?.startsWith('http://'));
	if (!step('address', https, https ? `This server's address is ${mine}.` : mine ? `${mine} isn't https. Other servers need a secure address.` : "This server has no public address yet (PUBLIC_BASE_URL), so others can't reach it.")) return result();
	if (!target) return step('reach', false, 'There is no other server to test with yet.'), result();

	const info = await fetchServerInfo(env, target).catch((e) => e);
	const problem = info.error ? info.message : incompatibility(info);
	if (!step('reach', !problem, problem || `${info.name} answers.`)) return result();

	const known = await introduce(env, target, seeds.includes(target) ? 'seed' : 'manual').catch((e) => ({ last_error: e.message || 'failed' }));
	const why = known.status === 'blocked' ? `You blocked ${info.name}.` : { pending: `${info.name} hasn't approved this server yet. Its admin has to.`, blocked: `${info.name} blocked this server.` }[known.remote_status] || (known.last_error && `${info.name} couldn't confirm this server: ${known.last_error}. It has to be able to open ${mine} from the internet.`);
	if (!step('accepted', !why, why || `${info.name} reached this server at its address, and accepts it.`)) return result();

	if (!info.capabilities.includes('test')) return step('chat', true, `${info.name} doesn't offer test chats, so the last step was skipped.`), result();
	const chat = crypto.randomUUID();
	const me = program(CHECKER, 'Connection check');
	const call = (path, payload) => signedPost(env, `${target}${V1}${path}`, payload);
	const offer = await call('/match/test', { ticket: chat, user: lean(me) });
	const them = offer.status === 200 && offer.data.candidate;
	if (!them) return step('chat', false, `${info.name} refused the test chat (${offer.data?.error || `HTTP ${offer.status}`}).`), result();
	await env.DB.prepare("INSERT INTO fed_tests (chat, peer, remote_user_id, kind, state, created_at) VALUES (?, ?, ?, 'check', 'active', ?)").bind(chat, info.name, String(them.id), Date.now()).run();
	try {
		await call('/match/confirm', { ticket: chat, accept: true, user: me });
		const sent = await call('/chat/send', { chat, from: CHECKER, to: String(them.id), ref: crypto.randomUUID(), text: 'Hello?' });
		let heard = false;
		for (let i = 0; i < 40 && !heard && sent.status === 200; i++) {
			heard = (await env.DB.prepare('SELECT state FROM fed_tests WHERE chat = ?').bind(chat).first())?.state === 'ok';
			if (!heard) await new Promise((r) => setTimeout(r, 200));
		}
		step('chat', heard, heard ? 'A test chat worked in both directions.' : sent.status === 200 ? `${info.name} got our message, but its answer never arrived here.` : `Our message didn't arrive at ${info.name} (HTTP ${sent.status}).`);
		await call('/chat/end', { chat, from: CHECKER, to: String(them.id) });
	} finally {
		await drop(env, chat);
	}
	return result();
}
