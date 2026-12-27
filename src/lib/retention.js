// src/lib/retention.js
//
// PureTalk is ephemeral: the server keeps what it needs to deliver messages and
// nothing longer. Runs every minute from the cron, in small batches.
//
//   message_maps / message_links  48 h   (reply threading, report-by-reply)
//   room_messages                  1 h    (legacy web polling; unused by current code)
//   web_messages                  24 h    (person-to-person messages are dropped as soon as delivered)
//   bot_private_chats             48 h   after a bot was last spoken to in that 1-on-1
//   cooldowns, user_sessions      when expired
//   blurred circles (kv_store)    48 h    (video ids of circles re-sent blurred to Telegram)
//   user_transactions             90 d    (who a coin went to or came from: 30 d)
//   fed_msg_map                   when the visit ends
//   fed_outbox                    10 min  (messages another server hasn't taken yet)
//   fed_seen                      when expired (10 min to 1 h)

export const MAP_RETENTION_MS = 48 * 60 * 60 * 1000;
const BATCH = 20000;

async function run(env, sql, ...args) {
	try {
		const r = await env.DB.prepare(sql).bind(...args).run();
		return r?.meta?.changes || 0;
	} catch (e) {
		console.error('[RETENTION]', sql.slice(0, 60), e?.message || e);
		return 0;
	}
}

/**
 * Photos and videos web users sent are only needed while their messages are
 * (web messages: 24 h). Uploads older than MEDIA_RETENTION_HOURS (default 48)
 * are deleted once an hour, so the bucket (R2, or the media folder) stays near
 * empty. An S3 store without a bucket binding: set a lifecycle rule there instead.
 */
export async function purgeOldMedia(env, now = Date.now()) {
	const bucket = env.MEDIA_BUCKET;
	if (!bucket?.list || !bucket?.delete) return 0;
	const due = await env.DB.prepare("SELECT 1 FROM cooldowns WHERE key = 'sys:media_purge' AND expires_at > ?").bind(now).first().catch(() => null);
	if (due) return 0;
	await env.DB.prepare("INSERT OR REPLACE INTO cooldowns (key, expires_at) VALUES ('sys:media_purge', ?)").bind(now + 60 * 60 * 1000).run();
	const keepMs = (Number(env.MEDIA_RETENTION_HOURS) || 48) * 60 * 60 * 1000;
	let removed = 0;
	let cursor;
	for (let page = 0; page < 20; page++) {
		const res = await bucket.list({ limit: 1000, cursor });
		const old = (res.objects || []).filter((o) => o.uploaded && now - new Date(o.uploaded).getTime() > keepMs).map((o) => o.key);
		for (let i = 0; i < old.length; i += 1000) await bucket.delete(old.slice(i, i + 1000));
		removed += old.length;
		if (!res.truncated) break;
		cursor = res.cursor;
	}
	if (removed) console.log(`[RETENTION] deleted ${removed} uploaded media file(s) older than ${keepMs / 3600000} h`);
	return removed;
}

export async function purgeEphemeral(env, now = Date.now()) {
	const out = {};
	const cut = now - MAP_RETENTION_MS;
	await run(env, 'DELETE FROM fed_seen WHERE expires_at < ?', now);
	await run(env, 'DELETE FROM fed_friend_requests WHERE created_at < ?', now - 14 * 24 * 3600 * 1000);
	await run(env, 'DELETE FROM fed_outbox WHERE created_at < ?', now - 20 * 60 * 1000);
	for (const table of ['message_maps', 'message_links']) {
		let n = 0;
		// Global ids embed their creation time: gmsg_<ms>_..., game_q_<ms>_...
		for (const prefix of ['gmsg_', 'game_q_']) {
			n += await run(
				env,
				`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE global_id LIKE ? AND global_id < ? LIMIT ${BATCH})`,
				`${prefix}%`,
				`${prefix}${cut}`,
			);
		}
		out[table] = n;
	}
	out.room_messages = await run(env, 'DELETE FROM room_messages WHERE created_at < ?', now - 60 * 60 * 1000);
	out.cooldowns = await run(env, 'DELETE FROM cooldowns WHERE expires_at < ?', now);
	// Ids of circles re-sent blurred to Telegram (handlers/relay/transport.js): only needed while the chat is.
	out.blurred_circles = await run(env, "DELETE FROM kv_store WHERE key LIKE 'spoiler_video:%' AND updated_at < ?", now - 2 * 24 * 3600 * 1000);
	out.bot_senders = await run(env, `DELETE FROM bot_senders WHERE rowid IN (SELECT rowid FROM bot_senders WHERE created_at < ? LIMIT ${BATCH})`, now - 2 * 24 * 3600 * 1000);
	// Which pair a bot's 1-on-1 id stands for (platform/bots/private.js).
	out.bot_private_chats = await run(env, 'DELETE FROM bot_private_chats WHERE last_at < ?', now - 2 * 24 * 3600 * 1000);
	out.coin_requests = await run(env, "UPDATE coin_requests SET status = 'expired' WHERE status = 'pending' AND created_at < ?", now - 10 * 60 * 1000);
	const day = 24 * 3600 * 1000;
	await (await import('./db/economy.js')).ensureEconTables(env.DB);
	await run(env, `UPDATE user_transactions SET target_id = NULL WHERE rowid IN (SELECT rowid FROM user_transactions WHERE created_at < ? AND target_id IS NOT NULL LIMIT ${BATCH})`, now - 30 * day);
	out.user_transactions = await run(env, `DELETE FROM user_transactions WHERE rowid IN (SELECT rowid FROM user_transactions WHERE created_at < ? LIMIT ${BATCH})`, now - 90 * day);
	out.user_sessions = await run(env, 'DELETE FROM user_sessions WHERE expires_at < ?', now);
	out.mirror_map = await run(env, `DELETE FROM mirror_map WHERE rowid IN (SELECT rowid FROM mirror_map WHERE created_at < ? LIMIT ${BATCH})`, cut);
	out.fed_msg_map = await run(env, 'DELETE FROM fed_msg_map WHERE user_id NOT IN (SELECT user_id FROM fed_visits)');
	out.media = await purgeOldMedia(env, now).catch((e) => (console.error('[RETENTION] media', e?.message || e), 0));
	const { purgeOldWebMessages } = await import('../platform/web/store.js');
	await purgeOldWebMessages(env).catch((e) => console.error('[RETENTION] web_messages', e));
	return out;
}
