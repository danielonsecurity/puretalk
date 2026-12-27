// src/handlers/api/setup.js
//
// The instance setup wizard (admin only), under /api/admin/setup:
//   GET                     settings, the room catalog, Telegram status
//   POST                    { nsfw?, rooms?, custom?, setupDone?, brand?, matching? }
//   POST   /logo            { data }    the server's logo (base64 PNG, JPEG or WebP)
//   DELETE /logo
//   POST   /invite                      a new invite link; the old one stops working
//   POST   /telegram        { token }   connect a bot: check it, set its webhook,
//                                       commands and description
//   DELETE /telegram                    disconnect it again
// A bot configured in the environment (BOT_TOKEN) is shown but can't be changed here.

import { brand, brandName, cleanBrand, removeLogo, saveLogo } from '../../config/brand.js';
import { inviteOnly, newCode } from '../../config/signups.js';
import { matchingRules } from '../../platform/federation/network.js';
import { instanceSettings, saveInstanceSettings, roomCatalog, customRoomId, ensureInstanceSettings } from '../../config/instance.js';

const json = (data, status = 200) => Response.json(data, { status });
const MAX_CUSTOM = 50;

const COMMANDS = [
	['start', 'Main menu'],
	['next', 'Find a new chat partner'],
	['menu', 'Show the menu'],
	['profile', 'Your profile and settings'],
	['who', "Who's in this room"],
	['where', 'Where am I?'],
	['tag', 'Tag someone in the room'],
	['games', 'Games'],
	['rules', 'Community rules'],
	['report', 'Report someone'],
	['help', 'Help'],
];

function telegramStatus(env) {
	const s = instanceSettings();
	if (env._envBotToken) return { source: 'env', username: env.BOT_USERNAME || null, mode: env.TELEGRAM_MODE || 'polling' };
	if (s.telegram?.token) return { source: 'web', username: s.telegram.username, mode: 'webhook' };
	return { source: null, username: null, mode: 'off' };
}

function view(env) {
	const s = instanceSettings();
	const base = String(env.PUBLIC_BASE_URL || '');
	return {
		settings: { setupDone: !!s.setupDone, nsfw: s.nsfw !== false, rooms: Array.isArray(s.rooms) ? s.rooms : null, custom: s.custom || [], welcomeBot: s.welcomeBot !== false, matching: matchingRules(), signups: inviteOnly(env) ? 'invite' : 'open' },
		// Whoever has this link can make an account while sign-ups are invite-only.
		invite: inviteOnly(env) && s.inviteCode ? { web: `${String(env.WEBAPP_URL || base).replace(/\/$/, '')}/#invite=${s.inviteCode}`, telegram: env.BOT_USERNAME ? `https://t.me/${env.BOT_USERNAME}?start=invite_${s.inviteCode}` : null } : null,
		// What was typed in (null: the default is used), and how it looks now.
		brand: { name: s.brand?.name || null, tagline: s.brand?.tagline || null, welcome: s.brand?.welcome || null, color: s.brand?.color || null, topic: s.brand?.topic || null, languages: s.brand?.languages || [], logo: brand(env).logo },
		// GIF search: whether a key is set, and where from (the key itself never leaves the server).
		gifs: { source: env.GIPHY_API_KEY ? 'env' : s.giphyKey ? 'web' : null },
		catalog: roomCatalog(),
		telegram: telegramStatus(env),
		publicUrl: base,
		webhookPossible: base.startsWith('https://'),
	};
}

async function botApi(token, method, params = {}) {
	try {
		const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(params),
		});
		return await res.json();
	} catch (e) {
		// Never let the token (part of the URL) reach logs or the browser.
		return { ok: false, description: `Telegram is unreachable (${e?.name || 'network error'})` };
	}
}

function randomHex(bytes = 32) {
	return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function connectTelegram(env, token) {
	token = String(token || '').trim();
	if (!/^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(token)) return json({ error: 'bad_token', message: 'That is not a bot token. It looks like 123456789:AA... and comes from @BotFather.' }, 400);
	if (env._envBotToken) return json({ error: 'env_bot', message: 'A bot is set in the server configuration (BOT_TOKEN); change it there.' }, 409);
	const base = String(env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
	if (!base.startsWith('https://')) {
		return json({ error: 'no_https', message: `Telegram needs a public https:// address to deliver messages; PUBLIC_BASE_URL is ${base || 'not set'}.` }, 400);
	}

	const me = await botApi(token, 'getMe');
	if (!me.ok) return json({ error: 'telegram', message: me.description || 'Telegram refused this token.' }, 400);
	const secret = randomHex();
	const hook = await botApi(token, 'setWebhook', {
		url: `${base}/api/telegram`, // under /api, so it reaches the server behind any proxy or Cloudflare route
		secret_token: secret,
		drop_pending_updates: true,
		allowed_updates: ['message', 'edited_message', 'callback_query', 'pre_checkout_query', 'my_chat_member', 'inline_query', 'message_reaction'],
	});
	if (!hook.ok) return json({ error: 'telegram', message: `Telegram didn't accept the webhook: ${hook.description}` }, 400);

	// Nice to have; the bot works without them.
	await botApi(token, 'setMyCommands', { commands: COMMANDS.map(([command, description]) => ({ command, description })) });
	await describeBot(env, token, base);

	await saveInstanceSettings(env, { telegram: { token, username: me.result.username, secret, connectedAt: Date.now() } });
	return json({ ok: true, ...view(env) });
}

/** The bot's texts on Telegram, with the server's name. */
async function describeBot(env, token, base) {
	const { tagline, custom } = brand(env);
	const where = custom ? brandName() : new URL(base).host;
	await botApi(token, 'setMyShortDescription', { short_description: (tagline || `Anonymous chat on ${where}: meet people 1-on-1 or in rooms.`).slice(0, 120) });
	await botApi(token, 'setMyDescription', {
		description: `Anonymous chat on ${where}. Meet new people 1-on-1 or in group rooms, play games, and chat from Telegram or the web (${base}). Press Start to begin.`,
	});
}

async function disconnectTelegram(env) {
	const tg = instanceSettings().telegram;
	if (env._envBotToken) return json({ error: 'env_bot', message: 'This bot is set in the server configuration (BOT_TOKEN).' }, 409);
	if (tg?.token) await botApi(tg.token, 'deleteWebhook', {});
	await saveInstanceSettings(env, { telegram: null });
	return json({ ok: true, ...view(env) });
}

function cleanCustom(list, nsfw) {
	if (!Array.isArray(list)) return undefined;
	const out = [];
	for (const r of list.slice(0, MAX_CUSTOM)) {
		const name = String(r?.name || '')
			.replace(/<[^>]*>?/g, '')
			.replace(/[{}]/g, '')
			.trim()
			.slice(0, 40);
		if (!name) continue;
		const type = r?.type === 'nsfw' && nsfw ? 'nsfw' : 'sfw';
		// Keep ids of existing rooms (their members and history refer to them).
		const id = typeof r.id === 'string' && /^custom_[a-z0-9_]+_(sfw|nsfw)$/.test(r.id) && r.id.endsWith(`_${type}`) ? r.id : customRoomId(name, type);
		out.push({ id, name, type });
	}
	return out;
}

export async function handleSetupApi(request, env, { role, sub, method, body }) {
	if (role !== 'admin') return json({ error: 'admin_only' }, 403);
	await ensureInstanceSettings(env, { force: true });
	if (inviteOnly(env) && !instanceSettings().inviteCode) await saveInstanceSettings(env, { inviteCode: newCode() });

	if (sub === 'telegram') {
		if (method === 'POST') return connectTelegram(env, body.token);
		if (method === 'DELETE') return disconnectTelegram(env);
	}
	if (sub === 'logo' && (method === 'POST' || method === 'DELETE')) {
		let logoVersion = null;
		if (method === 'DELETE') await removeLogo(env);
		else {
			try {
				logoVersion = await saveLogo(env, body.data);
			} catch (e) {
				if (!e?.error) throw e;
				return json(e, 400);
			}
		}
		await saveInstanceSettings(env, { brand: { ...(instanceSettings().brand || {}), logoVersion } });
		return json({ ok: true, ...view(env) });
	}
	if (sub === 'invite' && method === 'POST') {
		await saveInstanceSettings(env, { inviteCode: newCode() });
		return json({ ok: true, ...view(env) });
	}
	if (!sub && method === 'GET') return json(view(env));
	if (!sub && method === 'POST') {
		const patch = {};
		if (typeof body.nsfw === 'boolean') patch.nsfw = body.nsfw;
		const nsfw = patch.nsfw ?? instanceSettings().nsfw !== false;
		if (body.rooms === null) patch.rooms = null;
		else if (Array.isArray(body.rooms)) {
			const known = new Set(roomCatalog().map((r) => r.id));
			patch.rooms = body.rooms.filter((id) => known.has(id));
		}
		const custom = cleanCustom(body.custom, nsfw);
		if (custom) patch.custom = custom;
		if (typeof body.setupDone === 'boolean') patch.setupDone = body.setupDone;
		if (body.signups === 'open' || body.signups === 'invite') {
			patch.signups = body.signups;
			if (body.signups === 'invite' && !instanceSettings().inviteCode) patch.inviteCode = newCode();
		}
		if (typeof body.welcomeBot === 'boolean') patch.welcomeBot = body.welcomeBot;
		if (typeof body.giphyKey === 'string') {
			const key = body.giphyKey.trim();
			if (key && !/^[A-Za-z0-9]{20,64}$/.test(key)) return json({ error: 'bad_key', message: 'That doesn’t look like a Giphy API key.' }, 400);
			if (key) {
				const probe = await fetch(`https://api.giphy.com/v1/gifs/trending?api_key=${encodeURIComponent(key)}&limit=1`).catch(() => null);
				if (!probe?.ok) return json({ error: 'bad_key', message: 'Giphy refused that key. Check it at developers.giphy.com.' }, 400);
			}
			patch.giphyKey = key || null;
		}
		if (body.brand && typeof body.brand === 'object') {
			try {
				patch.brand = { ...(instanceSettings().brand || {}), ...cleanBrand(body.brand) };
			} catch (e) {
				if (!e?.error) throw e;
				return json(e, 400);
			}
		}
		if (body.matching && typeof body.matching === 'object') {
			const m = body.matching;
			patch.matching = {
				network: ['now', 'wait', 'off'].includes(m.network) ? m.network : matchingRules().network,
				languages: Array.isArray(m.languages) ? cleanBrand({ languages: m.languages }).languages : matchingRules().languages,
			};
		}
		await saveInstanceSettings(env, patch);
		const base = String(env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
		const token = instanceSettings().telegram?.token;
		if (patch.brand && token && !env._envBotToken && base) await describeBot(env, token, base);
		return json({ ok: true, ...view(env) });
	}
	return json({ error: 'not_found' }, 404);
}
