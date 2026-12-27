// src/core/wallet.js
//
// Moving coins between accounts, safely. Every move is one guarded SQL update:
// coins leave an account only if it has them (balance >= amount), so nothing
// is ever created here. Used by tips, event prizes, the shop and bots.
//
// Bots (platform/bots) can:
// - see their own balance,
// - ask a person for coins (the person taps Pay; nothing moves without it),
// - pay a person from their own wallet (never more than they have),
// and their owner can move coins into a bot's wallet and back out.
// Bots get no free coins (daily bonus, rewards) and can't play the house's games.

import { t } from '../config/locales.js';
import { esc } from '../lib/utils.js';
import { getUser, logTransaction, trackEconomy, setBalance } from '../lib/db.js';
import { coinRule } from './coin-rules.js';
import { sendMessageHTML } from '../lib/telegram.js';

export const tipBurn = () => coinRule('tip_fee') / 100;
export const TIP_AMOUNTS = [10, 50, 100, 500];
export const BOT_MAX_AMOUNT = 1000;
export const BOT_REQUEST_TTL_MS = 10 * 60 * 1000;

const langOf = (u) => u?.profile?.botLang || 'en';
const fail = (error, message) => ({ ok: false, error, message });

export async function balanceOf(env, userId) {
	return (await env.DB.prepare('SELECT coins FROM users WHERE id = ?').bind(String(userId)).first())?.coins ?? 0;
}

/** Takes `amount` from an account if it has it. Returns the new balance, or null. */
export async function debit(env, userId, amount, type, targetId = null) {
	amount = Math.floor(Number(amount));
	if (amount === 0) return balanceOf(env, userId); // the admin made it free
	if (!(amount > 0)) return null;
	const res = await env.DB.prepare('UPDATE users SET coins = coins - ? WHERE id = ? AND coins >= ?').bind(amount, String(userId), amount).run();
	if (!res.meta?.changes) return null;
	await logTransaction(env, String(userId), -amount, type, targetId);
	return balanceOf(env, userId);
}

/** Adds coins that were taken from somewhere (a debit, a held prize). Never call it with new coins. */
export async function credit(env, userId, amount, type, targetId = null) {
	amount = Math.floor(Number(amount));
	if (!(amount > 0)) return null;
	await env.DB.prepare('UPDATE users SET coins = coins + ? WHERE id = ?').bind(amount, String(userId)).run();
	await logTransaction(env, String(userId), amount, type, targetId);
	return balanceOf(env, userId);
}

/** Takes coins from the person acting, for a game, a deposit and the like. False if they haven't enough. */
export async function pay(env, user, amount, type, targetId = null) {
	const left = await debit(env, user.id, amount, type, targetId);
	await sync(env, user);
	return left !== null;
}

/**
 * New coins for someone (rewards, an admin's gift), or coins taken away (a negative amount,
 * never more than they have). With credit() of held coins, the only way coins appear.
 * @returns {{ changed: number, coins: number }}
 */
export async function mint(env, userId, amount, type) {
	const n = Math.trunc(Number(amount)) || 0;
	const have = await balanceOf(env, userId);
	const changed = n < 0 ? -Math.min(-n, have) : n;
	const coins = changed > 0 ? await credit(env, userId, changed, type) : changed < 0 ? await debit(env, userId, -changed, type) : have;
	if (coins === null) return { changed: 0, coins: await balanceOf(env, userId) }; // spent it just now
	return { changed, coins };
}

/** In-memory copies of these accounts (the caller's `user`) follow the database. */
export async function sync(env, ...users) {
	for (const u of users) if (u?.wallet) setBalance(u, await balanceOf(env, u.id));
}

/**
 * Moves coins from one account to another; `burn` (0..1) of it leaves the economy.
 * @returns {{ok: true, sent, received, burned} | {ok: false, error, message}}
 */
export async function transfer(env, fromId, toId, amount, { type = 'transfer', burn = 0, lang = 'en' } = {}) {
	amount = Math.floor(Number(amount));
	if (!(amount > 0)) return fail('amount', t(lang, 'wallet_err_amount'));
	if (String(fromId) === String(toId)) return fail('self', t(lang, 'wallet_err_self'));
	const burned = Math.floor(amount * burn);
	const received = amount - burned;
	if ((await debit(env, fromId, amount, `${type}_out`, String(toId))) === null) return fail('coins', t(lang, 'err_low_coins', { amount }));
	if (received > 0) await credit(env, toId, received, `${type}_in`, String(fromId));
	if (burned > 0) await trackEconomy(env, burned, 'sink').catch(() => {});
	return { ok: true, sent: amount, received, burned };
}

// ============================================================
// Tips
// ============================================================

/** A tip from one person to another: part of it is destroyed (coin rule tip_fee). The person tipped is told. */
export async function tip(env, from, toId, amount, token = env.BOT_TOKEN) {
	const lang = langOf(from);
	const to = await getUser(env, toId);
	if (!to) return fail('gone', t(lang, 'err_user_not_found'));
	const { hasBlockConflict } = await import('../lib/db.js');
	if (await hasBlockConflict(env, from.id, to.id)) return fail('blocked', t(lang, 'wallet_err_blocked'));
	const r = await transfer(env, from.id, to.id, amount, { type: 'tip', burn: tipBurn(), lang });
	if (!r.ok) return r;
	await sync(env, from);
	const { displayName } = await import('./user.js');
	const l = langOf(to);
	await sendMessageHTML(to.id, t(l, 'wallet_tip_received', { name: esc(displayName(from, l)), amount: r.received }), token).catch(() => {});
	return r;
}

// ============================================================
// Bots
// ============================================================

/** Notes who wrote a message a bot received (handlers/relay/transport.js). */
export async function noteBotSender(env, botId, msgId, userId, roomId = null, now = Date.now()) {
	if (!msgId || !userId) return;
	await env.DB.prepare('INSERT OR REPLACE INTO bot_senders (bot_id, msg_id, user_id, room_id, created_at) VALUES (?, ?, ?, ?, ?)')
		.bind(String(botId), Number(msgId), String(userId), roomId, now)
		.run()
		.catch(() => {});
}

// A room message is noted only once its delivery to the bot returns, so a quick bot
// can ask to pay or charge its author before the note is written: look a few more times.
const AUTHOR_RETRIES_MS = [150, 350, 750];

async function authorOf(env, botId, msgId) {
	const find = () => env.DB.prepare('SELECT user_id, room_id FROM bot_senders WHERE bot_id = ? AND msg_id = ?').bind(String(botId), Number(msgId)).first();
	let row = await find();
	for (const ms of AUTHOR_RETRIES_MS) {
		if (row) break;
		await new Promise((r) => setTimeout(r, ms));
		row = await find();
	}
	return row;
}

const cleanReason = (s) =>
	String(s || '')
		.replace(/<[^>]*>?/g, '')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 80);

function botAmount(amount) {
	const n = Math.floor(Number(amount));
	return n > 0 && n <= BOT_MAX_AMOUNT ? n : null;
}

/**
 * A bot asks the author of its message `msgId` for coins. They get a message with
 * Pay / No; nothing moves until they tap Pay. One open request per person per bot.
 */
export async function botCharge(env, botId, { messageId, amount, reason } = {}, token = env.BOT_TOKEN, now = Date.now()) {
	const n = botAmount(amount);
	if (!n) return fail('amount', `amount must be 1 to ${BOT_MAX_AMOUNT}`);
	const author = await authorOf(env, botId, messageId);
	if (!author) return fail('unknown_message', 'message_id is not a message someone sent you (or it is over 2 days old)');
	await env.DB.prepare("UPDATE coin_requests SET status = 'expired' WHERE bot_id = ? AND user_id = ? AND status = 'pending'").bind(String(botId), author.user_id).run();
	const id = `creq_${now.toString(36)}${Math.random().toString(36).slice(2, 7)}`;
	const why = cleanReason(reason);
	await env.DB.prepare('INSERT INTO coin_requests (id, bot_id, user_id, amount, reason, msg_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
		.bind(id, String(botId), author.user_id, n, why, Number(messageId), now)
		.run();
	const bot = await getUser(env, botId);
	const person = await getUser(env, author.user_id);
	const l = langOf(person);
	const { displayName } = await import('./user.js');
	await sendMessageHTML(
		author.user_id,
		t(l, 'wallet_bot_asks', { bot: esc(bot ? displayName(bot, l) : 'A bot'), amount: n, reason: why ? `: <i>${esc(why)}</i>` : '' }),
		token,
		{ reply_markup: { inline_keyboard: [[{ text: t(l, 'btn_wallet_pay', { amount: n }), callback_data: `creq_pay_${id}` }, { text: t(l, 'btn_wallet_decline'), callback_data: `creq_no_${id}` }]] } },
	).catch(() => {});
	return { ok: true, requestId: id, amount: n };
}

/** The person answers a bot's request. Tells the bot (a "payment" event). */
export async function answerCharge(env, user, requestId, pay, now = Date.now()) {
	const lang = langOf(user);
	const req = await env.DB.prepare('SELECT * FROM coin_requests WHERE id = ?').bind(requestId).first();
	if (!req || req.user_id !== user.id) return fail('gone', t(lang, 'wallet_err_request_gone'));
	if (req.status !== 'pending' || now - req.created_at > BOT_REQUEST_TTL_MS) return fail('gone', t(lang, 'wallet_err_request_gone'));
	// Claim it first, so two taps can't pay twice.
	const claim = await env.DB.prepare("UPDATE coin_requests SET status = ? WHERE id = ? AND status = 'pending'").bind(pay ? 'paying' : 'declined', requestId).run();
	if (!claim.meta?.changes) return fail('gone', t(lang, 'wallet_err_request_gone'));
	let result = { ok: true, paid: false };
	if (pay) {
		const r = await transfer(env, user.id, req.bot_id, req.amount, { type: 'bot_charge', lang });
		await env.DB.prepare('UPDATE coin_requests SET status = ? WHERE id = ?').bind(r.ok ? 'paid' : 'declined', requestId).run();
		if (!r.ok) result = r;
		else {
			await sync(env, user);
			result = { ok: true, paid: true, amount: req.amount };
		}
	}
	const { displayName } = await import('./user.js');
	await notifyBot(env, req.bot_id, {
		type: 'payment',
		request_id: req.id,
		message_id: req.msg_id,
		status: result.paid ? 'paid' : 'declined',
		amount: req.amount,
		from: displayName(user, 'en'),
		coins: await balanceOf(env, req.bot_id),
	});
	return result;
}

/** A bot pays the author of its message `msgId` from its own wallet. */
export async function botPay(env, botId, { messageId, amount, reason } = {}, token = env.BOT_TOKEN) {
	const n = botAmount(amount);
	if (!n) return fail('amount', `amount must be 1 to ${BOT_MAX_AMOUNT}`);
	const author = await authorOf(env, botId, messageId);
	if (!author) return fail('unknown_message', 'message_id is not a message someone sent you (or it is over 2 days old)');
	const r = await transfer(env, botId, author.user_id, n, { type: 'bot_pay' });
	if (!r.ok) return fail('coins', `not enough coins (you have ${await balanceOf(env, botId)})`);
	const bot = await getUser(env, botId);
	const person = await getUser(env, author.user_id);
	const l = langOf(person);
	const { displayName } = await import('./user.js');
	const why = cleanReason(reason);
	await sendMessageHTML(author.user_id, t(l, 'wallet_bot_paid', { bot: esc(bot ? displayName(bot, l) : 'A bot'), amount: n, reason: why ? `: <i>${esc(why)}</i>` : '' }), token).catch(() => {});
	return { ok: true, amount: n, coins: await balanceOf(env, botId) };
}

/** The owner moves coins into their bot's wallet (fund) or back out (withdraw). */
export async function ownerMove(env, owner, botId, amount, direction) {
	const lang = langOf(owner);
	const { canManageBot } = await import('../platform/bots/index.js');
	if (!(await canManageBot(env, owner, botId))) return fail('not_owner', t(lang, 'wallet_err_not_owner'));
	const [from, to] = direction === 'withdraw' ? [botId, owner.id] : [owner.id, botId];
	const r = await transfer(env, from, to, amount, { type: direction === 'withdraw' ? 'bot_withdraw' : 'bot_fund', lang });
	if (!r.ok) return r;
	await sync(env, owner);
	return { ok: true, amount: r.sent, botCoins: await balanceOf(env, botId), coins: owner.wallet.coins };
}

async function notifyBot(env, botId, event) {
	const { deliverToWeb } = await import('../platform/realtime.js');
	await deliverToWeb(env, botId, [event]).catch((e) => console.error('[BOT-NOTIFY]', e?.message || e));
}

/** True for bot accounts: no free coins and no house games for them. */
export async function isBotAccount(env, userId) {
	const { isBot } = await import('../platform/bots/rooms.js');
	return isBot(env, userId).catch(() => false);
}
