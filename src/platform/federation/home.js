// src/platform/federation/home.js
//
// The home side of a visit. A local user picks another instance; we get a
// guest account there (signed request, see host.js), open a WebSocket to the
// host as that guest, and relay both ways:
//
//   host events (message/delete/state/...)  ->  this user's chat here (web or Telegram)
//   this user's messages / button presses   ->  frames on the host socket
//
// The host never needs to reach this server, so a home instance can sit
// behind NAT (a Docker container on a laptop). The link is an outbound socket
// opened by a driver registered with setFederationLinkDriver (Node server).

import { serverName } from './keys.js';
import { signedPost } from './client.js';
import { handOver, mediaOf } from './media.js';
import { getUser } from '../../lib/db.js';
import { esc } from '../../lib/utils.js';

const HEARTBEAT_MS = 25000;
const VISIT_CACHE_MS = 3000;

let linkDriver = null;
/** @param {(url: string) => WebSocket} fn */
export function setFederationLinkDriver(fn) {
	linkDriver = fn;
}
// Cloudflare: a request can't keep a socket open, so each visit's link lives in
// the visitor's own UserHub Durable Object (objects/UserHub.js); this proxy
// tells it to open, send and close.
let linkProxy = null;
/** @param {{ open(env, visit, opts), send(env, visit, frame), close(userId) }} p */
export function setFederationLinkProxy(p) {
	linkProxy = p;
}
export const canVisit = () => !!linkDriver || !!linkProxy;

/** Configured hosts (FEDERATION_HOSTS); they become peers in peers.js, which is what the menus use. */
export function federationHosts(env) {
	return String(env?.FEDERATION_HOSTS || '')
		.split(',')
		.map((s) => s.trim().replace(/\/$/, ''))
		.filter((s) => /^https?:\/\//.test(s));
}

const hostLabel = (url) => {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
};

// ---------------------------------------------------------------------------
// Visits
// ---------------------------------------------------------------------------

const visitCache = new Map();

export async function getVisit(env, userId) {
	if (!userId) return null;
	const k = String(userId);
	const hit = visitCache.get(k);
	if (hit && hit.expires > Date.now()) return hit.value;
	const value = await env.DB.prepare('SELECT * FROM fed_visits WHERE user_id = ?').bind(k).first().catch(() => null);
	visitCache.set(k, { value, expires: Date.now() + VISIT_CACHE_MS });
	return value;
}

const forgetVisit = (userId) => visitCache.delete(String(userId));

async function say(env, userId, html, buttons) {
	const { sendMessageHTML } = await import('../../lib/telegram.js');
	return sendMessageHTML(userId, html, env.BOT_TOKEN, buttons ? { reply_markup: { inline_keyboard: buttons } } : {}).catch(() => null);
}

export async function showInstances(env, userId) {
	if (!canVisit()) return say(env, userId, '🌐 Visiting other servers isn’t available on this server.');
	const { serverDirectory } = await import('./peers.js');
	const servers = (await serverDirectory(env)).filter((p) => p.reachable);
	if (!servers.length)
		return say(env, userId, '🌐 <b>Other PureTalk servers</b>\n\nThis server isn’t connected to any other server yet. Its admin can join the PureTalk network under Setup → Network.');
	const visit = await getVisit(env, userId);
	const home = serverName(env);
	const homeLine = visit ? `🏠 You're visiting <b>${esc(visit.host_name)}</b>. Your home server is <b>${esc(home)}</b>.\n\n` : '';
	const homeButton = visit ? [[{ text: `🏠 Back to ${home}`, callback_data: 'fed_leave' }]] : [];
	const lines = servers
		.slice(0, 15)
		.map((p) => `🌐 <b>${esc(p.title)}</b>${p.title === p.name ? '' : ` (${esc(p.name)})`}${p.main ? ' · main server' : ''} · ${p.online ?? '?'} online${p.rooms ? ` · ${p.rooms} rooms` : ''}${p.nsfw ? ' · 🔞 allowed' : ''}${p.description ? `\n<i>${esc(p.description)}</i>` : ''}`);
	return say(
		env,
		userId,
		`🌐 <b>Other PureTalk servers</b>\n\n${homeLine}PureTalk is a network of servers run by different people. Visit one to meet its people, join its rooms and play its games, as yourself: your profile comes with you, and 🏠 brings you back.\n\n${lines.join('\n\n')}`,
		[...homeButton, ...servers.slice(0, 15).filter((p) => p.name !== visit?.host_name).map((p) => [{ text: `🌐 Visit ${p.name}${p.online ? ` · ${p.online} online` : ''}`, callback_data: `fed_visit_${p.name}`.slice(0, 64) }])],
	);
}

export async function startVisit(env, userId, hostUrl) {
	userId = String(userId);
	if (!canVisit()) return { ok: false, error: 'not_supported' };
	const user = await getUser(env, userId);
	if (!user) return { ok: false, error: 'no_user' };
	const { getJailSentence, isUserBanned } = await import('../../lib/db.js');
	if ((await getJailSentence(env, userId)) || (await isUserBanned(env, userId))) {
		await say(env, userId, '🔒 You can’t visit other instances while jailed or banned.');
		return { ok: false, error: 'restricted' };
	}
	if (user.state === 'in_1v1' || user.state === 'in_group' || user.state === 'searching') {
		await say(env, userId, '🌐 Leave your current chat first, then visit another instance.');
		return { ok: false, error: 'busy' };
	}

	const { status, data } = await signedPost(env, `${hostUrl}/api/federation/v1/visit`, {
		user: {
			id: userId,
			nickname: user.profile?.nickname && user.profile.nickname !== 'identity_anon' ? user.profile.nickname : user.tempName,
			age: user.profile?.age,
			gender: user.profile?.gender,
			nsfwEnabled: !!user.profile?.nsfwEnabled,
			botLang: user.profile?.botLang,
			bio: user.profile?.bio,
			country: user.profile?.country,
			verified: (user.account_status || 'registered') === 'registered',
		},
	});

	if (status !== 200 || !data.token) {
		const why =
			data.error === 'pending_approval'
				? `The admin of ${esc(hostLabel(hostUrl))} has to approve this server (<code>${esc(serverName(env))}</code>) first. Try again once they have.`
				: `Could not reach ${esc(hostLabel(hostUrl))} (${esc(data.error || `HTTP ${status}`)}).`;
		await say(env, userId, `🌐 ${why}`);
		return { ok: false, error: data.error || `http_${status}` };
	}

	await env.DB.prepare(
		`INSERT INTO fed_visits (user_id, host_url, host_name, remote_user_id, token, last_rev, started_at) VALUES (?, ?, ?, ?, ?, 0, ?)
		 ON CONFLICT(user_id) DO UPDATE SET host_url = excluded.host_url, host_name = excluded.host_name, remote_user_id = excluded.remote_user_id,
			token = excluded.token, last_rev = 0, started_at = excluded.started_at`,
	)
		.bind(userId, hostUrl, data.host || hostLabel(hostUrl), data.user_id, data.token, Date.now())
		.run();
	await env.DB.prepare('DELETE FROM fed_msg_map WHERE user_id = ?').bind(userId).run();
	forgetVisit(userId);
	await (await import('./network.js')).countNetwork(env, 'visit_out');

	await say(env, userId, `🌐 <b>You are now on ${esc(data.host || hostLabel(hostUrl))}</b>\nMatching, rooms and games here happen on that instance. Send /home or tap below to come back.`, [
		[{ text: '🏠 Back to my instance', callback_data: 'fed_leave' }],
	]);
	const visit = await getVisit(env, userId);
	await openLink(env, visit, { initial: true });
	return { ok: true, visit };
}

export async function endVisit(env, userId, { notifyHost = true, reason = null } = {}) {
	userId = String(userId);
	const visit = await getVisit(env, userId);
	if (!visit) return false;
	closeLink(userId);
	if (notifyHost) await signedPost(env, `${visit.host_url}/api/federation/v1/leave`, { remote_user_id: userId });
	await env.DB.prepare('DELETE FROM fed_visits WHERE user_id = ?').bind(userId).run();
	await env.DB.prepare('DELETE FROM fed_msg_map WHERE user_id = ?').bind(userId).run();
	forgetVisit(userId);

	await say(env, userId, `🏠 <b>Back on ${esc(serverName(env))}</b>${reason ? `\n<i>${esc(reason)}</i>` : ''}`);
	const { showMainMenu } = await import('../../ui/chat.js');
	const user = await getUser(env, userId);
	if (user) await showMainMenu(userId, env.BOT_TOKEN, user).catch(() => {});
	const { pushWebState } = await import('../web/inbound.js');
	await pushWebState(env, userId).catch(() => {});
	return true;
}

// ---------------------------------------------------------------------------
// The link (one outbound socket per visiting user)
// ---------------------------------------------------------------------------

const links = new Map(); // userId -> { ws, open, queue, timer, closing }
const unsent = new Map(); // userId -> frames that were waiting when the link dropped

function wsUrl(visit) {
	return `${visit.host_url.replace(/^http/, 'ws')}/api/ws?token=${encodeURIComponent(visit.token)}`;
}

export async function openLink(env, visit, opts = {}) {
	if (!visit) return;
	if (linkDriver) return openLinkWith(linkDriver, env, visit, opts);
	if (linkProxy) return linkProxy.open(env, visit, opts);
}

/** Opens the link here, with this driver (Node server, or inside a UserHub). */
export async function openLinkWith(driver, env, visit, { initial = false } = {}) {
	const userId = String(visit.user_id);
	const existing = links.get(userId);
	if (existing && !existing.closing) return existing;

	const link = { ws: null, open: false, queue: unsent.get(userId) || [], timer: null, closing: false, retry: existing?.retry || 0 };
	unsent.delete(userId);
	links.set(userId, link);
	const ws = driver(wsUrl(visit));
	link.ws = ws;

	ws.onopen = () => {
		link.open = true;
		link.retry = 0;
		if (initial) link.queue.unshift({ type: 'send', client_id: 'fed:start', text: '/start' });
		else link.queue.unshift({ type: 'sync', after_rev: visit.last_rev || 0 });
		for (const f of link.queue.splice(0)) ws.send(JSON.stringify(f));
		link.timer = setInterval(() => ws.readyState === 1 && ws.send('{"type":"ping"}'), HEARTBEAT_MS);
	};
	ws.onmessage = (e) => {
		let ev;
		try {
			ev = JSON.parse(typeof e.data === 'string' ? e.data : new TextDecoder().decode(e.data));
		} catch {
			return;
		}
		enqueueApply(env, userId, ev);
	};
	const onGone = () => {
		clearInterval(link.timer);
		link.open = false;
		if (links.get(userId) !== link) return;
		links.delete(userId);
		if (link.closing) return;
		if (link.queue.length) unsent.set(userId, link.queue.slice(-50));
		// Unexpected drop: reconnect while the visit lasts.
		link.retry = Math.min((link.retry || 0) + 1, 6);
		setTimeout(async () => {
			forgetVisit(userId);
			const v = await getVisit(env, userId);
			if (v && !links.has(userId)) openLinkWith(driver, env, v).then((l) => l && (l.retry = link.retry));
		}, 1000 * 2 ** link.retry);
	};
	ws.onclose = onGone;
	ws.onerror = () => {};
	return link;
}

export function closeLink(userId) {
	if (!linkDriver && linkProxy) return linkProxy.close(String(userId));
	return closeLinkHere(userId);
}

export function closeLinkHere(userId) {
	unsent.delete(String(userId));
	const link = links.get(String(userId));
	if (!link) return;
	link.closing = true;
	clearInterval(link.timer);
	links.delete(String(userId));
	try {
		link.ws?.close(1000, 'visit ended');
	} catch {}
}

/** The user's last web tab closed: drop the link so the host sees them leave too. */
export const suspendLink = closeLink;

/** Sends a frame to the host for this user. */
export async function forward(env, visit, frame) {
	if (!linkDriver && linkProxy) return linkProxy.send(env, visit, frame);
	return forwardWith(linkDriver, env, visit, frame);
}

/** Is this user's link open in this process? (UserHub keeps it alive.) */
export const linkIsOpen = (userId) => !!links.get(String(userId));

export async function forwardWith(driver, env, visit, frame) {
	if (!driver) return false;
	let link = links.get(String(visit.user_id));
	if (!link) link = await openLinkWith(driver, env, visit);
	if (!link) return false;
	if (link.open && link.ws.readyState === 1) link.ws.send(JSON.stringify(frame));
	else link.queue.push(frame);
	return true;
}

/** Reconnects every visit after a restart. */
export async function resumeAllVisits(env) {
	if (!linkDriver) return;
	const { results } = await env.DB.prepare('SELECT * FROM fed_visits').all().catch(() => ({ results: [] }));
	for (const v of results || []) await openLink(env, v);
}

// ---------------------------------------------------------------------------
// Host events -> this user's chat
// ---------------------------------------------------------------------------

const applyQueues = new Map();
function enqueueApply(env, userId, ev) {
	const prev = applyQueues.get(userId) || Promise.resolve();
	const next = prev.then(() => applyEvent(env, userId, ev)).catch((e) => console.error('[FED-APPLY]', e?.stack || e));
	applyQueues.set(userId, next);
	return next;
}

/** For tests: wait until every host event received so far is applied. */
export async function settleFederation() {
	await Promise.all([...applyQueues.values()]);
}

async function mapGet(env, userId, host, remoteId) {
	return env.DB.prepare('SELECT local_msg_id, rev FROM fed_msg_map WHERE user_id = ? AND host_name = ? AND remote_msg_id = ?')
		.bind(userId, host, Number(remoteId))
		.first();
}
async function mapPut(env, userId, host, remoteId, localId, rev) {
	await env.DB.prepare(
		`INSERT INTO fed_msg_map (user_id, host_name, remote_msg_id, local_msg_id, rev) VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT(user_id, host_name, remote_msg_id) DO UPDATE SET local_msg_id = excluded.local_msg_id, rev = excluded.rev`,
	)
		.bind(userId, host, Number(remoteId), Number(localId), Number(rev) || 0)
		.run();
}
export async function remoteIdFor(env, userId, localId) {
	const visit = await getVisit(env, userId);
	if (!visit) return null;
	const row = await env.DB.prepare('SELECT remote_msg_id FROM fed_msg_map WHERE user_id = ? AND host_name = ? AND local_msg_id = ?')
		.bind(String(userId), visit.host_name, Number(localId))
		.first();
	return row ? row.remote_msg_id : null;
}

/**
 * Where to download the host's file from, for the kinds Telegram only takes as uploads
 * (lib/telegram.js). Always the host's own address, whatever its message says.
 */
function hostFile(visit, url) {
	try {
		const host = new URL(visit.host_url).origin;
		if (new URL(url).origin === host) return url;
		const key = new URL(url).pathname.split('/').pop();
		return /^[0-9a-f-]{36}\.[a-z0-9]{2,5}$/.test(key) ? `${host}/api/media/files/${key}` : undefined;
	} catch {
		return undefined;
	}
}

function absolutize(visit, media) {
	if (!media) return media;
	const fix = (u) => (typeof u === 'string' && u.startsWith('/') ? `${visit.host_url}${u}` : u);
	return { ...media, url: safeUrl(fix(media.url)), thumb_url: safeUrl(fix(media.thumb_url)) };
}

// What a host sends is shown here, on our address and in our bot's chat: links must be
// ordinary links, and its buttons must never do anything on this server.
const HOST_BUTTON = '~';
const safeUrl = (u) => (typeof u === 'string' && /^(https?:\/\/|tg:\/\/)/i.test(u) ? u : undefined);
const label = (b) => String((typeof b === 'string' ? b : b?.text) ?? '').slice(0, 200);
const rowsOf = (rows) => (Array.isArray(rows) ? rows.filter(Array.isArray).slice(0, 100) : []);

/**
 * A host's inline buttons, with only text, callback_data and url. On Telegram, where a
 * button stays pressable after the visit, its data is marked as the host's.
 */
export function safeInlineKeyboard(markup, { mark = false } = {}) {
	const rows = rowsOf(markup?.inline_keyboard)
		.map((row) =>
			row.flatMap((b) => {
				const text = label(b);
				if (!text) return [];
				if (safeUrl(b.url)) return [{ text, url: safeUrl(b.url) }];
				if (typeof b.callback_data !== 'string') return [];
				const callback_data = (mark ? HOST_BUTTON : '') + b.callback_data;
				return new TextEncoder().encode(callback_data).length <= 64 ? [{ text, callback_data }] : [];
			}),
		)
		.filter((row) => row.length);
	return rows.length ? { inline_keyboard: rows } : undefined;
}

/** A host's reply keyboard: labels only (no contact or location requests, no web apps). */
const safeKeyboard = (k) => (k?.keyboard ? { keyboard: rowsOf(k.keyboard).map((row) => row.map((b) => ({ text: label(b) })).filter((b) => b.text)), one_time: !!k.one_time } : null);

async function applyEvent(env, userId, ev) {
	const visit = await getVisit(env, userId);
	if (!visit) return;
	const { resolveRecipient } = await import('../recipients.js');
	const r = await resolveRecipient(env, userId);
	const web = r?.kind === 'web';

	switch (ev.type) {
		case 'message':
			return applyMessage(env, visit, ev.message, web);
		case 'sync':
			for (const m of ev.messages || []) {
				if (m.deleted) await applyDelete(env, visit, m.message_id, web);
				else await applyMessage(env, visit, m, web);
			}
			return;
		case 'delete':
			return applyDelete(env, visit, ev.message_id, web);
		case 'state':
		case 'callback_answer':
		case 'chat_action':
			if (web) {
				const { deliverToWeb } = await import('../realtime.js');
				await deliverToWeb(env, userId, [{ ...ev, ...('url' in ev ? { url: safeUrl(ev.url) } : {}), federation: { host: visit.host_name, home: serverName(env) } }]);
			} else if (ev.type === 'chat_action') {
				const { tg } = await import('../../lib/telegram.js');
				await tg('sendChatAction', { chat_id: userId, action: ev.action || 'typing' }, env.BOT_TOKEN).catch(() => {});
			}
			return;
		case 'reply_keyboard': {
			const keyboard = safeKeyboard(ev.keyboard);
			if (web) {
				const store = await import('../web/store.js');
				const { deliverToWeb } = await import('../realtime.js');
				await store.setReplyKeyboard(env, userId, keyboard);
				await deliverToWeb(env, userId, [{ type: 'reply_keyboard', keyboard }]);
			} else if (keyboard) {
				const { tg } = await import('../../lib/telegram.js');
				await tg('sendMessage', { chat_id: userId, text: '⌨️', reply_markup: { keyboard: keyboard.keyboard, resize_keyboard: true } }, env.BOT_TOKEN).catch(() => {});
			}
			return;
		}
		case 'session_terminated':
			return endVisit(env, userId, { notifyHost: false, reason: `${visit.host_name} ended the session (${ev.reason || 'terminated'}).` });
		default:
			return;
	}
}

async function bumpRev(env, visit, rev) {
	if (!rev || rev <= (visit.last_rev || 0)) return;
	visit.last_rev = rev;
	await env.DB.prepare('UPDATE fed_visits SET last_rev = MAX(last_rev, ?) WHERE user_id = ?').bind(rev, visit.user_id).run();
}

async function applyMessage(env, visit, m, web) {
	const userId = String(visit.user_id);
	await bumpRev(env, visit, m.rev);

	// Our own message echoed back: remember its host id so replies to it map correctly.
	if (m.direction === 'in') {
		const local = /^fed:(\d+)$/.exec(m.client_id || '');
		if (local) await mapPut(env, userId, visit.host_name, m.message_id, Number(local[1]), m.rev);
		return;
	}

	const known = await mapGet(env, userId, visit.host_name, m.message_id);
	if (known && (m.rev || 0) <= known.rev) return;
	const replyTo = m.reply_to_message_id ? (await mapGet(env, userId, visit.host_name, m.reply_to_message_id))?.local_msg_id : undefined;
	const media = absolutize(visit, m.media);

	if (web) {
		const store = await import('../web/store.js');
		const { deliverToWeb } = await import('../realtime.js');
		const fields = {
			html: m.html,
			text: m.text,
			media,
			dice: m.dice,
			reply_markup: safeInlineKeyboard(m.reply_markup),
			reply_to_message_id: replyTo,
			edit_date: m.edit_date,
			meta: { ...(m.meta || {}), fed: visit.host_name },
		};
		const stored = known ? await store.updateMessage(env, userId, known.local_msg_id, fields) : await store.insertMessage(env, userId, 'out', fields);
		if (!stored) return;
		await mapPut(env, userId, visit.host_name, m.message_id, stored.message_id, m.rev);
		const delivered = await deliverToWeb(env, userId, [{ type: 'message', message: stored }]);
		if (delivered > 0 && m.meta?.kind === 'relay') await store.forgetContent(env, userId, stored.message_id);
		return;
	}

	// Telegram user at home: rebuild the message with Bot API calls.
	const { tg } = await import('../../lib/telegram.js');
	const token = env.BOT_TOKEN;
	const reply_markup = safeInlineKeyboard(m.reply_markup, { mark: true });
	if (known) {
		const res = media
			? await tg('editMessageCaption', { chat_id: userId, message_id: known.local_msg_id, caption: m.html, parse_mode: 'HTML', reply_markup }, token)
			: await tg('editMessageText', { chat_id: userId, message_id: known.local_msg_id, text: m.html || '…', parse_mode: 'HTML', reply_markup }, token);
		if (res?.ok !== false) await mapPut(env, userId, visit.host_name, m.message_id, known.local_msg_id, m.rev);
		return;
	}
	let res;
	const base = { chat_id: userId, reply_to_message_id: replyTo, reply_markup };
	const method = { photo: ['sendPhoto', 'photo'], video: ['sendVideo', 'video'], animation: ['sendAnimation', 'animation'], sticker: ['sendSticker', 'sticker'], voice: ['sendVoice', 'voice'], audio: ['sendAudio', 'audio'], document: ['sendDocument', 'document'], video_note: ['sendVideoNote', 'video_note'] }[media?.kind];
	if (method && media.url) {
		res = await tg(method[0], { ...base, [method[1]]: media.url, has_spoiler: media.spoiler || undefined, _download: hostFile(visit, media.url), _file_name: media.name, ...(['sticker', 'video_note'].includes(media.kind) ? {} : { caption: m.html, parse_mode: 'HTML' }) }, token);
	} else if (m.dice) {
		res = await tg('sendMessage', { ...base, text: `${m.dice.emoji} ${m.dice.value}` }, token);
	} else {
		res = await tg('sendMessage', { ...base, text: m.html || m.text || '…', parse_mode: 'HTML', disable_web_page_preview: true }, token);
	}
	if (res?.result?.message_id) await mapPut(env, userId, visit.host_name, m.message_id, res.result.message_id, m.rev);
}

async function applyDelete(env, visit, remoteId, web) {
	const userId = String(visit.user_id);
	const known = await mapGet(env, userId, visit.host_name, remoteId);
	if (!known) return;
	if (web) {
		const store = await import('../web/store.js');
		const { deliverToWeb } = await import('../realtime.js');
		const tomb = await store.deleteMessage(env, userId, known.local_msg_id);
		if (tomb) await deliverToWeb(env, userId, [{ type: 'delete', message_id: tomb.message_id, rev: tomb.rev }]);
	} else {
		const { tg } = await import('../../lib/telegram.js');
		await tg('deleteMessage', { chat_id: userId, message_id: known.local_msg_id }, env.BOT_TOKEN).catch(() => {});
	}
}

// ---------------------------------------------------------------------------
// This user's input -> host
// ---------------------------------------------------------------------------

async function uuidOf(env, chatId) {
	const { resolveIdentity } = await import('../../lib/db.js');
	return String((await resolveIdentity(env, String(chatId))) || chatId);
}

/** Called first thing by handleMessage. Returns true when the message belongs to a visit. */
export async function interceptMessage(env, msg) {
	const userId = await uuidOf(env, msg.chat.id);
	const visit = await getVisit(env, userId);
	if (!visit) return false;

	const text = (msg.text || msg.caption || '').trim();
	if (/^\/home(@\w+)?$/i.test(text) || text === '🏠 Home') {
		await endVisit(env, userId);
		return true;
	}

	const frame = { type: 'send', client_id: `fed:${msg.message_id}`, text: msg.text || msg.caption || '' };
	const media = mediaOf(msg);
	if (media) {
		const given = await handOver(env, visit.host_url, media);
		if (given.url) frame.media = { kind: media.kind, url: given.url, emoji: media.emoji, name: media.name };
		else {
			const { t } = await import('../../config/locales.js');
			const lang = (await getUser(env, userId))?.profile?.botLang || 'en';
			const why = { too_big: 'fed_media_too_big', unsupported: 'fed_media_old_server' }[given.error] || 'fed_media_failed';
			await say(env, userId, t(lang, why, { server: esc(visit.host_name) }));
			if (!frame.text) return true;
		}
	} else if (!frame.text && msg.dice) {
		frame.text = `${msg.dice.emoji} ${msg.dice.value}`;
	}
	const replyLocal = msg.reply_to_message?.message_id ?? msg._replyToLocal;
	if (replyLocal) {
		const remote = await remoteIdFor(env, userId, replyLocal);
		if (remote) frame.reply_to = remote;
	}
	await forward(env, visit, frame);
	return true;
}

/**
 * Called first thing by handleCallback. Handles the federation buttons and,
 * during a visit, forwards presses on host messages to the host.
 */
export async function interceptCallback(env, cb) {
	const marked = String(cb.data || '').startsWith(HOST_BUTTON);
	const data = String(cb.data || '').slice(marked ? HOST_BUTTON.length : 0);
	const userId = await uuidOf(env, cb.message.chat.id);
	const answer = async (text) => {
		const { answerCallback } = await import('../../lib/telegram.js');
		await answerCallback(cb.id, env.BOT_TOKEN, text).catch(() => {});
	};

	// A button another server sent works there or not at all, however it's named.
	if (marked || cb._fromHost) {
		const visit = await getVisit(env, userId);
		const remote = visit && (!cb._fromHost || cb._fromHost === visit.host_name) ? await remoteIdFor(env, userId, Number(cb.message.message_id)) : null;
		if (!remote) {
			await answer('🌐 That was on another server. Your visit there is over.');
			return true;
		}
		if (!String(cb.id).startsWith('web:')) await answer();
		await forward(env, visit, { type: 'callback', message_id: remote, data });
		return true;
	}

	if (data === 'fed_menu') {
		await answer();
		await showInstances(env, userId);
		return true;
	}
	const visitBtn = /^fed_visit_(.+)$/.exec(data);
	if (visitBtn) {
		await answer('🌐 Connecting…');
		const { activePeers } = await import('./peers.js');
		const peer = (await activePeers(env)).find((p) => p.name === visitBtn[1]);
		if (peer) await startVisit(env, userId, peer.url);
		else await say(env, userId, '🌐 That server is no longer connected.');
		return true;
	}
	if (data === 'fed_leave') {
		await answer();
		await endVisit(env, userId);
		return true;
	}

	const visit = await getVisit(env, userId);
	if (!visit) return false;

	const msgId = Number(cb.message.message_id);
	if (!msgId) {
		// Web shell shortcut (action frame): run it on the host.
		await forward(env, visit, { type: 'action', data });
		return true;
	}
	const remote = await remoteIdFor(env, userId, msgId);
	if (remote) {
		if (!String(cb.id).startsWith('web:')) await answer();
		await forward(env, visit, { type: 'callback', message_id: remote, data });
		return true;
	}
	await answer(`🌐 You are visiting ${visit.host_name}. Tap 🏠 to come back first.`);
	return true;
}
