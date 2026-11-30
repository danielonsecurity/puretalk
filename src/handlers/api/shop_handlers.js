// src/handlers/api/shop_handlers.js
//
// The shop for the web app's Shop page: the same catalog and coin purchases as
// Telegram (src/core/shop.js). Stars purchases are Telegram-only for now; the
// web shows how to get them (ask the admin) instead.
//
//   GET  /api/shop                 { coins, isPremium, sections }
//   POST /api/shop/buy             { item, option? }  coins only
//   POST /api/shop/tip             { to: <public id from a card>, amount }

import { getSessionUser } from './permissions.js';

const json = (data, status = 200) => Response.json(data, { status });
const err = (status, error, message) => json({ error, message }, status);

export async function handleShopApi(request, env, path, method) {
	const user = await getSessionUser(request, env);
	if (!user) return err(401, 'Unauthorized', 'Log in first.');
	const shop = await import('../../core/shop.js');
	const lang = user.profile?.botLang || 'en';

	if (path === '/api/shop' && method === 'GET') {
		const c = await shop.catalog(env, user, lang);
		return json({ ...c, starsOnWeb: false, contact: env.ADMIN_CONTACT || null });
	}
	if (path === '/api/shop/buy' && method === 'POST') {
		const body = await request.json().catch(() => ({}));
		const item = String(body.item || '');
		if (item.startsWith('stars_')) return err(402, 'stars_on_telegram', 'Paying with Stars or cards isn’t on the web yet. Contact the admin to buy it, or buy it in the Telegram bot.');
		const r = await shop.buy(env, user, item, { option: body.option });
		if (!r.ok) return err(r.error === 'coins' ? 402 : 400, r.error, r.message);
		return json({ message: r.message, coins: r.coins });
	}
	if (path === '/api/shop/tip' && method === 'POST') {
		const body = await request.json().catch(() => ({}));
		const { resolveIdentity } = await import('../../lib/db.js');
		const to = await resolveIdentity(env, String(body.to || ''));
		if (!to) return err(404, 'not_found', 'Person not found.');
		const { tip } = await import('../../core/wallet.js');
		const r = await tip(env, user, to, body.amount);
		if (!r.ok) return err(r.error === 'coins' ? 402 : 400, r.error, r.message);
		return json({ sent: r.sent, received: r.received, coins: user.wallet.coins });
	}
	return err(404, 'Not Found');
}
