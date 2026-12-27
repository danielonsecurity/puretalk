// src/core/delete-account.js
//
// "Delete my account": everything about a person goes, at once and for good. What others
// see of them (friend lists, chats, posts) goes too; other people's things stay, without them.
// Messages and media already sent expire by themselves within 48 hours (lib/retention.js).
//
// Every table that names a person is listed here; test/delete-account.test.js searches the
// whole database afterwards, so a new table that isn't listed fails there.

import { getUser } from '../lib/db.js';

// Rows that go, by the columns that may name the person.
const ROWS = {
	blackjack_games: ['user_id'],
	blackjack_players: ['user_id'],
	blocks: ['user_id', 'blocked_id'],
	bot_private_chats: ['user_a', 'user_b'],
	bot_senders: ['user_id'],
	club_activity: ['user_id'],
	club_employees: ['user_id'],
	club_memberships: ['user_id'],
	club_messages_count: ['user_id'],
	club_trials: ['user_id'],
	coin_requests: ['user_id'],
	device_logins: ['user_id'],
	email_verifications: ['user_id'],
	event_rsvps: ['user_id'],
	fed_friend_requests: ['user_id'],
	fed_msg_map: ['user_id'],
	fed_partners: ['user_id', 'local_partner_id'],
	fed_tickets: ['local_user_id'],
	fed_visits: ['user_id'],
	friend_chat_requests: ['from_id', 'to_id'],
	friend_contacts: ['user_id', 'friend_id'],
	friendships: ['user_id', 'friend_id'],
	greet_cards: ['user_id'],
	greet_requests: ['searcher_id'],
	group_skips: ['user_id'],
	inbox_messages: ['user_id', 'from_id'],
	jail_sentences: ['user_id'],
	jail_votes: ['target_id', 'voter_id'],
	masquerade_players: ['user_id', 'mock_user_id'],
	masquerade_votes: ['voter_id', 'guessed_user_id'],
	match_skips: ['user_id', 'skipped_id'],
	match_waits: ['user_id'],
	message_links: ['user_id'],
	message_maps: ['user_id'],
	mirror_map: ['user_id'],
	party_bans: ['user_id'],
	party_mutes: ['user_id'],
	party_rsvps: ['user_id'],
	password_resets: ['user_id'],
	pending_gifts: ['user_id', 'target_id'],
	poke_cooldowns: ['sender_id', 'target_id'],
	poker_players: ['user_id'],
	poll_messages: ['user_id'],
	poll_votes: ['user_id'],
	rating_cooldowns: ['voter_id', 'target_id'],
	room_members: ['user_id'],
	room_messages: ['sender_id'],
	shoutouts: ['uid', 'tid'],
	support_tickets: ['user_id'],
	tg_group_activity: ['user_id'],
	tg_group_bans: ['user_id'],
	tg_group_posts: ['sender_id'],
	tg_logins: ['web_user_id', 'user_id'],
	user_bets: ['user_id'],
	user_bots_off: ['user_id'],
	user_boundaries: ['user_id'],
	user_gifts: ['user_id'],
	user_interests: ['user_id'],
	user_languages: ['user_id'],
	user_no_trans: ['user_id', 'target_id'],
	user_reports: ['target_id', 'reporter_id'],
	user_sessions: ['user_id'],
	user_titles: ['user_id'],
	user_transactions: ['user_id'],
	web_chats: ['user_id'],
	web_messages: ['user_id'],
	werewolf_actions: ['voter_id', 'target_id'],
	werewolf_players: ['user_id'],
	whispers: ['uid'],
};
// Other people's rows that only mention them: the mention goes.
const MENTIONS = [
	['admin_audit', 'actor_id'],
	['banned_users', 'banned_by'],
	['bet_events', 'creator_id'],
	['blackjack_tables', 'host_id'],
	['events', 'prize_winner'],
	['greet_requests', 'taken_by'],
	['masquerade_games', 'host_id'],
	['masquerade_games', 'current_target_id'],
	['poker_tables', 'host_id'],
	['poker_tables', 'turn_user_id'],
	['polls', 'creator_id'],
	['rooms', 'host_id'],
	['rooms', 'last_victim_id'],
	['room_game_states', 'last_victim_id'],
	['tg_groups', 'connected_by'],
	['tg_group_bots', 'added_by'],
	['user_transactions', 'target_id'],
	['users', 'last_partner'],
	['users', 'partner_id'],
	['users', 'referred_by'],
	['werewolf_games', 'host_id'],
];
const CLUB_TABLES = ['club_employees', 'club_memberships', 'club_messages_count', 'club_activity', 'club_rewards', 'club_trials'];

/** Every row and mention of someone, by all the ids they are known by. */
async function erase(run, names) {
	const marks = names.map(() => '?').join(',');
	for (const [table, columns] of Object.entries(ROWS)) {
		await run(`DELETE FROM ${table} WHERE ${columns.map((c) => `${c} IN (${marks})`).join(' OR ')}`, ...columns.flatMap(() => names));
	}
	await run(`UPDATE admin_audit SET target_id = '', details = NULL WHERE target_id IN (${marks})`, ...names);
	for (const [table, column] of MENTIONS) await run(`UPDATE ${table} SET ${column} = '' WHERE ${column} IN (${marks})`, ...names);
	for (const n of names) {
		await run("UPDATE user_transactions SET type = 'referral_reward' WHERE type = ?", `referral_reward_${n}`);
		for (const table of ['cooldowns', 'kv_store', 'rate_limits', 'rate_counts']) await run(`DELETE FROM ${table} WHERE instr(key, ?) > 0`, n);
	}
}

/** Why this account can't delete itself, or null. */
export async function deletionProblem(env, userId) {
	const row = await env.DB.prepare('SELECT is_admin FROM users WHERE id = ?').bind(userId).first();
	if (!row) return 'gone';
	const has = async (sql) => !!(await env.DB.prepare(sql).bind(userId).first().catch(() => null));
	if (await has('SELECT 1 FROM bots WHERE user_id = ?')) return 'is_bot'; // its owner deletes it
	if (await has('SELECT 1 FROM fed_accounts WHERE user_id = ?')) return 'visitor'; // the account is on another server
	// Else a new account would be the way out of a ban or a sentence.
	if (await has('SELECT 1 FROM banned_users WHERE user_id = ?')) return 'banned';
	if (await has(`SELECT 1 FROM jail_sentences WHERE user_id = ? AND (expires_at = 0 OR expires_at > ${Date.now()})`)) return 'jailed';
	if (row.is_admin && (await env.DB.prepare('SELECT COUNT(*) n FROM users WHERE is_admin = 1').first()).n < 2) return 'last_admin';
	return null;
}

/**
 * Deletes the account. The caller has made sure it's really them and that they mean it.
 * Can be run again if it was interrupted: the account itself goes last.
 */
export async function deleteAccount(env, userId) {
	const user = await getUser(env, userId);
	if (!user) return;
	const id = user.id;
	const link = await env.DB.prepare('SELECT * FROM identities WHERE id = ?').bind(id).first().catch(() => null);
	const row = await env.DB.prepare('SELECT telegram_id, bot_id FROM users WHERE id = ?').bind(id).first();
	// Older rows know them by their Telegram id or their public id.
	const names = [...new Set([id, link?.telegram_id, link?.web_id, row.telegram_id, row.bot_id].filter(Boolean).map(String))];
	const marks = names.map(() => '?').join(',');
	const run = async (sql, ...args) => {
		try {
			return await env.DB.prepare(sql).bind(...args).run();
		} catch (e) {
			if (!/no such table/i.test(String(e?.message))) throw e; // made on first use: nothing in it
		}
	};
	const rows = (sql, ...args) =>
		env.DB.prepare(sql)
			.bind(...args)
			.all()
			.then((r) => r.results || [], () => []);

	// Out of chats, rooms, games and visits the normal way, so others are told.
	const { dispatchCallback } = await import('../handlers/api/dispatch.js');
	const { endVisit, getVisit } = await import('../platform/federation/home.js');
	if (await getVisit(env, id).catch(() => null)) await endVisit(env, id).catch(() => {});
	await dispatchCallback(env, id, user.state === 'in_1v1' ? 'confirm_stop_yes' : 'force_stop', null, { transport: 'internal' }).catch(() => {});
	await (await import('./matching.js')).dequeue(env, id).catch(() => {});

	// Friends on other servers: theirs are told.
	const { friendRemoved } = await import('../platform/federation/friends.js');
	for (const f of await rows('SELECT f.friend_id id FROM friendships f JOIN fed_accounts a ON a.user_id = f.friend_id WHERE f.user_id = ?', id)) await friendRemoved(env, id, f.id).catch(() => {});

	// Their bots, clubs and events.
	const bots = await import('../platform/bots/index.js');
	for (const b of await rows('SELECT user_id id FROM bots WHERE owner_id = ?', id)) {
		await bots.deleteBot(env, { id, isAdmin: true }, b.id);
		const alias = (await rows('SELECT bot_id id FROM users WHERE id = ?', b.id))[0]?.id;
		await erase(run, [b.id, alias].filter(Boolean));
		await run('DELETE FROM identities WHERE id = ?', b.id);
		await run('DELETE FROM users WHERE id = ?', b.id);
	}
	for (const club of await rows(`SELECT id FROM clubs WHERE owner_id IN (${marks})`, ...names)) {
		for (const m of await rows('SELECT user_id id FROM room_members WHERE room_id = ?', club.id)) await dispatchCallback(env, m.id, 'force_stop', null, { transport: 'internal' }).catch(() => {});
		await run('DELETE FROM room_members WHERE room_id = ?', club.id);
		await run('DELETE FROM rooms WHERE id = ?', club.id);
		for (const t of CLUB_TABLES) await run(`DELETE FROM ${t} WHERE club_id = ?`, club.id);
		await run('DELETE FROM clubs WHERE id = ?', club.id);
	}
	await run(`DELETE FROM event_rsvps WHERE event_id IN (SELECT id FROM events WHERE host_id IN (${marks}))`, ...names);
	await run(`DELETE FROM events WHERE host_id IN (${marks})`, ...names);

	// Every open window of theirs closes.
	const { deliverToWeb } = await import('../platform/realtime.js');
	await run('DELETE FROM user_sessions WHERE user_id = ?', id);
	await deliverToWeb(env, id, [{ type: 'session_terminated', reason: 'account_deleted' }]).catch(() => {});

	await erase(run, names);

	await run('DELETE FROM identities WHERE id = ?', id);
	await run('DELETE FROM users WHERE id = ?', id);
	const { forgetRecipient } = await import('../platform/recipients.js');
	for (const n of names) forgetRecipient(n);
}
