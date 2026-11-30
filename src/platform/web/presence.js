// src/platform/web/presence.js
//
// What happens when a web user closes their last tab and doesn't come back
// within the grace period. Telegram users never "disconnect", but an abandoned
// browser tab would otherwise leave a partner talking to nobody.

export async function onWebUserGone(env, userId) {
	const { getVisit, suspendLink } = await import('../federation/home.js');
	if (await getVisit(env, userId)) return suspendLink(userId);
	const { getUser } = await import('../../lib/db.js');
	const user = await getUser(env, userId);
	if (!user || user.activeTransport === 'telegram') return;
	// Also on Telegram: they still get every message there, so keep the chat going.
	const tg = await env.DB.prepare('SELECT telegram_id FROM identities WHERE id = ?').bind(userId).first().catch(() => null);
	if (tg?.telegram_id && env.MIRROR_DELIVERY !== 'off') return;

	if (user.state === 'in_1v1' && user.partnerId) {
		const { handleMatchingCallbacks } = await import('../../handlers/callbacks/chat/matching.js');
		await handleMatchingCallbacks({
			env,
			user,
			data: 'confirm_stop_yes',
			chatId: user.id,
			token: env.BOT_TOKEN,
			msgId: 0,
			cb: { id: '0' },
			ctx: { waitUntil: (p) => p },
		});
	} else if (user.state === 'searching') {
		const { dequeue } = await import('../../core/matching.js');
		await dequeue(env, user.id);
	}
	// Lounge membership is kept, matching Telegram; the inactivity sweeper removes idle members.
}
