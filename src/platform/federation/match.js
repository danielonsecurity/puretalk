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
import { signRequest } from './keys.js';
import { MEDIA_KINDS, handOver, mediaOf, putMedia } from './media.js';

const STANDIN_PREFIX = 'fedfed'; // stand-in ids look like 'fedfed..-....-4...-....-............'
const PENDING_MS = 30_000;
const OFFER_EVERY_MS = 60_000;
const OFFERS_PER_TICK = 10;
const OFFER_FANOUT = 5;
const TIMEOUT_MS = 6000;

const json = async (res) => res.json().catch(() => ({}));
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

const clampAge = (a) => {
	const n = Number(a);
	return Number.isFinite(n) && n >= 13 && n <= 99 ? String(Math.floor(n)) : null;
};
const clean = (s, n) => String(s || '').replace(/[<>]/g, '').slice(0, n);

function remoteProfile(remote) {
	const age = clampAge(remote?.age);
	return {
		id: clean(remote?.id, 100),
		nickname: clean(remote?.nickname, 24) || 'Anon',
		age: age || '18',
		gender: ['m', 'w', 'd', 'a'].includes(remote?.gender) ? remote.gender : 'a',
		nsfwEnabled: !!remote?.nsfwEnabled && Number(age) >= 18,
		botLang: typeof remote?.botLang === 'string' ? remote.botLang.slice(0, 8) : 'en',
		bio: typeof remote?.bio === 'string' ? remote.bio.slice(0, 300) : '',
		country: typeof remote?.country === 'string' ? remote.country.slice(0, 40) : '',
		verified: !!remote?.verified,
		filters: remote?.filters && typeof remote.filters === 'object' ? remote.filters : null,
	};
}

/** Creates or refreshes the stand-in for `remote` (on server `peer`), partnered with `localPartnerId`. */
async function upsertStandIn(env, peer, remote, localPartnerId) {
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
		nickname: `${r.nickname} 🌐${peer}`.slice(0, 48),
		age: r.age,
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
		`INSERT INTO fed_partners (user_id, peer, remote_user_id, local_partner_id, active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)
		 ON CONFLICT(user_id) DO UPDATE SET local_partner_id = excluded.local_partner_id, active = 1, updated_at = excluded.updated_at`,
	)
		.bind(id, peer, r.id, String(localPartnerId), now, now)
		.run();
	forget(id);
	user.state = 'in_1v1';
	user.partnerId = String(localPartnerId);
	user.lastMatchTs = now;
	await saveUser(env, id, user);
	await env.DB.prepare('UPDATE users SET account_status = ? WHERE id = ?').bind(user.account_status, id).run();
	return id;
}

// --- talking to peers ---------------------------------------------------------------

async function peerUrl(env, name) {
	const row = await env.DB.prepare("SELECT url FROM fed_peers WHERE name = ? AND status = 'approved'").bind(name).first();
	return row?.url || null;
}

async function signedPost(env, url, payload) {
	const body = JSON.stringify(payload);
	try {
		const res = await fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...(await signRequest(env, 'POST', url, body)) },
			body,
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		return { status: res.status, data: await json(res) };
	} catch (e) {
		return { status: 0, data: { error: e?.name || 'network_error' } };
	}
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

/** Tries to match a searching user here with someone waiting on a peer. True when matched. */
export async function offerToPeers(env, userId) {
	userId = String(userId);
	const user = await getUser(env, userId);
	if (!user || user.state !== 'searching' || maybeStandIn(userId)) return false;
	if (await env.DB.prepare('SELECT 1 FROM fed_accounts WHERE user_id = ?').bind(userId).first()) return false; // a visitor from elsewhere
	lastOffer.set(userId, Date.now());

	const { activePeers } = await import('./peers.js');
	// A few random peers at a time, in parallel: the network can be large.
	const peers = (await activePeers(env)).sort(() => Math.random() - 0.5).slice(0, OFFER_FANOUT);
	const answers = await Promise.all(
		peers.map(async (peer) => {
			const ticket = crypto.randomUUID();
			const offer = await signedPost(env, `${peer.url}/api/federation/v1/match/offer`, { ticket, user: publicProfile(user) });
			return { peer, ticket, candidate: offer.status === 200 ? offer.data?.candidate : null };
		}),
	);
	const reject = (a) => signedPost(env, `${a.peer.url}/api/federation/v1/match/confirm`, { ticket: a.ticket, accept: false });
	const offers = answers.filter((a) => a.candidate?.id);
	for (let i = 0; i < offers.length; i++) {
		const { peer, ticket, candidate } = offers[i];
		const rest = () => Promise.all(offers.slice(i + 1).map(reject));
		const confirmUrl = `${peer.url}/api/federation/v1/match/confirm`;

		// Someone this user blocked, or skipped with "next", stays away (their stand-in id is stable).
		const known = await env.DB.prepare('SELECT user_id FROM fed_partners WHERE peer = ? AND remote_user_id = ?').bind(peer.name, String(candidate.id)).first();
		if (known) {
			const skipped = await env.DB.prepare('SELECT 1 FROM match_skips WHERE (user_id = ? AND skipped_id = ?) OR (user_id = ? AND skipped_id = ?) LIMIT 1')
				.bind(userId, known.user_id, known.user_id, userId)
				.first();
			if (skipped || (user.blocked || []).includes(known.user_id)) {
				await reject(offers[i]);
				continue;
			}
		}
		// Still ours to match? (Someone here may have taken them meanwhile.)
		if (!(await claim(env, userId, 'searching', 'fed_pending'))) {
			await Promise.all(offers.slice(i).map(reject));
			return false;
		}
		const standIn = await upsertStandIn(env, peer.name, candidate, userId);
		const confirmed = await signedPost(env, confirmUrl, { ticket, accept: true });
		if (confirmed.status !== 200 || !confirmed.data?.ok) {
			await env.DB.prepare('UPDATE fed_partners SET active = 0 WHERE user_id = ?').bind(standIn).run();
			forget(standIn);
			const s = await getUser(env, standIn);
			if (s) {
				s.state = 'idle';
				s.partnerId = null;
				await saveUser(env, standIn, s);
			}
			await claim(env, userId, 'fed_pending', 'searching');
			continue;
		}
		await rest();
		const offer = { data: { candidate } };
		const me = await getUser(env, userId);
		me.state = 'in_1v1';
		me.partnerId = standIn;
		me.lastMatchTs = Date.now();
		if (me.wallet) me.wallet.oneShotFilter = false;
		await saveUser(env, userId, me);
		await showMatch(env, userId, standIn);
		console.log(`[FED-MATCH] ${userId} matched with ${offer.data.candidate.id}@${peer.name}`);
		return true;
	}
	return false;
}

// --- answering offers (host side) ---------------------------------------------------

export async function handleOffer(env, peer, body) {
	const remote = remoteProfile(body?.user);
	const ticket = String(body?.ticket || '').slice(0, 64);
	if (!remote.id || !ticket) return { status: 400, data: { error: 'bad_offer' } };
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
			genderPref: Array.isArray(f.genderPref) ? f.genderPref : [],
			ageMin: Number(f.ageMin) || undefined,
			ageMax: Number(f.ageMax) || undefined,
		},
		wallet: { oneShotFilter: !!remote.filters },
		blocked: [],
	};
	const { findMatch } = await import('../../core/matching.js');
	const candId = await findMatch(env, pseudo.id, pseudo);
	if (!candId || maybeStandIn(candId)) return { status: 200, data: { candidate: null } };
	if (await env.DB.prepare('SELECT 1 FROM fed_accounts WHERE user_id = ?').bind(String(candId)).first()) return { status: 200, data: { candidate: null } };
	if (!(await claim(env, candId, 'searching', 'fed_pending'))) return { status: 200, data: { candidate: null } };
	await env.DB.prepare('INSERT OR REPLACE INTO fed_tickets (ticket, peer, local_user_id, remote, created_at) VALUES (?, ?, ?, ?, ?)')
		.bind(ticket, peer, String(candId), JSON.stringify(remote), Date.now())
		.run();
	const cand = await getUser(env, candId);
	return { status: 200, data: { candidate: publicProfile({ ...cand, id: candId }) } };
}

export async function handleConfirm(env, peer, body) {
	const ticket = String(body?.ticket || '');
	const t = await env.DB.prepare('SELECT * FROM fed_tickets WHERE ticket = ? AND peer = ?').bind(ticket, peer).first();
	if (!t) return { status: 404, data: { ok: false, error: 'unknown_ticket' } };
	await env.DB.prepare('DELETE FROM fed_tickets WHERE ticket = ?').bind(ticket).run();
	if (!body.accept) {
		await claim(env, t.local_user_id, 'fed_pending', 'searching');
		return { status: 200, data: { ok: true } };
	}
	if (Date.now() - t.created_at > PENDING_MS || !(await claim(env, t.local_user_id, 'fed_pending', 'in_1v1'))) {
		return { status: 409, data: { ok: false, error: 'gone' } };
	}
	const standIn = await upsertStandIn(env, peer, JSON.parse(t.remote), t.local_user_id);
	const me = await getUser(env, t.local_user_id);
	me.state = 'in_1v1';
	me.partnerId = standIn;
	me.lastMatchTs = Date.now();
	if (me.wallet) me.wallet.oneShotFilter = false;
	await saveUser(env, t.local_user_id, me);
	await showMatch(env, t.local_user_id, standIn);
	return { status: 200, data: { ok: true } };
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

/** What to send for a message: text, or media handed over to the other server (media.js). */
async function outgoing(env, msg, url) {
	const media = mediaOf(msg);
	if (!media) return { text: await asText(msg) };
	const { kind, ref, emoji, name } = media;
	const text = msg.caption || '';
	const given = await handOver(env, url, media);
	if (given.url) return { media: { kind, url: given.url, emoji, name }, text };
	if (given.error === 'too_big' || given.error === 'gone') return { undeliverable: given.error, text };
	// An older server, or the hand-over failed: a link it can fetch (Telegram files: our signed proxy).
	const base = String(env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
	const { proxyUrlFor } = await import('../web/media.js');
	const link = /^https?:\/\//.test(ref) ? ref : `${base}${ref.startsWith('/') ? ref : await proxyUrlFor(env, ref)}`;
	return { media: { kind, url: link, emoji, name }, text };
}

/**
 * A local user wrote to a stand-in: send it to the stand-in's server.
 * Returns false when the other side no longer has that chat (it is ended here).
 */
export async function forwardToPeer(env, user, standIn, msg) {
	const url = await peerUrl(env, standIn.peer);
	const { undeliverable, ...content } = url ? await outgoing(env, msg, url) : { text: msg.text || '' };
	if (undeliverable) {
		const { sendMessageHTML } = await import('../../lib/telegram.js');
		const { t } = await import('../../config/locales.js');
		await sendMessageHTML(user.id, t(user.profile?.botLang || 'en', undeliverable === 'too_big' ? 'fed_media_too_big' : 'fed_media_failed'), env.BOT_TOKEN).catch(() => {});
	}
	const payload = { from: String(user.id), to: standIn.remote_user_id, ...content };
	if (url && !payload.text && !payload.media) return true;

	// The same message id on both servers, so replies thread (the relay's msg_map/msg_link).
	const { saveMsgMap, saveMsgLink } = await import('../../lib/db.js');
	const rId = `1v1_${[String(user.id), standIn.user_id].sort().join('_')}`;
	payload.ref = `gmsg_${Date.now()}_${String(user.id).slice(-4)}${Math.random().toString(36).slice(2, 6)}`;
	await saveMsgMap(env, rId, String(user.id), msg.message_id, payload.ref);
	await saveMsgLink(env, rId, payload.ref, String(user.id), msg.message_id);
	if (msg.reply_to_message?.message_id) {
		const { mapReply } = await import('../../handlers/relay/transport.js');
		payload.reply_ref = (await mapReply(env, rId, String(user.id), msg.reply_to_message.message_id)) || undefined;
	}
	const { status, data } = url ? await signedPost(env, `${url}/api/federation/v1/chat/send`, payload) : { status: 0, data: {} };
	if (status === 200) return true;
	if (status === 409 || status === 404 || !url) {
		await endedByRemote(env, standIn.user_id); // they're gone: close it here too
		return false;
	}
	const { sendMessageHTML } = await import('../../lib/telegram.js');
	await sendMessageHTML(user.id, `⚠️ Couldn't reach ${standIn.peer} (${data.error || `HTTP ${status}`}). Your message may not have arrived.`, env.BOT_TOKEN).catch(() => {});
	return true;
}

async function activeStandIn(env, peer, remoteUserId, localUserId) {
	const row = await env.DB.prepare('SELECT * FROM fed_partners WHERE peer = ? AND remote_user_id = ? AND active = 1')
		.bind(peer, String(remoteUserId || ''))
		.first();
	if (!row || (localUserId && row.local_partner_id !== String(localUserId))) return null;
	const local = await getUser(env, row.local_partner_id);
	if (!local || local.state !== 'in_1v1' || local.partnerId !== row.user_id) return null;
	return row;
}

let seq = 0;
export async function handleChatSend(env, peer, body) {
	const row = await activeStandIn(env, peer, body?.from, body?.to);
	if (!row) return { status: 409, data: { error: 'no_chat' } };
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
	const text = String(body.text || '')
		.slice(0, 4096)
		.replace(/^\//, '∕');
	const media = body.media;
	if (media && MEDIA_KINDS.includes(media.kind) && typeof media.url === 'string' && /^https?:\/\//.test(media.url) && media.url.length <= 2048) {
		putMedia(msg, media);
		if (text) msg.caption = text;
	} else if (text) {
		msg.text = text;
	} else {
		return { status: 400, data: { error: 'empty' } };
	}
	const { handleMessage } = await import('../../handlers/message.js');
	await handleMessage(msg, env, globalThis.ctx || { waitUntil: (p) => p });
	return { status: 200, data: { ok: true } };
}

/** The other server ended the chat (or no longer has it): end it here as that person leaving. */
async function endedByRemote(env, standInId) {
	await env.DB.prepare('UPDATE fed_partners SET active = 0, updated_at = ? WHERE user_id = ?').bind(Date.now(), standInId).run();
	forget(standInId);
	const s = await getUser(env, standInId);
	if (s?.state !== 'in_1v1') return;
	const { dispatchCallback } = await import('../../handlers/api/dispatch.js');
	await dispatchCallback(env, standInId, 'confirm_stop_yes').catch((e) => console.error('[FED-MATCH] end:', e?.message || e));
}

export async function handleChatEnd(env, peer, body) {
	const row = await env.DB.prepare('SELECT user_id FROM fed_partners WHERE peer = ? AND remote_user_id = ? AND active = 1')
		.bind(peer, String(body?.from || ''))
		.first();
	if (row) await endedByRemote(env, row.user_id);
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
		const url = await peerUrl(env, row.peer);
		if (url) await signedPost(env, `${url}/api/federation/v1/chat/end`, { from: row.local_partner_id, to: row.remote_user_id });
	})().catch((e) => console.error('[FED-MATCH] stand-in left:', e?.message || e));
	ctxWait(p);
	return p;
}

// --- cron ---------------------------------------------------------------------------

/** Lapsed reservations go back to the queue; people still waiting are offered to peers. */
export async function federatedMatchTick(env) {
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
		`SELECT id FROM users WHERE state = 'searching' AND id NOT LIKE '${STANDIN_PREFIX}%' AND id NOT IN (SELECT user_id FROM fed_accounts) LIMIT 50`,
	).all();
	let offered = 0;
	for (const r of results || []) {
		if (offered >= OFFERS_PER_TICK) break;
		if (now - (lastOffer.get(r.id) || 0) < OFFER_EVERY_MS) continue;
		offered++;
		await offerToPeers(env, r.id).catch((e) => console.error('[FED-MATCH] offer:', e?.message || e));
	}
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
	await dispatchCallback(env, row.user_id, `report_reason_${row.local_partner_id}_${idx}`);
	return { status: 200, data: { ok: true } };
}
