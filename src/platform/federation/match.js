// src/platform/federation/match.js
//
// 1-on-1 matching across servers. Everyone stays on their home server.
//
//   1. Someone searches and nobody here fits. Their server offers them to its
//      peers: POST /match/offer { ticket, user } with what matching needs (age,
//      gender, NSFW, language, filters) and how to show them (name, bio, country).
//   2. A peer with a fitting person waiting reserves them (state 'fed_pending')
//      and answers with their profile.
//   3. The offering server takes its own user out of the queue (only if they're
//      still searching) and confirms (POST /match/confirm); without a confirmation
//      the reservation lapses after 30 s. Nobody gets matched twice.
//   4. Each server now has a stand-in: a local account for the person on the
//      other server, partnered with its own user in an ordinary 1-on-1, so
//      matched cards, /stop, /next, ratings and safety work as usual. Messages to
//      a stand-in are dropped locally (lib/telegram.js); what the local user sends
//      to it goes to the other server (POST /chat/send), which replays it as its
//      own stand-in for the sender. When a stand-in leaves the chat (any way,
//      lib/db/users.js), the other server is told (POST /chat/end).

import { getUser, saveUser } from '../../lib/db.js';
import { freshUser } from '../../core/user.js';
import { signedPost } from './client.js';
import { limited, remoteProfile } from './limits.js';
import { MEDIA_KINDS, mediaOf, mediaUrlAllowed, putMedia } from './media.js';
import { NETWORK_WAIT_MS, countNetwork, matchingRules, networkMatchAllowed } from './network.js';
import { deliver, outboxTick } from './outbox.js';
import { once, undoOnce } from './protocol.js';
import { confirmTest, endTest, isTestId, testMessage } from './testchat.js';

const STANDIN_PREFIX = 'fedfed'; // stand-in ids look like 'fedfed..-....-4...-....-............'
const PENDING_MS = 30_000;
const OFFER_EVERY_MS = 60_000;
const OFFERS_PER_TICK = 10;
const OFFER_FANOUT = 5; // servers asked at the same time
const OFFER_SERVERS = 15; // servers asked when someone starts searching
const HINT_MS = 3 * 60 * 1000; // a server that offered someone this recently probably still has them waiting
const DOWN_MS = 2 * 60 * 1000;
const OFFER_TIMEOUT_MS = 6000;
const OFFERS_PER_MINUTE = 300; // from one server
const MAX_RESERVED = 20; // people here one server may hold at a time

const ctxWait = (p) => (globalThis.ctx?.waitUntil ? globalThis.ctx.waitUntil(p) : p);

// --- stand-ins ------------------------------------------------------------------

export const maybeStandIn = (id) => String(id || '').startsWith(STANDIN_PREFIX);

const cache = new Map(); // id -> { row, at }
const CACHE_MS = 30_000;

/** The fed_partners row if `id` is a stand-in (cheap for everyone else: a prefix check). */
export async function standInOf(env, id) {
	if (!maybeStandIn(id)) return null;
	const hit = cache.get(id);
	if (hit && Date.now() - hit.at < CACHE_MS) return hit.row;
	const row = await env.DB.prepare('SELECT * FROM fed_partners WHERE user_id = ?').bind(String(id)).first().catch(() => null);
	cache.set(id, { row, at: Date.now() });
	return row;
}
const forget = (id) => cache.delete(String(id));

function newStandInId() {
	return STANDIN_PREFIX + crypto.randomUUID().slice(STANDIN_PREFIX.length);
}

/** What another server needs to match and show one of our users. */
export function publicProfile(user) {
	const p = user.profile || {};
	const oneShot = user.wallet?.oneShotFilter === true;
	return {
		id: String(user.id),
		nickname: p.nickname && p.nickname !== 'identity_anon' ? p.nickname : user.tempName || 'Anon',
		age: p.age,
		gender: p.gender,
		nsfwEnabled: !!p.nsfwEnabled,
		botLang: p.botLang,
		bio: p.bio,
		country: p.country,
		verified: (user.account_status || 'registered') === 'registered',
		filters: oneShot ? { genderPref: p.genderPref || [], ageMin: p.ageMin, ageMax: p.ageMax } : null,
	};
}

/** Creates or refreshes the stand-in for `remote` (on server `peer`), partnered with `localPartnerId`. */
async function upsertStandIn(env, peer, remote, localPartnerId, chat) {
	const r = remoteProfile(remote);
	if (!r.id) throw { status: 400, error: 'missing_user_id' };
	const row = await env.DB.prepare('SELECT user_id FROM fed_partners WHERE peer = ? AND remote_user_id = ?').bind(peer, r.id).first();
	const id = row?.user_id || newStandInId();
	let user = row ? await getUser(env, id) : null;
	if (!user) {
		user = freshUser();
		user.id = id;
	}
	Object.assign(user.profile, {
		nickname: `${r.nickname || 'Anon'} 🌐${peer}`.slice(0, 48),
		age: r.age || '18',
		gender: r.gender,
		nsfwEnabled: r.nsfwEnabled,
		ageMin: r.nsfwEnabled ? 18 : 13,
		botLang: r.botLang,
		bio: r.bio,
		country: r.country,
		setupCompleted: true,
	});
	user.tempName = user.profile.nickname;
	user.account_status = r.verified ? 'registered' : 'guest';
	const now = Date.now();
	// The row first (active), so saving the stand-in in a chat isn't mistaken for it leaving one.
	await env.DB.prepare(
		`INSERT INTO fed_partners (user_id, peer, remote_user_id, local_partner_id, chat, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)
		 ON CONFLICT(user_id) DO UPDATE SET local_partner_id = excluded.local_partner_id, chat = excluded.chat, active = 1, updated_at = excluded.updated_at`,
	)
		.bind(id, peer, r.id, String(localPartnerId), chat, now, now)
		.run();
	// Anything still waiting belongs to an earlier chat with them.
	await env.DB.prepare('DELETE FROM fed_outbox WHERE stand_in = ? AND chat IS NOT ?').bind(id, chat).run();
	forget(id);
	user.state = 'in_1v1';
	user.partnerId = String(localPartnerId);
	user.lastMatchTs = now;
	await saveUser(env, id, user);
	await env.DB.prepare('UPDATE users SET account_status = ? WHERE id = ?').bind(user.account_status, id).run();
	return id;
}

/** Puts `user` in a 1-on-1 with someone from another server, outside matching (friends.js). */
export async function startWithStandIn(env, user, peer, remote, chat) {
	const standIn = await upsertStandIn(env, peer, remote, user.id, chat);
	const { performConnection } = await import('../../handlers/callbacks/chat/join.js');
	await performConnection(user.id, await getUser(env, user.id), standIn, await getUser(env, standIn), env, env.BOT_TOKEN, { id: '0' }, { via: 'remote' });
}

// --- talking to peers ---------------------------------------------------------------

async function peerUrl(env, name) {
	const row = await env.DB.prepare("SELECT url FROM fed_peers WHERE name = ? AND status = 'approved'").bind(name).first();
	return row?.url || null;
}

async function claim(env, userId, from, to) {
	const r = await env.DB.prepare('UPDATE users SET state = ? WHERE id = ? AND state = ?').bind(to, String(userId), from).run();
	return (r?.meta?.changes ?? 0) > 0;
}

async function showMatch(env, localId, standInId) {
	const [me, partner] = await Promise.all([getUser(env, localId), getUser(env, standInId)]);
	if (!me || !partner) return;
	const { sendMatchedCard, pickIcebreaker } = await import('../../ui/chat.js');
	await sendMatchedCard(localId, me, partner, env.BOT_TOKEN, pickIcebreaker('1v1')).catch((e) => console.error('[FED-MATCH] card:', e?.message || e));
}

// --- offering our users -------------------------------------------------------------

const lastOffer = new Map(); // userId -> time

/** Who to ask first: servers that just had someone waiting, then ones we heard from lately. */
export function rankPeers(peers, now = Date.now()) {
	const rank = (p) => (p.last_offer_at > now - HINT_MS ? 0 : p.last_seen > now - 2 * 60 * 60 * 1000 ? 1 : 2);
	return peers
		.filter((p) => !(p.down_until > now))
		.map((p) => ({ p, rank: rank(p), dice: Math.random() }))
		.sort((a, b) => a.rank - b.rank || a.dice - b.dice)
		.map((x) => x.p);
}

/** What travels before a match is confirmed: nothing that says who someone is. */
const lean = ({ nickname, bio, country, ...rest }) => rest;

/**
 * Tries to match a searching user here with someone waiting on a peer. Resolves to true
 * as soon as one fits: a slow server doesn't hold up the others.
 */
export async function offerToPeers(env, userId, { servers = OFFER_SERVERS, attempt = 0 } = {}) {
	userId = String(userId);
	const user = await getUser(env, userId);
	if (!user || user.state !== 'searching' || maybeStandIn(userId)) return false;
	const { network } = matchingRules();
	if (network === 'off') return false;
	// This server's own members get the first 20 seconds.
	const left = network === 'wait' ? (user.lookingSince || Date.now()) + NETWORK_WAIT_MS - Date.now() : 0;
	if (left > 0) {
		lastOffer.set(userId, Date.now() + left); // the cron leaves them to us
		await new Promise((r) => setTimeout(r, left + 50));
		return offerToPeers(env, userId, { servers, attempt });
	}
	// A visitor is matched like anyone here, but not with the server they came from.
	const visitor = await env.DB.prepare('SELECT peer FROM fed_accounts WHERE user_id = ?').bind(userId).first();
	lastOffer.set(userId, Date.now());

	const { activePeers } = await import('./peers.js');
	const queue = rankPeers((await activePeers(env)).filter((p) => p.name !== visitor?.peer)).slice(0, servers);
	let over = false; // matched, or no longer searching
	let raced = false;
	let accepting = Promise.resolve();

	const reject = (peer, ticket) => signedPost(env, `${peer.url}/api/federation/v1/match/confirm`, { ticket, accept: false }, { timeout: OFFER_TIMEOUT_MS });
	const match = new Promise((resolve) => {
		const ask = async () => {
			while (!over && queue.length) {
				const peer = queue.shift();
				const ticket = crypto.randomUUID();
				const profile = publicProfile(user);
				const { status, data } = await signedPost(env, `${peer.url}/api/federation/v1/match/offer`, { ticket, user: lean(profile) }, { timeout: OFFER_TIMEOUT_MS });
				if (status === 0) await env.DB.prepare('UPDATE fed_peers SET down_until = ? WHERE name = ?').bind(Date.now() + DOWN_MS, peer.name).run();
				const candidate = status === 200 ? data.candidate : null;
				if (!candidate) continue;
				// One at a time: the first that fits wins, the others are let go.
				const turn = accepting.then(() => (over ? 'late' : accept(env, user, peer, ticket, candidate, profile)));
				accepting = turn.catch(() => {});
				const outcome = await turn;
				if (outcome === 'late' || outcome === 'unwanted' || outcome === 'taken') await reject(peer, ticket);
				if (outcome === 'taken') over = raced = true;
				if (outcome === 'matched') {
					over = true;
					resolve(true);
				}
			}
		};
		const all = Promise.all(Array.from({ length: OFFER_FANOUT }, ask)).then(
			() => resolve(false),
			(e) => {
				console.error('[FED-MATCH] offer:', e?.message || e);
				resolve(false);
			},
		);
		ctxWait(all);
	});
	if (await match) return true;

	// Two servers offering each other the same two people reserve both, and neither gets
	// them: try again shortly, not at the same moment.
	if (raced && attempt < 3) {
		await new Promise((r) => setTimeout(r, 500 + Math.random() * 2500));
		return offerToPeers(env, userId, { servers, attempt: attempt + 1 });
	}
	return false;
}

/** @returns {'matched' | 'unwanted' | 'taken' | 'lapsed'} */
async function accept(env, user, peer, ticket, candidate, profile) {
	const userId = String(user.id);
	const them = remoteProfile(candidate);
	if (!them.id || them.bot || !them.age || !networkMatchAllowed(them)) return 'unwanted';
	// Our own rule, whatever the other server decided: never a minor with anyone who has 18+ on.
	const minor = Number(them.age) < 18 || Number(user.profile?.age) < 18;
	if (minor && (them.nsfwEnabled || user.profile?.nsfwEnabled)) return 'unwanted';

	// Someone this user blocked, or skipped with "next", stays away (their stand-in id is stable).
	const known = await env.DB.prepare('SELECT user_id FROM fed_partners WHERE peer = ? AND remote_user_id = ?').bind(peer.name, them.id).first();
	if (known) {
		const skipped = await env.DB.prepare('SELECT 1 FROM match_skips WHERE (user_id = ? AND skipped_id = ?) OR (user_id = ? AND skipped_id = ?) LIMIT 1')
			.bind(userId, known.user_id, known.user_id, userId)
			.first();
		if (skipped || (user.blocked || []).includes(known.user_id)) return 'unwanted';
	}
	// Still ours to match? (Someone here may have taken them meanwhile.)
	if (!(await claim(env, userId, 'searching', 'fed_pending'))) return 'taken';

	const standIn = await upsertStandIn(env, peer.name, candidate, userId, ticket);
	const confirmed = await signedPost(env, `${peer.url}/api/federation/v1/match/confirm`, { ticket, accept: true, user: profile }, { timeout: OFFER_TIMEOUT_MS });
	if (confirmed.status !== 200 || !confirmed.data.ok) {
		await env.DB.prepare('UPDATE fed_partners SET active = 0 WHERE user_id = ?').bind(standIn).run();
		forget(standIn);
		const s = await getUser(env, standIn);
		if (s) {
			s.state = 'idle';
			s.partnerId = null;
			await saveUser(env, standIn, s);
		}
		await claim(env, userId, 'fed_pending', 'searching');
		// No answer: they may have put their user in a chat with nobody. Tell them it's off.
		if (confirmed.status === 0) {
			ctxWait(deliver(env, { peer: peer.name, stand_in: standIn, chat: ticket, path: '/api/federation/v1/chat/end', payload: { from: userId, to: them.id, chat: ticket } }));
		}
		return 'lapsed';
	}
	// Names only came with the confirmation.
	if (confirmed.data.user) await upsertStandIn(env, peer.name, { ...confirmed.data.user, id: them.id, age: them.age, nsfwEnabled: them.nsfwEnabled }, userId, ticket);
	const me = await getUser(env, userId);
	me.state = 'in_1v1';
	me.partnerId = standIn;
	me.lastMatchTs = Date.now();
	if (me.wallet) me.wallet.oneShotFilter = false;
	await saveUser(env, userId, me);
	await showMatch(env, userId, standIn);
	await countNetwork(env, 'match');
	console.log(`[FED-MATCH] matched with someone on ${peer.name}`);
	return 'matched';
}

// --- answering offers (host side) ---------------------------------------------------

export async function handleOffer(env, peer, body) {
	const remote = remoteProfile(body?.user);
	const ticket = String(body?.ticket || '').slice(0, 64);
	// Matching is for people. A program can talk to the test partner (testchat.js).
	if (remote.bot) return { status: 403, data: { error: 'bots_not_accepted' } };
	if (!remote.id || !remote.age || ticket.length < 16) return { status: 400, data: { error: 'bad_offer' } };
	if (await limited(env, `fedoffer:${peer}`, OFFERS_PER_MINUTE)) return { status: 429, data: { error: 'slow_down' } };
	if (!networkMatchAllowed(remote)) return { status: 200, data: { candidate: null } };
	const nobody = async () => {
		// They have someone waiting: whoever searches here next asks them first.
		await env.DB.prepare('UPDATE fed_peers SET last_offer_at = ? WHERE name = ?').bind(Date.now(), peer).run();
		return { status: 200, data: { candidate: null } };
	};
	const held = await env.DB.prepare('SELECT COUNT(*) n FROM fed_tickets WHERE peer = ? AND created_at > ?').bind(peer, Date.now() - PENDING_MS).first();
	if (held.n >= MAX_RESERVED) return nobody();
	const { nsfwAllowed } = await import('../../config/instance.js');
	const f = remote.filters || {};
	// Someone we've seen before has a stand-in: their id makes blocks and "next" skips count.
	const known = await env.DB.prepare('SELECT user_id FROM fed_partners WHERE peer = ? AND remote_user_id = ?').bind(peer, remote.id).first();
	const pseudo = {
		id: known?.user_id || `fed:${peer}:${remote.id}`,
		profile: {
			age: remote.age,
			gender: remote.gender,
			nsfwEnabled: remote.nsfwEnabled && nsfwAllowed(),
			genderPref: f.genderPref || [],
			ageMin: f.ageMin,
			ageMax: f.ageMax,
		},
		wallet: { oneShotFilter: !!remote.filters },
		blocked: [],
	};
	const { findMatch } = await import('../../core/matching.js');
	const candId = await findMatch(env, pseudo.id, pseudo, { remote: peer });
	if (!candId || maybeStandIn(candId)) return nobody();
	if (!(await claim(env, candId, 'searching', 'fed_pending'))) return nobody();
	const saved = await env.DB.prepare('INSERT OR IGNORE INTO fed_tickets (ticket, peer, local_user_id, remote, created_at) VALUES (?, ?, ?, ?, ?)')
		.bind(ticket, peer, String(candId), JSON.stringify(remote), Date.now())
		.run();
	if (!saved?.meta?.changes) {
		await claim(env, candId, 'fed_pending', 'searching');
		return { status: 400, data: { error: 'ticket_used' } };
	}
	const cand = await getUser(env, candId);
	const profile = publicProfile({ ...cand, id: candId });
	return { status: 200, data: { candidate: lean(profile) } }; // the name comes with the confirmation
}

export async function handleConfirm(env, peer, body) {
	const ticket = String(body?.ticket || '');
	const t = await env.DB.prepare('SELECT * FROM fed_tickets WHERE ticket = ? AND peer = ?').bind(ticket, peer).first();
	if (!t) return (await confirmTest(env, peer, body)) || { status: 404, data: { ok: false, error: 'unknown_ticket' } };
	await env.DB.prepare('DELETE FROM fed_tickets WHERE ticket = ?').bind(ticket).run();
	if (body.accept !== true) {
		await claim(env, t.local_user_id, 'fed_pending', 'searching');
		return { status: 200, data: { ok: true } };
	}
	if (Date.now() - t.created_at > PENDING_MS || !(await claim(env, t.local_user_id, 'fed_pending', 'in_1v1'))) {
		return { status: 409, data: { ok: false, error: 'gone' } };
	}
	const offered = JSON.parse(t.remote);
	// The name comes with the confirmation; what they were matched on stays as offered.
	const named = body.user && typeof body.user === 'object' ? { ...offered, nickname: body.user.nickname, bio: body.user.bio, country: body.user.country } : offered;
	const standIn = await upsertStandIn(env, peer, named, t.local_user_id, ticket);
	const me = await getUser(env, t.local_user_id);
	me.state = 'in_1v1';
	me.partnerId = standIn;
	me.lastMatchTs = Date.now();
	if (me.wallet) me.wallet.oneShotFilter = false;
	await saveUser(env, t.local_user_id, me);
	await showMatch(env, t.local_user_id, standIn);
	await countNetwork(env, 'match');
	return { status: 200, data: { ok: true, user: publicProfile({ ...me, id: t.local_user_id }) } };
}

// --- the chat -----------------------------------------------------------------------

/** A message the other server can't show natively, as plain text (a location's link is kept). */
async function asText(msg) {
	if (msg.text) return msg.text;
	if (msg.dice) return `${msg.dice.emoji} ${msg.dice.value}`;
	const { describeUnsupported } = await import('../../handlers/relay/transport.js');
	const { htmlToPlain } = await import('../web/format.js');
	return htmlToPlain(describeUnsupported(msg).replace(/<a href="([^"]*)">([^<]*)<\/a>/g, '$2: $1'));
}

/** A local user wrote to a stand-in: send it to the stand-in's server (outbox.js). */
export async function forwardToPeer(env, user, standIn, msg) {
	const file = mediaOf(msg);
	const text = file ? msg.caption || '' : await asText(msg);
	if (!text && !file) return true;
	const payload = { from: String(user.id), to: standIn.remote_user_id, chat: standIn.chat || undefined, text, file: file || undefined };

	// The same message id on both servers, so replies thread (the relay's msg_map/msg_link).
	const { saveMsgMap, saveMsgLink } = await import('../../lib/db.js');
	const rId = `1v1_${[String(user.id), standIn.user_id].sort().join('_')}`;
	payload.ref = `gmsg_${Date.now()}_${crypto.randomUUID().slice(0, 12)}`;
	await saveMsgMap(env, rId, String(user.id), msg.message_id, payload.ref);
	await saveMsgLink(env, rId, payload.ref, String(user.id), msg.message_id);
	if (msg.reply_to_message?.message_id) {
		const { mapReply } = await import('../../handlers/relay/transport.js');
		payload.reply_ref = (await mapReply(env, rId, String(user.id), msg.reply_to_message.message_id)) || undefined;
	}
	const result = await deliver(env, { peer: standIn.peer, stand_in: standIn.user_id, chat: standIn.chat, path: '/api/federation/v1/chat/send', payload });
	return result !== 'gone';
}

/** Did this belong to an earlier chat of the same two people? */
const otherChat = (row, body) => body?.chat !== row.chat;

async function activeStandIn(env, peer, remoteUserId, localUserId) {
	const row = await env.DB.prepare('SELECT * FROM fed_partners WHERE peer = ? AND remote_user_id = ? AND active = 1')
		.bind(peer, String(remoteUserId || ''))
		.first();
	if (!row || row.local_partner_id !== String(localUserId || '')) return null;
	const local = await getUser(env, row.local_partner_id);
	if (local?.state === 'fed_pending') return 'not_ready'; // the match is being confirmed this moment
	if (!local || local.state !== 'in_1v1' || local.partnerId !== row.user_id) return null;
	return row;
}

let seq = 0;
export async function handleChatSend(env, peer, body) {
	if (isTestId(body?.to)) return testMessage(env, peer, body);
	const row = await activeStandIn(env, peer, body?.from, body?.to);
	if (row === 'not_ready' || (!row && (await (await import('./friends.js')).chatStarting(env, peer, body?.from, body?.chat)))) return { status: 503, data: { error: 'not_ready' } };
	if (!row || otherChat(row, body)) return { status: 409, data: { error: 'no_chat' } };
	const msg = {
		message_id: Date.now() * 10 + (seq++ % 10),
		date: Math.floor(Date.now() / 1000),
		chat: { id: row.user_id, type: 'private' },
		from: { id: row.user_id, is_bot: false },
		_transport: 'federation',
	};
	const ref = (v) => (typeof v === 'string' && /^[\w.:-]{1,80}$/.test(v) ? v : null);
	if (ref(body.ref)) msg._gMsgId = ref(body.ref);
	if (ref(body.reply_ref)) {
		msg._replyRef = ref(body.reply_ref);
		msg.reply_to_message = { message_id: 0, text: '' };
	}
	// Never run commands for someone else's server.
	let text = (typeof body.text === 'string' ? body.text : '')
		.slice(0, 4096)
		.replace(/^\//, '∕');
	let media = body.media;
	if (media && !(MEDIA_KINDS.includes(media.kind) && mediaUrlAllowed(env, peer, media.url))) {
		media = null;
		text ||= '📎';
	}
	if (media) {
		putMedia(msg, media);
		if (text) msg.caption = text;
	} else if (text) {
		msg.text = text;
	} else {
		return { status: 400, data: { error: 'empty' } };
	}
	const { handleMessage } = await import('../../handlers/message.js');
	// Sent again because our answer got lost: it's here already.
	const seen = ref(body.ref) && `msg:${peer}:${row.user_id}:${body.ref}`;
	if (seen && !(await once(env, seen, 60 * 60 * 1000))) return { status: 200, data: { ok: true } };
	try {
		await handleMessage(msg, env, globalThis.ctx || { waitUntil: (p) => p });
	} catch (e) {
		if (seen) await undoOnce(env, seen);
		throw e;
	}
	return { status: 200, data: { ok: true } };
}

/** The other server ended the chat (or no longer has it): end it here as that person leaving. */
export async function endedByRemote(env, standInId, chat) {
	if (chat) {
		const row = await env.DB.prepare('SELECT chat FROM fed_partners WHERE user_id = ?').bind(standInId).first();
		if (row?.chat && row.chat !== chat) return; // that was an earlier chat
	}
	await env.DB.prepare('UPDATE fed_partners SET active = 0, updated_at = ? WHERE user_id = ?').bind(Date.now(), standInId).run();
	forget(standInId);
	const s = await getUser(env, standInId);
	if (s?.state !== 'in_1v1') return;
	const { dispatchCallback } = await import('../../handlers/api/dispatch.js');
	// internal: not a tap, so the double-tap guard can't swallow it.
	await dispatchCallback(env, standInId, 'confirm_stop_yes', null, { transport: 'internal' }).catch((e) => console.error('[FED-MATCH] end:', e?.message || e));
}

export async function handleChatEnd(env, peer, body) {
	if (isTestId(body?.to)) return endTest(env, peer, body);
	const row = await env.DB.prepare('SELECT user_id, chat FROM fed_partners WHERE peer = ? AND remote_user_id = ? AND active = 1')
		.bind(peer, String(body?.from || ''))
		.first();
	if (row && !otherChat(row, body)) await endedByRemote(env, row.user_id);
	return { status: 200, data: { ok: true } };
}

/** Called whenever a stand-in is saved outside a 1-on-1: tell its server the chat is over. */
export function standInSaved(env, id, user) {
	if (!maybeStandIn(id) || user?.state === 'in_1v1') return;
	const p = (async () => {
		const row = await env.DB.prepare('SELECT * FROM fed_partners WHERE user_id = ? AND active = 1').bind(String(id)).first();
		if (!row) return;
		await env.DB.prepare('UPDATE fed_partners SET active = 0, updated_at = ? WHERE user_id = ?').bind(Date.now(), row.user_id).run();
		forget(row.user_id);
		await deliver(env, {
			peer: row.peer,
			stand_in: row.user_id,
			chat: row.chat,
			path: '/api/federation/v1/chat/end',
			payload: { from: row.local_partner_id, to: row.remote_user_id, chat: row.chat || undefined },
		});
	})().catch((e) => console.error('[FED-MATCH] stand-in left:', e?.message || e));
	ctxWait(p);
	return p;
}

// --- cron ---------------------------------------------------------------------------

/** Lapsed reservations go back to the queue; people still waiting are offered to peers. */
export async function federatedMatchTick(env) {
	await outboxTick(env);
	const now = Date.now();
	const { results: stale } = await env.DB.prepare('SELECT ticket, local_user_id FROM fed_tickets WHERE created_at < ?').bind(now - PENDING_MS).all();
	for (const t of stale || []) {
		await env.DB.prepare('DELETE FROM fed_tickets WHERE ticket = ?').bind(t.ticket).run();
		await claim(env, t.local_user_id, 'fed_pending', 'searching');
	}
	// Anyone left 'fed_pending' without a ticket (a crash between steps).
	await env.DB.prepare(
		"UPDATE users SET state = 'searching' WHERE state = 'fed_pending' AND id NOT IN (SELECT local_user_id FROM fed_tickets) AND (partner_id IS NULL OR partner_id = '')",
	)
		.run()
		.catch(() => {});

	const { results } = await env.DB.prepare(
		`SELECT id FROM users WHERE state = 'searching' AND id NOT LIKE '${STANDIN_PREFIX}%' LIMIT 50`,
	).all();
	for (const [id, at] of lastOffer) if (now - at > 10 * OFFER_EVERY_MS) lastOffer.delete(id);
	const due = (results || []).filter((r) => now - (lastOffer.get(r.id) || 0) >= OFFER_EVERY_MS).slice(0, OFFERS_PER_TICK);
	await Promise.all(due.map((r) => offerToPeers(env, r.id, { servers: OFFER_FANOUT }).catch((e) => console.error('[FED-MATCH] offer:', e?.message || e))));
}

// --- reports ----------------------------------------------------------------------

/** A local user reported a stand-in: the person's own server decides what happens to them. */
export async function forwardReport(env, reporterId, standIn, reason) {
	const url = await peerUrl(env, standIn.peer);
	if (!url) return false;
	const { status } = await signedPost(env, `${url}/api/federation/v1/report`, { from: String(reporterId), target: standIn.remote_user_id, reason: String(reason).slice(0, 40) });
	return status === 200;
}

/**
 * Another server forwards a report from one of its users about one of ours. It
 * goes through our usual report flow (counting, auto-ban, staff alerts) as a
 * report by that person's stand-in, and only about someone they chatted with.
 */
export async function handleReport(env, peer, body) {
	const row = await env.DB.prepare('SELECT user_id, local_partner_id FROM fed_partners WHERE peer = ? AND remote_user_id = ?')
		.bind(peer, String(body?.from || ''))
		.first();
	if (!row || row.local_partner_id !== String(body?.target || '')) return { status: 403, data: { error: 'not_your_partner' } };
	const { REPORT_REASONS } = await import('../../config/constants.js');
	const idx = Math.max(0, REPORT_REASONS.indexOf(String(body.reason || 'other')));
	const { dispatchCallback } = await import('../../handlers/api/dispatch.js');
	await dispatchCallback(env, row.user_id, `report_reason_${row.local_partner_id}_${idx}`, null, { transport: 'internal' });
	return { status: 200, data: { ok: true } };
}
