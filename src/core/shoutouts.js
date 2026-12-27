// src/core/shoutouts.js
//
// Shoutouts: short public posts that ask people to do something: chat with me,
// reply to me anonymously, or join my room. A bounty is a task with a coin
// reward instead. The same rules for Telegram (src/handlers/callbacks/shoutouts.js)
// and the web app (src/handlers/api/shoutout_handlers.js):
//
// - Every post is reviewed by a moderator (staff posts go live at once). Its
//   time starts when it goes live; bounties end after 7 days and the reward is
//   returned if nobody got it.
// - Adults see adults' posts and teens see teens'. 18+ posts need NSFW on.
// - Live posts are announced once in the Lounge, the Den or the Teens Lounge
//   (one every 20 minutes per room), shown to people waiting for a match, and
//   listed on the board (Telegram) and Home (web).
// - Posters see how many people saw their post and how many answered.

import { SHOUTOUT_TIERS } from '../config/constants.js';
import { t } from '../config/locales.js';
import { esc } from '../lib/utils.js';
import {
	getUser,
	saveUser,
	logTransaction,
	trackEconomy,
	getLiveShoutouts,
	getShoutoutById,
	getPendingShoutouts,
	getShoutoutsOf,
	saveShoutout,
	deleteShoutout,
	bumpShoutout,
	isAdultUser,
	resolveIdentity,
} from '../lib/db.js';
import { sendMessageHTML } from '../lib/telegram.js';
import { setBalance } from '../lib/db.js';

export { getLiveShoutouts, getShoutoutById, getPendingShoutouts, getShoutoutsOf };

export const ACTIONS = ['chat', 'reply', 'room'];
export const BOUNTY_DURATION_MS = 7 * 24 * 60 * 60 * 1000;
export const BOUNTY_MIN_REWARD = 50;
export const MAX_OPEN_PER_USER = 3;
export const TEXT_MIN = 5;
export const TEXT_MAX = 150;
/** Unreviewed posts are returned (and refunded) after this long. */
export const PENDING_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const ANNOUNCE_COOLDOWN_MS = 20 * 60 * 1000;
const QUEUE_TEASER_COOLDOWN_MS = 10 * 60 * 1000;

const isStaff = (u) => !!(u?.isAdmin || u?.isMod);
const langOf = (u) => u?.profile?.botLang || 'en';

function posterName(user) {
	const nick = user.profile?.nickname;
	return nick && nick !== 'identity_anon' && nick !== 'Anon' ? nick : user.tempName || 'identity_anon';
}
export const shownName = (s, lang) => (s.name === 'identity_anon' ? t(lang, 'identity_anon') : s.name);

export function cleanText(text) {
	return String(text || '')
		.replace(/<[^>]*>?/gm, '')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, TEXT_MAX);
}

/** How long a tier stays up once it's live. */
export function tierDuration(tierKey) {
	const tier = SHOUTOUT_TIERS[tierKey];
	if (!tier) return 0;
	return tier.isBounty ? BOUNTY_DURATION_MS : tier.duration;
}

export function durationLabel(ms, lang) {
	const h = Math.round(ms / 3600000);
	return h >= 48 ? t(lang, 'time_days', { d: Math.round(h / 24) }) : t(lang, 'time_hours', { h });
}

export function timeLeftLabel(s, lang, now = Date.now()) {
	if (!s.expiresAt) return '';
	const diff = Math.max(0, s.expiresAt - now);
	const d = Math.floor(diff / 86400000);
	const h = Math.floor((diff % 86400000) / 3600000);
	const m = Math.floor((diff % 3600000) / 60000);
	if (d > 0) return t(lang, 'time_left_dh', { d, h });
	return h > 0 ? t(lang, 'time_left_hm', { h, m }) : t(lang, 'time_left_m', { m });
}

/** Which kinds of rooms "join my room" can point to. */
async function roomCallback(roomId) {
	if (!roomId) return null;
	if (roomId.startsWith('party_')) return `party_join_direct_${roomId}`;
	const { PERMANENT_LOBBIES } = await import('../config/lobbies.js');
	if (PERMANENT_LOBBIES.some((l) => l.id === roomId)) return `join_lobby_${roomId}`;
	return null;
}

export async function roomName(env, roomId, lang) {
	if (!roomId) return null;
	const { PERMANENT_LOBBIES } = await import('../config/lobbies.js');
	const lobby = PERMANENT_LOBBIES.find((l) => l.id === roomId);
	if (lobby) return lobby.custom ? lobby.name_key : t(lang, lobby.name_key);
	const { getRoom } = await import('../lib/db.js');
	const meta = await getRoom(env, roomId).catch(() => null);
	if (!meta) return null;
	return meta.topic?.startsWith('ib_') ? t(lang, meta.topic) : meta.topic || t(lang, 'label_room_party');
}

export function actionLabel(s, lang, name = shownName(s, lang)) {
	if (s.tier === 'bounty') return t(lang, 'shout_act_btn_bounty', { reward: s.bountyReward });
	return t(lang, `shout_act_btn_${s.action}`, { name });
}

export async function isOwner(env, s, user) {
	if (!s || !user) return false;
	if (s.tid === user.id) return true;
	return (await resolveIdentity(env, s.tid).catch(() => null)) === user.id; // posted before tid held the account id
}

/** Can this user post 18+ shoutouts? */
export async function canPostNsfw(user) {
	const { nsfwAllowed } = await import('../config/instance.js');
	return isAdultUser(user) === true && user.profile?.nsfwEnabled === true && nsfwAllowed();
}

/** A shoutout as the web app and the board show it. */
export async function shoutoutView(env, s, viewer, lang = langOf(viewer)) {
	const name = shownName(s, lang);
	const tier = SHOUTOUT_TIERS[s.tier];
	return {
		id: s.id,
		name,
		text: s.text,
		tier: s.tier,
		tierLabel: tier ? t(lang, tier.label) : s.tier,
		type: s.type === 'nsfw' ? 'nsfw' : 'sfw',
		action: s.tier === 'bounty' ? 'bounty' : s.action,
		actionLabel: actionLabel(s, lang, name),
		reward: s.bountyReward || 0,
		room: s.action === 'room' ? await roomName(env, s.roomId, lang) : null,
		status: s.status === 'active' ? 'live' : 'pending',
		postedAt: s.approvedAt || s.ts,
		expiresAt: s.expiresAt || null,
		timeLeft: s.status === 'active' ? timeLeftLabel(s, lang) : '',
		mine: await isOwner(env, s, viewer),
		views: s.views,
		replies: s.replies,
	};
}

export function tierOptions(lang) {
	return Object.entries(SHOUTOUT_TIERS).map(([key, tier]) => ({
		key,
		label: t(lang, tier.label),
		price: tier.price,
		hours: Math.round(tierDuration(key) / 3600000),
		isBounty: !!tier.isBounty,
	}));
}

// ============================================================
// Posting and review
// ============================================================

const fail = (error, message) => ({ ok: false, error, message });

/**
 * Posts a shoutout: checks it, takes the coins, and sends it for review.
 * @returns {{ok: true, status: 'live'|'pending', shoutout} | {ok: false, error, message}}
 */
export async function postShoutout(env, user, { text, tier: tierKey, vibe, action, reward } = {}, token = env.BOT_TOKEN) {
	const lang = langOf(user);
	const tier = SHOUTOUT_TIERS[tierKey];
	if (!tier) return fail('bad_tier', t(lang, 'err_shout_bad_tier'));
	const body = cleanText(text);
	if (body.length < TEXT_MIN) return fail('too_short', t(lang, 'err_shoutout_too_short'));

	const adult = isAdultUser(user);
	if (adult === null) return fail('no_age', t(lang, 'err_shout_no_age'));
	const type = vibe === 'nsfw' ? 'nsfw' : 'sfw';
	if (type === 'nsfw' && !(await canPostNsfw(user))) return fail('nsfw_off', t(lang, 'err_shout_nsfw_off'));

	const isBounty = !!tier.isBounty;
	const act = isBounty ? 'chat' : ACTIONS.includes(action) ? action : 'chat';
	let roomId = null;
	if (act === 'room') {
		roomId = user.groupId || null;
		if (!(await roomCallback(roomId))) return fail('no_room', t(lang, 'err_shout_no_room'));
	}
	let bounty = 0;
	if (isBounty) {
		bounty = parseInt(reward, 10);
		if (isNaN(bounty) || bounty < BOUNTY_MIN_REWARD) return fail('reward_min', t(lang, 'err_bounty_reward_min'));
	}

	const open = await getShoutoutsOf(env, user.id);
	if (!isStaff(user) && open.length >= MAX_OPEN_PER_USER) return fail('too_many', t(lang, 'err_shout_too_many', { max: MAX_OPEN_PER_USER }));

	const fee = isStaff(user) ? 0 : tier.price;
	const total = fee + bounty;
	if ((user.wallet?.coins || 0) < total) {
		return fail(
			'coins',
			isBounty ? t(lang, 'err_insufficient_coins_total', { amount: total }) : t(lang, 'err_insufficient_coins_tier', { price: fee, tier: t(lang, tier.label) }),
		);
	}

	if (total > 0) {
		const row = await env.DB.prepare('UPDATE users SET coins = coins - ? WHERE id = ? AND coins >= ? RETURNING coins').bind(total, user.id, total).first();
		if (!row) return fail('coins', t(lang, 'err_low_coins', { amount: total })); // spent elsewhere just now
		setBalance(user, row.coins);
		await saveUser(env, user.id, user);
	}
	if (fee > 0) {
		await logTransaction(env, user.id, -fee, `shoutout_listing_${tierKey}`);
		await trackEconomy(env, fee, 'sink');
		await trackEconomy(env, 1, 'econ_spend_shoutout');
	}
	if (bounty > 0) await logTransaction(env, user.id, -bounty, 'bounty_reward_escrow');

	const now = Date.now();
	const shoutout = {
		id: `shout_${now}_${user.botId}`,
		uid: user.botId,
		tid: user.id,
		text: body,
		ts: now,
		type,
		tier: tierKey,
		name: posterName(user),
		expiresAt: null,
		bountyReward: bounty,
		status: 'pending',
		action: act,
		roomId,
		adult: adult === true,
	};
	if (isStaff(user)) goLive(shoutout, now);
	await saveShoutout(env, shoutout);

	if (shoutout.status === 'pending') await notifyStaffForReview(env, shoutout, token);
	return { ok: true, status: shoutout.status === 'active' ? 'live' : 'pending', shoutout, fee, total };
}

function goLive(s, now = Date.now()) {
	s.status = 'active';
	s.approvedAt = now;
	s.expiresAt = now + tierDuration(s.tier);
	s.announcedAt = null;
}

async function notifyStaffForReview(env, s, token) {
	try {
		const { getModUserIds } = await import('../lib/db.js');
		const staff = new Set((await getModUserIds(env)).map(String));
		if (env.ADMIN_ID) staff.add(env.ADMIN_ID.toString());
		const { txt, buttons } = reviewCard(s, (await getPendingShoutouts(env)).length);
		for (const id of staff) {
			await sendMessageHTML(id, txt, token, { reply_markup: { inline_keyboard: buttons } }).catch(() => {});
		}
	} catch (e) {
		console.error('[SHOUTOUT-REVIEW-NOTIFY]', e);
	}
}

/** The moderator's card for one waiting shoutout. */
export function reviewCard(s, pendingCount = 1) {
	const tier = SHOUTOUT_TIERS[s.tier];
	const what = s.tier === 'bounty' ? `💰 Bounty: ${s.bountyReward} 🪙` : `Button: ${s.action}`;
	const txt =
		`🛡️ <b>Shoutout waiting for review</b> (${pendingCount} in queue)\n` +
		`──────────────────────\n` +
		`👤 <b>${esc(s.name === 'identity_anon' ? 'Anonymous' : s.name)}</b> · ${s.adult ? '18+' : '13–17'}\n` +
		`📦 ${tier ? t('en', tier.label) : s.tier} · ${s.type === 'nsfw' ? '🔞 NSFW' : '🟢 SFW'} · ${what}\n\n` +
		`<i>"${esc(s.text)}"</i>`;
	const buttons = [
		[
			{ text: '✅ Approve', callback_data: `shout_mod_ok_${s.id}` },
			{ text: '🗑 Reject & refund', callback_data: `shout_mod_del_${s.id}` },
		],
	];
	return { txt, buttons };
}

export async function approveShoutout(env, id, token = env.BOT_TOKEN) {
	const s = await getShoutoutById(env, id);
	if (!s || s.status !== 'pending') return null;
	goLive(s);
	await saveShoutout(env, s);
	const poster = await getUser(env, s.tid);
	const lang = langOf(poster);
	await sendMessageHTML(s.tid, t(lang, 'msg_shout_live_notif_time', { time: durationLabel(tierDuration(s.tier), lang) }), token, {
		reply_markup: { inline_keyboard: [[{ text: t(lang, 'btn_my_shoutouts'), callback_data: 'shout_mine' }]] },
	}).catch(() => {});
	return s;
}

async function refund(env, s, amount, txType, messageKey, token) {
	const poster = await getUser(env, s.tid);
	if (!poster) return;
	if (amount > 0) {
		poster.wallet.coins = (poster.wallet.coins || 0) + amount;
		await saveUser(env, poster.id, poster);
		await logTransaction(env, poster.id, amount, txType);
	}
	if (messageKey) {
		await sendMessageHTML(s.tid, t(langOf(poster), messageKey, { amount, text: esc(s.text.slice(0, 60)) }), token).catch(() => {});
	}
	return poster;
}

/** A moderator turns it down: the poster gets everything back. */
export async function rejectShoutout(env, id, token = env.BOT_TOKEN, { reason = 'rejected' } = {}) {
	const s = await getShoutoutById(env, id);
	if (!s || s.status !== 'pending') return null;
	await deleteShoutout(env, s.id);
	const poster = await getUser(env, s.tid);
	const fee = isStaff(poster) ? 0 : SHOUTOUT_TIERS[s.tier]?.price || 0;
	await refund(env, s, fee + (s.bountyReward || 0), 'shoutout_refund', reason === 'expired' ? 'msg_shout_review_timeout' : 'msg_shout_rejected', token);
	return s;
}

/** The poster or a moderator takes a shoutout down. A bounty's reward goes back to the poster. */
export async function removeShoutout(env, id, by, token = env.BOT_TOKEN) {
	const s = await getShoutoutById(env, id);
	if (!s) return { ok: false, error: 'not_found' };
	const owner = await isOwner(env, s, by);
	if (!owner && !isStaff(by)) return { ok: false, error: 'forbidden' };
	if (s.status === 'pending') {
		await rejectShoutout(env, id, token);
		return { ok: true, shoutout: s };
	}
	await deleteShoutout(env, s.id);
	if (s.bountyReward > 0) await refund(env, s, s.bountyReward, 'bounty_refund', owner ? null : 'msg_shout_removed_bounty', token);
	else if (!owner) await refund(env, s, 0, null, 'msg_shout_removed', token);
	return { ok: true, shoutout: s };
}

/** Every minute: end posts whose time is up (with a summary), return stale reviews, announce one. */
export async function shoutoutMaintenance(env, token = env.BOT_TOKEN, now = Date.now()) {
	const { results: ended } = await env.DB.prepare("SELECT id FROM shoutouts WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= ? LIMIT 20")
		.bind(now)
		.all();
	for (const { id } of ended || []) {
		const s = await getShoutoutById(env, id);
		if (!s) continue;
		await deleteShoutout(env, s.id);
		const poster = await getUser(env, s.tid);
		if (!poster) continue;
		const lang = langOf(poster);
		if (s.bountyReward > 0) {
			poster.wallet.coins = (poster.wallet.coins || 0) + s.bountyReward;
			await saveUser(env, poster.id, poster);
			await logTransaction(env, poster.id, s.bountyReward, 'bounty_expired_refund');
		}
		const key = s.bountyReward > 0 ? 'msg_shout_ended_bounty' : 'msg_shout_ended';
		await sendMessageHTML(s.tid, t(lang, key, { text: esc(s.text.slice(0, 60)), views: s.views, replies: s.replies, amount: s.bountyReward }), token, {
			reply_markup: { inline_keyboard: [[{ text: t(lang, 'btn_post_again'), callback_data: 'post_shoutout' }]] },
		}).catch(() => {});
	}

	const { results: stale } = await env.DB.prepare("SELECT id FROM shoutouts WHERE status = 'pending' AND created_at <= ? LIMIT 20")
		.bind(now - PENDING_MAX_AGE_MS)
		.all();
	for (const { id } of stale || []) await rejectShoutout(env, id, token, { reason: 'expired' });

	await announceShoutouts(env, token, now);
}

// ============================================================
// Reach: rooms and the matching queue
// ============================================================

/** Where a post is announced: the main room its readers are in. */
function announceRoomFor(s) {
	if (!s.adult) return 'lobby_teens_sfw';
	return s.type === 'nsfw' ? 'global_nsfw_den' : 'global_sfw_lounge';
}

async function onCooldown(env, key, now) {
	return !!(await env.DB.prepare('SELECT 1 FROM cooldowns WHERE key = ? AND expires_at > ?').bind(key, now).first());
}
async function setCooldown(env, key, until) {
	await env.DB.prepare('INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES (?, ?)').bind(key, until).run();
}

/** A one-off message about live shoutouts with a button for each. */
function teaserButtons(items, lang) {
	return items.map((s) => [{ text: actionLabel(s, lang), callback_data: `shout_go_${s.id}` }]);
}

function teaserLine(s, lang) {
	const tag = s.tier === 'bounty' ? `💰 ${s.bountyReward} 🪙 · ` : '';
	return `📢 <b>${esc(shownName(s, lang))}</b>: ${tag}<i>"${esc(s.text)}"</i>`;
}

/** Announces the oldest unannounced live post in its room, one per room every 20 minutes. */
export async function announceShoutouts(env, token = env.BOT_TOKEN, now = Date.now()) {
	const { results } = await env.DB.prepare(
		"SELECT id FROM shoutouts WHERE status = 'active' AND announced_at IS NULL AND (expires_at IS NULL OR expires_at > ?) ORDER BY approved_at ASC LIMIT 20",
	)
		.bind(now)
		.all();
	const done = new Set();
	for (const { id } of results || []) {
		const s = await getShoutoutById(env, id);
		if (!s) continue;
		const room = announceRoomFor(s);
		if (done.has(room) || (await onCooldown(env, `shout_announce:${room}`, now))) continue;
		done.add(room);

		const { results: members } = await env.DB.prepare(
			'SELECT rm.user_id, u.bot_lang, u.age, u.nsfw_enabled FROM room_members rm JOIN users u ON u.id = rm.user_id WHERE rm.room_id = ? AND rm.user_id NOT IN (SELECT user_id FROM bots)',
		)
			.bind(room)
			.all();
		let reached = 0;
		for (const m of members || []) {
			if (m.user_id === s.tid) continue;
			const age = parseInt(m.age, 10);
			if (isNaN(age) || age >= 18 !== s.adult) continue;
			if (s.type === 'nsfw' && !m.nsfw_enabled) continue;
			const lang = m.bot_lang || 'en';
			await sendMessageHTML(m.user_id, `${t(lang, 'shout_announce_title')}\n${teaserLine(s, lang)}`, token, {
				reply_markup: { inline_keyboard: [...teaserButtons([s], lang), [{ text: t(lang, 'btn_all_shoutouts'), callback_data: 'shout_board_0' }]] },
				_meta: { kind: 'system', room_event: 'shoutout', room_id: room, room_type: s.type },
			}).catch(() => {});
			reached++;
		}
		await env.DB.prepare('UPDATE shoutouts SET announced_at = ?, views = views + ? WHERE id = ?').bind(now, reached, s.id).run();
		if (reached > 0) await setCooldown(env, `shout_announce:${room}`, now + ANNOUNCE_COOLDOWN_MS);
	}
}

/** Someone started waiting for a match: show them who's asking to talk (at most every 10 minutes). */
export async function sendQueueTeaser(env, user, token = env.BOT_TOKEN, now = Date.now()) {
	const key = `shout_teaser:${user.id}`;
	if (await onCooldown(env, key, now)) return false;
	const mine = new Set((await getShoutoutsOf(env, user.id)).map((s) => s.id));
	const items = (await getLiveShoutouts(env, user)).filter((s) => !mine.has(s.id) && s.tid !== user.id).slice(0, 3);
	if (!items.length) return false;
	const lang = langOf(user);
	const txt = `${t(lang, 'shout_queue_title')}\n\n${items.map((s) => teaserLine(s, lang)).join('\n\n')}`;
	await sendMessageHTML(user.id, txt, token, { reply_markup: { inline_keyboard: teaserButtons(items, lang) }, disable_notification: true });
	await setCooldown(env, key, now + QUEUE_TEASER_COOLDOWN_MS);
	for (const s of items) await bumpShoutout(env, s.id, 'views');
	return true;
}

// ============================================================
// Answering a shoutout
// ============================================================

/**
 * What pressing a shoutout's button does for this user: a PureTalk callback to
 * run (chat request, join a room, claim a bounty), or 'reply' (ask for text).
 * @returns {{ok: true, kind: 'callback', data} | {ok: true, kind: 'reply', shoutout} | {ok: false, error, message}}
 */
export async function answerTarget(env, user, id) {
	const lang = langOf(user);
	const s = await getShoutoutById(env, id);
	const now = Date.now();
	if (!s || s.status !== 'active' || (s.expiresAt && s.expiresAt <= now)) return fail('gone', t(lang, 'err_shout_gone'));
	if (await isOwner(env, s, user)) return fail('own', t(lang, 'err_shout_own'));
	if (!(await getLiveShoutouts(env, user)).some((x) => x.id === s.id)) return fail('gone', t(lang, 'err_shout_gone'));
	const { hasBlockConflict } = await import('../lib/db.js');
	if (await hasBlockConflict(env, user.id, s.tid)) return fail('blocked', t(lang, 'err_shout_blocked'));

	if (s.tier === 'bounty') return { ok: true, kind: 'callback', data: `bounty_claim_${s.id}`, shoutout: s };
	if (s.action === 'reply') return { ok: true, kind: 'reply', shoutout: s };
	if (s.action === 'room') {
		const data = await roomCallback(s.roomId);
		const { getRoom } = await import('../lib/db.js');
		if (data && (s.roomId.startsWith('party_') ? await getRoom(env, s.roomId).catch(() => null) : true)) {
			return { ok: true, kind: 'callback', data, shoutout: s };
		}
		// The room is gone: ask the poster for a chat instead.
	}
	const poster = await getUser(env, s.tid);
	if (!poster) return fail('gone', t(lang, 'err_shout_gone'));
	return { ok: true, kind: 'callback', data: `ping_friend_${poster.id}`, shoutout: s };
}

export async function countAnswer(env, s) {
	await bumpShoutout(env, s.id, 'replies');
}

/** An anonymous reply, delivered to the poster's inbox. Free. */
export async function replyToShoutout(env, user, id, text, token = env.BOT_TOKEN) {
	const lang = langOf(user);
	const target = await answerTarget(env, user, id);
	if (!target.ok) return target;
	if (target.kind !== 'reply') return fail('not_reply', t(lang, 'err_shout_gone'));
	const body = String(text || '')
		.replace(/<[^>]*>?/gm, '')
		.trim()
		.slice(0, 255);
	if (!body) return fail('empty', t(lang, 'err_shout_reply_empty'));
	const s = target.shoutout;
	const poster = await getUser(env, s.tid);
	if (!poster) return fail('gone', t(lang, 'err_shout_gone'));

	const { addInboxMessage } = await import('../lib/db.js');
	const pLang = langOf(poster);
	await addInboxMessage(env, poster.id, user.id, `${t(pLang, 'inbox_prefix_shout_reply', { text: s.text.slice(0, 40) })} ${body}`, 'secret_dm');
	await countAnswer(env, s);
	await sendMessageHTML(poster.id, t(pLang, 'msg_shout_reply_received', { text: esc(s.text.slice(0, 60)) }), token, {
		reply_markup: { inline_keyboard: [[{ text: t(pLang, 'btn_view_inbox'), callback_data: 'view_inbox' }]] },
	}).catch(() => {});
	return { ok: true };
}
