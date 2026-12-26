// src/platform/bots/private.js
//
// Bots in 1-on-1 chats. A 1-on-1 stays a chat of two: the bot is never in it, isn't
// anyone's partner and can't start talking there. Instead:
//
//   - An admin lets a bot into everyone's 1-on-1s (/botprivate BOT_ID on), or its owner
//     into just their own (/chatbots, off until they switch it on). Each person can switch
//     each bot off for their own 1-on-1s; it works only while both have it on.
//   - Of an owner's own bot, the partner sees whose it is, and how to switch it off.
//   - The bot gets only what is meant for it: messages starting with one of its commands
//     ("!gif cats"), and for its trigger words just the words found ("lol"), never the
//     message around them. It declares both with a { type: 'private_triggers' } frame.
//   - To the bot the chat looks like a room with a random id (dm_…, new for every match):
//     no names, no accounts. Its answer goes to both people.
//   - It may only answer: a few messages, within a few minutes of being spoken to.
//   - The chat counts as 18+ only when both people are adults with NSFW on (checked again
//     when the bot answers), so 18+ media is refused otherwise.
//
// Chats with someone on another server have no bots: the other server decides there.

import { getUser, saveMsgMap, saveMsgLink, getMsgMap, getMsgLink } from '../../lib/db.js';
import { esc } from '../../lib/utils.js';
import { t } from '../../config/locales.js';
import { nsfwAllowed } from '../../config/instance.js';
import { getBot, listBots, forgetBots } from './index.js';

export const REPLY_WINDOW_MS = 5 * 60 * 1000;
export const REPLIES_PER_MESSAGE = 5;
const MAX_WORDS = 500;
const MAX_WORD_LENGTH = 40;

export const isPrivateChatId = (id) => /^dm_[0-9a-f]{32}$/.test(String(id || ''));
const threadId = (a, b) => `1v1_${[a, b].sort().join('_')}`; // the relay's id for the pair (handlers/relay/transport.js)

// ============================================================
// Which bots, and who wants them
// ============================================================

/** Admins only: lets a bot answer in everyone's 1-on-1s (on), or not (off; its owner's own choice stays). */
export async function setBotPrivate(env, actor, botId, on) {
	if (!actor?.isAdmin) return { ok: false, error: 'not_owner' };
	const bot = (await listBots(env, { fresh: true })).get(String(botId));
	if (!bot || bot.kind === 'tg_group') return { ok: false, error: 'not_found' };
	await env.DB.prepare('UPDATE bots SET private_chats = ? WHERE user_id = ?').bind(on ? 1 : 0, String(botId)).run();
	if (!on) await env.DB.prepare('DELETE FROM bot_private_chats WHERE bot_id = ?').bind(String(botId)).run();
	forgetBots();
	return { ok: true, name: bot.name };
}

const owns = (userId, bot) => !!userId && bot.kind === 'external' && !!bot.owner_id && String(bot.owner_id) === String(userId);

/** May this bot be in a 1-on-1 of these people: an admin let it in, or one of them owns it and did. */
const mayJoin = (bot, userIds) => bot.kind !== 'tg_group' && (!!bot.private_chats || (!!bot.own_chats && userIds.some((id) => owns(id, bot))));

async function botsFor(env, userIds) {
	return [...(await listBots(env)).values()].filter((b) => mayJoin(b, userIds));
}

async function switchedOff(env, userIds) {
	const { results } = await env.DB.prepare(`SELECT user_id, bot_id FROM user_bots_off WHERE user_id IN (${userIds.map(() => '?').join(',')})`)
		.bind(...userIds.map(String))
		.all();
	return results || [];
}

/** The bots `user` can switch, each with their choice, and whether their partner has it off. */
export async function botChoices(env, user) {
	const partnerId = user.state === 'in_1v1' ? user.partnerId : null;
	// Their own bots are listed while off too: this is where they switch them on.
	const bots = [...(await listBots(env)).values()].filter((b) => mayJoin(b, [user.id, partnerId]) || owns(user.id, b));
	if (!bots.length) return [];
	const off = await switchedOff(env, partnerId ? [user.id, partnerId] : [user.id]);
	const isOff = (uid, bot) => off.some((r) => r.user_id === String(uid) && r.bot_id === String(bot.user_id));
	return bots.map((b) => ({
		id: String(b.user_id),
		name: b.name,
		on: mayJoin(b, [user.id, partnerId]) && !isOff(user.id, b),
		partnerOff: !!partnerId && isOff(partnerId, b),
		whose: b.private_chats ? null : owns(user.id, b) ? 'mine' : 'partner',
	}));
}

/** Switches one bot on or off for this person's 1-on-1s. */
export async function toggleBot(env, user, botId) {
	const bot = (await listBots(env, { fresh: true })).get(String(botId));
	if (!bot) return false;
	if (!bot.private_chats && owns(user.id, bot)) {
		const on = !bot.own_chats;
		await env.DB.prepare('UPDATE bots SET own_chats = ? WHERE user_id = ?').bind(on ? 1 : 0, String(botId)).run();
		if (on) await env.DB.prepare('DELETE FROM user_bots_off WHERE user_id = ? AND bot_id = ?').bind(user.id, String(botId)).run();
		else await env.DB.prepare('DELETE FROM bot_private_chats WHERE bot_id = ?').bind(String(botId)).run();
		forgetBots();
		return true;
	}
	if (!mayJoin(bot, [user.id, user.state === 'in_1v1' ? user.partnerId : null])) return false;
	const gone = await env.DB.prepare('DELETE FROM user_bots_off WHERE user_id = ? AND bot_id = ?').bind(user.id, String(botId)).run();
	if (!gone?.meta?.changes) {
		await env.DB.prepare('INSERT OR IGNORE INTO user_bots_off (user_id, bot_id, created_at) VALUES (?, ?, ?)').bind(user.id, String(botId), Date.now()).run();
	}
	return true;
}

/** The screen behind /chatbots and the chat card's 🤖 button. */
export async function botsMenu(env, user) {
	const lang = user.profile?.botLang || 'en';
	const choices = await botChoices(env, user);
	const lines = choices.map((c) => {
		const notes = [c.whose && t(lang, `cbot_whose_${c.whose}`), c.on && c.partnerOff && t(lang, 'cbot_partner_off')].filter(Boolean);
		return [`${c.on ? '✅' : '🚫'} <b>${esc(c.name)}</b>`, ...notes].join(' · ');
	});
	if (choices.some((c) => c.whose === 'mine')) lines.push('', t(lang, 'cbot_mine_hint'));
	const buttons = choices.map((c) => [{ text: `${c.on ? '✅' : '🚫'} ${c.name}`, callback_data: `cbot_t_${c.id}` }]);
	if (user.state === 'in_1v1') buttons.push([{ text: t(lang, 'btn_back'), callback_data: 'back_chat' }]);
	return { txt: `${t(lang, 'cbot_title')}\n\n${lines.length ? lines.join('\n') : t(lang, 'cbot_none')}`, buttons };
}

/** The chat card's button, or null when there are no bots for this chat. */
export async function botsButton(env, user, partnerId) {
	const { maybeStandIn } = await import('../federation/match.js');
	if (maybeStandIn(partnerId)) return null;
	const choices = await botChoices(env, user);
	if (!choices.length) return null;
	const lang = user.profile?.botLang || 'en';
	const on = choices.filter((c) => c.on && !c.partnerOff).map((c) => c.name);
	return { text: t(lang, 'btn_cbots', { bots: on.length ? on.join(', ').slice(0, 40) : t(lang, 'cbot_off') }), callback_data: 'cbot_menu' };
}

// ============================================================
// What a bot listens for
// ============================================================

const cleanList = (list) =>
	[...new Set((Array.isArray(list) ? list : []).filter((w) => typeof w === 'string').map((w) => w.trim().toLowerCase()))]
		.filter((w) => w && w.length <= MAX_WORD_LENGTH)
		.slice(0, MAX_WORDS);

/** A bot says which commands and words it wants from 1-on-1s. Without this it gets every "!command". */
export async function setTriggers(env, botId, frame) {
	const bot = await getBot(env, botId);
	if (!bot || bot.kind === 'tg_group') return { ok: false, error: 'bots_only' };
	const triggers = {
		commands: Array.isArray(frame.commands) ? cleanList(frame.commands.map((c) => String(c).replace(/^!/, ''))) : null,
		words: cleanList(frame.words),
		nsfw_words: cleanList(frame.nsfw_words),
	};
	await env.DB.prepare('UPDATE bots SET private_triggers = ? WHERE user_id = ?').bind(JSON.stringify(triggers), String(botId)).run();
	forgetBots();
	return { ok: true, commands: triggers.commands?.length ?? null, words: triggers.words.length + triggers.nsfw_words.length };
}

const matchers = new Map(); // triggers JSON + nsfw -> { commands, re }

function matcherFor(json, nsfw) {
	const key = `${nsfw ? 1 : 0}${json || ''}`;
	let m = matchers.get(key);
	if (!m) {
		let tr = {};
		try {
			tr = JSON.parse(json || '{}') || {};
		} catch {}
		const words = [...(tr.words || []), ...(nsfw ? tr.nsfw_words || [] : [])].sort((a, b) => b.length - a.length);
		const any = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
		m = {
			commands: tr.commands ? new Set(tr.commands) : null,
			re: any ? new RegExp(`(?<![\\p{L}\\p{N}_])(?:${any})(?![\\p{L}\\p{N}_])`, 'giu') : null,
		};
		if (matchers.size > 50) matchers.clear();
		matchers.set(key, m);
	}
	return m;
}

/** What this bot gets of a message: the whole command, only the trigger words in it, or null. */
export function partForBot(bot, text, nsfw) {
	const { commands, re } = matcherFor(bot.private_triggers, nsfw);
	const cmd = /^!([\p{L}\p{N}_]+)(?=\s|$)/u.exec(text);
	if (cmd && (!commands || commands.has(cmd[1].toLowerCase()))) return text;
	const found = re ? [...new Set((text.match(re) || []).map((w) => w.toLowerCase()))] : [];
	return found.length ? found.join(', ') : null;
}

// ============================================================
// People -> bot
// ============================================================

/** 18+ only when both are adults with NSFW on (and this server allows it). */
export function pairIsNsfw(a, b) {
	const ok = (u) => !!u?.profile?.nsfwEnabled && parseInt(u.profile.age, 10) >= 18;
	return nsfwAllowed() && ok(a) && ok(b);
}

/** The chat's id for this bot. It goes when either of them leaves the chat (saveUser), so the next match gets a new one. */
async function openChat(env, botId, a, b, now) {
	const [x, y] = [a.id, b.id].sort();
	const id = `dm_${crypto.randomUUID().replace(/-/g, '')}`;
	const row = await env.DB.prepare(
		`INSERT INTO bot_private_chats (id, bot_id, user_a, user_b, created_at, last_at, replies_left) VALUES (?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(bot_id, user_a, user_b) DO UPDATE SET
		   last_at = excluded.last_at, replies_left = excluded.replies_left
		 RETURNING id`,
	)
		.bind(id, String(botId), x, y, now, now, REPLIES_PER_MESSAGE)
		.first();
	return row.id;
}

/**
 * After a 1-on-1 message reached the partner: hands the bots their part of it.
 * @param gMsgId the relay's id of the message, so a bot's reply threads under it for both
 */
export async function offerToBots(env, user, partner, text, gMsgId, now = Date.now()) {
	if (!text) return 0;
	const bots = await botsFor(env, [user.id, partner.id]);
	if (!bots.length || (await getBot(env, user.id)) || (await getBot(env, partner.id))) return 0;
	const nsfw = pairIsNsfw(user, partner);
	let off = null;
	let told = 0;
	for (const bot of bots) {
		const botId = String(bot.user_id);
		const part = partForBot(bot, text, nsfw);
		if (!part) continue;
		off ||= new Set((await switchedOff(env, [user.id, partner.id])).map((r) => r.bot_id));
		if (off.has(botId)) continue;
		const account = await getUser(env, botId);
		const chatId = await openChat(env, botId, user, partner, now);
		const { callWebBotApi } = await import('../web/botapi.js');
		const res = await callWebBotApi(env, botId, 'sendMessage', {
			text: part,
			_meta: {
				kind: 'relay',
				scope: 'group', // a room to the bot: what works in rooms works here
				private: true,
				room_id: chatId,
				room_type: nsfw && account?.profile?.nsfwEnabled ? 'nsfw' : 'sfw',
				sender: { name: 'Someone' },
				text: part,
			},
		});
		const msgId = res?.result?.message_id;
		if (!msgId) continue;
		await saveMsgMap(env, chatId, botId, msgId, gMsgId);
		// Not kept for a bot that isn't connected: a late answer would make no sense anyway.
		const { forgetContent } = await import('../web/store.js');
		await forgetContent(env, botId, msgId);
		told++;
	}
	return told;
}

// ============================================================
// Bot -> both people
// ============================================================

/** The two people of a chat this bot may answer in right now, or null. */
async function livePair(env, botId, chatId, now) {
	const bot = await getBot(env, botId);
	if (!bot) return null;
	const row = await env.DB.prepare('SELECT * FROM bot_private_chats WHERE id = ? AND bot_id = ?').bind(String(chatId), String(botId)).first();
	if (!row || row.last_at < now - REPLY_WINDOW_MS || !mayJoin(bot, [row.user_a, row.user_b])) return null;
	const [a, b] = await Promise.all([getUser(env, row.user_a), getUser(env, row.user_b)]);
	const together = a?.state === 'in_1v1' && b?.state === 'in_1v1' && a.partnerId === b.id && b.partnerId === a.id;
	if (!together) return null; // that chat is over
	if ((await switchedOff(env, [a.id, b.id])).some((r) => r.bot_id === String(botId))) return null;
	return { bot, a, b };
}

/** May this bot send 18+ media to the chat now? */
export async function isNsfwChat(env, botId, chatId, now = Date.now()) {
	const pair = await livePair(env, botId, chatId, now);
	return !!pair && pairIsNsfw(pair.a, pair.b) && !!(await getUser(env, botId))?.profile?.nsfwEnabled;
}

/**
 * A bot's answer, to both people. Nothing of it is stored for the bot.
 * @param msg { text?, media?: { kind, url }, reply_to? } already checked (web/inbound.js)
 */
export async function sendFromBot(env, botId, chatId, msg, now = Date.now()) {
	botId = String(botId);
	const pair = await livePair(env, botId, chatId, now);
	if (!pair) return { ok: false, error: 'chat_closed' };
	const { isUserBanned, getJailSentence } = await import('../../lib/db.js');
	if ((await isUserBanned(env, botId)) || (await getJailSentence(env, botId))) return { ok: false, error: 'not_allowed' };
	const slot = await env.DB.prepare('UPDATE bot_private_chats SET replies_left = replies_left - 1 WHERE id = ? AND bot_id = ? AND replies_left > 0')
		.bind(String(chatId), botId)
		.run();
	if (!slot?.meta?.changes) return { ok: false, error: 'too_many_replies' };

	const { a, b, bot } = pair;
	const nsfw = pairIsNsfw(a, b);
	const thread = threadId(a.id, b.id);
	const gMsgId = `gmsg_${now}_${crypto.randomUUID().slice(0, 8)}`;
	const answered = msg.reply_to ? await getMsgMap(env, String(chatId), botId, Number(msg.reply_to)) : null;
	const { sendContent } = await import('../../handlers/relay/transport.js');
	const content = msg.media ? { kind: msg.media.kind, ref: msg.media.url, emoji: msg.media.emoji } : { kind: 'text' };

	await Promise.allSettled(
		[a, b].map(async (person) => {
			const lang = person.profile?.botLang || 'en';
			// A member's own bot, not one the admin chose: their partner is told so, and how to switch it off.
			const theirs = !bot.private_chats && !owns(person.id, bot);
			const header = `🤖 <b>${esc(bot.name)}</b>${theirs ? ` <i>(${t(lang, 'cbot_header_partner')})</i>` : ''}: `;
			const local = answered ? await getMsgLink(env, thread, answered, person.id) : null;
			const res = await sendContent(env, person.id, { caption: msg.text }, content, {
				header,
				textHtml: esc(msg.text || ''),
				replyId: local ? Number(local) : undefined,
				spoiler: nsfw || undefined,
				lang,
				meta: { kind: 'relay', scope: '1v1', sender: { name: `🤖 ${bot.name}` }, text: msg.text || undefined },
			});
			const id = res?.result?.message_id;
			if (!id) return;
			// So either of them can reply to what the bot said.
			await saveMsgLink(env, thread, gMsgId, person.id, id);
			await saveMsgMap(env, thread, person.id, id, gMsgId);
			if (res.result._mirror) await saveMsgMap(env, thread, person.id, res.result._mirror.message_id, gMsgId);
		}),
	);
	return { ok: true };
}
