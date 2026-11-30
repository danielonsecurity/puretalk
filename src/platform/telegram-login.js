// src/platform/telegram-login.js
//
// "Log in with Telegram" through the bot itself, so a new server works without
// BotFather's /setdomain (the Telegram Login Widget needs it and otherwise says
// "Bot domain invalid"). The web asks for a code, opens t.me/<bot>?start=tglogin_<code>,
// the person taps Start, and the web page (polling) gets its session.
//
// A "link" code attaches Telegram to the web account that asked for it (setup
// wizard, profile): the fresh profile /start just made for that Telegram account
// is folded into the web account, so it's one account on both.
//
//   POST /api/auth/telegram/start  { link?: true }  -> { code, url, expires_in }
//   POST /api/auth/telegram/poll   { code }         -> { status: pending|refused } | { status: approved, session_id, user_id } | { status: linked }

const TTL_MS = 10 * 60 * 1000;
// A Telegram profile younger than this, with no profile set up, is a fresh one /start just made.
const FRESH_MS = 30 * 60 * 1000;

const json = (data, status = 200) => Response.json(data, { status });

export async function handleTelegramLoginApi(request, env, path) {
	if (request.method !== 'POST') return json({ error: 'not_found' }, 404);
	const body = await request.json().catch(() => ({}));
	const now = Date.now();
	await env.DB.prepare('DELETE FROM tg_logins WHERE expires_at < ?').bind(now - TTL_MS).run().catch(() => {});

	if (path === '/api/auth/telegram/start') {
		if (env.BOT_TOKEN && !env.BOT_USERNAME) {
			// Not configured: ask Telegram once (the token is enough).
			const me = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/getMe`)
				.then((r) => r.json())
				.catch(() => null);
			if (me?.result?.username) env.BOT_USERNAME = me.result.username;
		}
		if (!env.BOT_TOKEN || !env.BOT_USERNAME) return json({ error: 'no_bot', message: 'This server has no Telegram bot yet.' }, 400);
		let webUserId = null;
		if (body.link) {
			const { getSessionUser } = await import('../handlers/api/permissions.js');
			const me = await getSessionUser(request, env);
			if (!me) return json({ error: 'Unauthorized', message: 'Log in first.' }, 401);
			webUserId = me.id;
		}
		const code = crypto.randomUUID().replace(/-/g, '').slice(0, 24);
		await env.DB.prepare('INSERT INTO tg_logins (code, kind, web_user_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
			.bind(code, webUserId ? 'link' : 'login', webUserId, now, now + TTL_MS)
			.run();
		const { telegramStartLink } = await import('../lib/links.js');
		return json({ code, url: telegramStartLink(`tglogin_${code}`, env), expires_in: TTL_MS / 1000 });
	}

	if (path === '/api/auth/telegram/poll') {
		const row = await env.DB.prepare('SELECT * FROM tg_logins WHERE code = ?').bind(String(body.code || '')).first();
		if (!row || row.expires_at < now) return json({ status: 'expired' });
		if (row.status === 'approved' && row.kind === 'login') {
			// Hand out the session once.
			const claim = await env.DB.prepare("UPDATE tg_logins SET status = 'done' WHERE code = ? AND status = 'approved'").bind(row.code).run();
			if (!claim.meta?.changes) return json({ status: 'expired' });
			const { createSession } = await import('../handlers/api/auth_handlers.js');
			return json({ status: 'approved', session_id: await createSession(env, row.user_id, request), user_id: row.user_id });
		}
		if (row.status === 'linked') return json({ status: 'linked' });
		if (row.status === 'done') return json({ status: 'expired' });
		if (row.status === 'refused') return json({ status: 'refused', message: row.message });
		return json({ status: 'pending' });
	}
	return json({ error: 'not_found' }, 404);
}

/**
 * /start tglogin_<code> in the bot. `user` is the Telegram account the bot just
 * loaded (maybe fresh). Returns { text, userId } for the reply, userId being the
 * account that now owns this Telegram id.
 */
export async function confirmFromBot(env, user, tgId, code, now = Date.now()) {
	const row = await env.DB.prepare('SELECT * FROM tg_logins WHERE code = ?').bind(String(code)).first();
	if (!row || row.expires_at < now || row.status !== 'pending') return { text: '⌛ This login link has expired. Start again from the web page.', userId: user.id };

	if (row.kind === 'login') {
		await env.DB.prepare("UPDATE tg_logins SET status = 'approved', user_id = ? WHERE code = ?").bind(user.id, row.code).run();
		return { text: '✅ <b>You are logged in on the web.</b> Go back to your browser.', userId: user.id };
	}

	// Link: attach this Telegram account to the web account that asked.
	const webId = row.web_user_id;
	if (user.id === webId) {
		await env.DB.prepare("UPDATE tg_logins SET status = 'linked', user_id = ? WHERE code = ?").bind(webId, row.code).run();
		return { text: '✅ This Telegram account is already linked to your web account.', userId: webId };
	}
	const other = await env.DB.prepare('SELECT telegram_id FROM identities WHERE id = ?').bind(webId).first();
	if (other?.telegram_id && other.telegram_id !== String(tgId)) {
		await refuse(env, row.code, 'Your web account is already linked to another Telegram account.');
		return { text: '❌ Your web account is already linked to another Telegram account.', userId: user.id };
	}
	const fresh = !user.profile?.setupCompleted && now - (user.createdAt || 0) < FRESH_MS;
	if (!fresh) {
		const msg = 'This Telegram account already has its own PureTalk profile, so it can’t be merged. Use “Log in with Telegram” on the web to use that profile there.';
		await refuse(env, row.code, msg);
		return { text: `❌ ${msg}`, userId: user.id };
	}

	// Fold the fresh Telegram profile into the web account.
	const freshId = (await env.DB.prepare('SELECT id FROM identities WHERE telegram_id = ?').bind(String(tgId)).first())?.id || user.id;
	await env.DB.batch([
		env.DB.prepare('DELETE FROM identities WHERE telegram_id = ? OR id = ?').bind(String(tgId), freshId),
		env.DB.prepare('DELETE FROM users WHERE id = ? OR telegram_id = ?').bind(freshId, String(tgId)),
		env.DB.prepare('DELETE FROM room_members WHERE user_id = ?').bind(freshId),
	]);
	const has = await env.DB.prepare('SELECT 1 FROM identities WHERE id = ?').bind(webId).first();
	if (has) await env.DB.prepare('UPDATE identities SET telegram_id = ? WHERE id = ?').bind(String(tgId), webId).run();
	else await env.DB.prepare('INSERT INTO identities (id, telegram_id, created_at) VALUES (?, ?, ?)').bind(webId, String(tgId), now).run();
	await env.DB.prepare('UPDATE users SET telegram_id = ? WHERE id = ?').bind(String(tgId), webId).run().catch(() => {});
	const { forgetRecipient } = await import('./recipients.js');
	for (const id of [String(tgId), user.id, webId]) forgetRecipient(id);
	await env.DB.prepare("UPDATE tg_logins SET status = 'linked', user_id = ? WHERE code = ?").bind(webId, row.code).run();
	return { text: '✅ <b>Linked!</b> This Telegram account and your web account are now one: same profile, coins and admin rights on both.', userId: webId };
}

async function refuse(env, code, message) {
	await env.DB.prepare("UPDATE tg_logins SET status = 'refused', message = ? WHERE code = ?").bind(message, code).run();
}
