// "Delete my account": nothing about the person is left, and other people's things are.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';
import { getUser, saveUser } from '../src/lib/db.js';
import { deleteAccount } from '../src/core/delete-account.js';
import { socketToken } from '../src/lib/socket-token.js';
import { hashPassword } from '../src/handlers/api/crypto.js';

let h, ana, ben;
beforeEach(async () => {
	h = await createHarness();
	ana = await h.webUser({ age: 30, profile: { nickname: 'AnaUnique' } });
	ben = await h.webUser({ age: 30, profile: { nickname: 'Ben' } });
});
afterEach(async () => {
	await h.close();
});
const q = (sql, ...a) => h.db.prepare(sql).bind(...a);
const session = async (u) => (await q('SELECT session_id FROM user_sessions WHERE user_id = ?', u.id).first())?.session_id;
async function del(token, body, ip = '203.0.113.9') {
	const worker = (await import('../src/index.js')).default;
	const res = await worker.fetch(new Request('https://puretalk.test/api/auth/delete-account', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'CF-Connecting-IP': ip }, body: JSON.stringify(body) }), h.env, h.ctx);
	await h.settle();
	return { status: res.status, data: await res.json() };
}
/** Every place in the database that has one of these texts. */
async function traces(needles) {
	const found = [];
	const { results } = await q("SELECT name FROM sqlite_master WHERE type = 'table'").all();
	for (const { name } of results) {
		const text = JSON.stringify((await q(`SELECT * FROM ${name}`).all()).results);
		for (const n of needles) if (text.includes(n)) found.push(`${name}: ${n}`);
	}
	return found;
}
/** A row that names the person in every column that could, in every table. */
async function fillEverything(id) {
	const { results } = await q("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%'").all();
	await h.env.DB.prepare('PRAGMA foreign_keys = OFF').run();
	const PERSON = /^(user_id|.*_user_id|(friend|blocked|skipped|target|sender|from|to|voter|actor|owner|host|creator|searcher|reporter|remote_target|last_victim|turn_user|current_target)_id|user_a|user_b|uid|tid|taken_by|banned_by|added_by|connected_by|last_partner|prize_winner|referred_by)$/;
	const filled = [];
	for (const { name } of results) {
		// remote_*: ids on other servers. users and identities are the real ones.
		if (['users', 'identities', 'bots', 'fed_accounts', 'banned_users', 'jail_sentences', 'store_bots', 'd1_migrations', 'fed_tests'].includes(name)) continue;
		const cols = (await q(`PRAGMA table_info(${name})`).all()).results;
		for (const c of cols.filter((x) => PERSON.test(x.name) && !x.name.startsWith('remote_'))) {
			const values = cols.map((x) => (x.name === c.name ? id : /INT|REAL/i.test(x.type) ? Math.floor(Math.random() * 1e9) : `x${Math.random()}`));
			await q(`INSERT INTO ${name} (${cols.map((x) => x.name).join(',')}) VALUES (${cols.map(() => '?').join(',')})`, ...values).run();
			filled.push(`${name}.${c.name}`);
		}
	}
	return filled;
}

describe('deleting an account', () => {
	it('leaves no trace in any table', async () => {
		const u = await getUser(h.env, ana.id);
		await q('UPDATE users SET telegram_id = ?, email = ? WHERE id = ?', '7578387961', 'ana@example.test', ana.id).run();
		await q('INSERT OR REPLACE INTO identities (id, telegram_id, created_at) VALUES (?, ?, 1)', ana.id, '7578387961').run();
		const needles = [ana.id, '7578387961', u.botId, 'ana@example.test', 'AnaUnique'];
		for (const db of ['betting', 'poker', 'masquerade', 'jail', 'party_mod', 'economy']) await import(`../src/lib/db/${db}.js`);
		const filled = [...(await fillEverything(ana.id)), ...(await fillEverything('7578387961'))];
		expect(filled.length).toBeGreaterThan(150);
		await q('INSERT INTO cooldowns (key, expires_at) VALUES (?, 1)', `verify_mail:${ana.id}`).run();
		await q("INSERT INTO user_transactions (user_id, amount, type, created_at) VALUES (?, 100, ?, 1)", ben.id, `referral_reward_${ana.id}`).run();
		await deleteAccount(h.env, ana.id);
		await h.settle();
		expect(await traces(needles)).toEqual([]);
		// Ben and his ledger are still there.
		expect((await getUser(h.env, ben.id)).profile.nickname).toBe('Ben');
		expect((await q("SELECT type FROM user_transactions WHERE user_id = ? AND amount = 100", ben.id).first()).type).toBe('referral_reward');
	});

	it('ends a chat, takes bots along, and a late save brings nothing back', async () => {
		const { createBot } = await import('../src/platform/bots/index.js');
		const bot = await createBot(h.env, { name: 'AnaBot', ownerId: ana.id, profile: {} });
		const late = await getUser(h.env, ana.id);
		for (const [a, b] of [[ana, ben], [ben, ana]]) await q("UPDATE users SET state = 'in_1v1', partner_id = ? WHERE id = ?", b.id, a.id).run();
		await deleteAccount(h.env, ana.id);
		await h.settle();
		expect(await q('SELECT state, partner_id FROM users WHERE id = ?', ben.id).first()).toMatchObject({ state: 'idle' });
		await saveUser(h.env, ana.id, late);
		expect(await getUser(h.env, ana.id)).toBe(null);
		expect(await traces([ana.id, bot.userId, bot.token])).toEqual([]);
	});

	it('asks for the password if there is one, and to type DELETE', async () => {
		await q('UPDATE users SET email = ?, password_hash = ? WHERE id = ?', 'ana@example.test', await hashPassword('right-password'), ana.id).run();
		const token = await session(ana);
		expect((await del(token, {})).data.error).toBe('not_confirmed');
		expect((await del(token, { confirm: 'DELETE' })).data.error).toBe('password_needed');
		expect((await del(token, { confirm: 'DELETE', password: 'wrong' })).data.error).toBe('wrong_password');
		// The button in the chat doesn't get around it.
		const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
		await dispatchCallback(h.env, ana.id, 'edit_delete_me_yes');
		expect(await getUser(h.env, ana.id)).not.toBe(null);
		for (let i = 0; i < 12; i++) await del(token, { confirm: 'DELETE', password: 'wrong' });
		expect((await del(token, { confirm: 'DELETE', password: 'right-password' })).status).toBe(429); // no guessing
		await q('DELETE FROM rate_counts').run();
		expect((await del(token, { confirm: 'DELETE', password: 'right-password' })).status).toBe(200);
		expect((await del(token, { confirm: 'DELETE' })).status).toBe(401);
		expect((await del('nobody', { confirm: 'DELETE' })).status).toBe(401);
		// Without a password, the buttons do it.
		await dispatchCallback(h.env, ben.id, 'edit_delete_me');
		expect(await getUser(h.env, ben.id)).not.toBe(null);
		await dispatchCallback(h.env, ben.id, 'edit_delete_me_yes');
		await h.settle();
		expect(await traces([ben.id])).toEqual([]);
	});

	it('is no way out of jail or a ban, and a server keeps its last admin', async () => {
		const token = await session(ana);
		await q('UPDATE users SET is_admin = 1 WHERE id = ?', ana.id).run();
		expect((await del(token, { confirm: 'DELETE' })).data.error).toBe('last_admin');
		await q('UPDATE users SET is_admin = 0 WHERE id = ?', ana.id).run();
		await q('INSERT INTO jail_sentences (user_id, jail_id, expires_at) VALUES (?, ?, 0)', ana.id, 'sfw_jail').run();
		expect((await del(token, { confirm: 'DELETE' })).data.error).toBe('jailed');
		await q('DELETE FROM jail_sentences').run();
		await q('INSERT INTO banned_users (user_id, reason, banned_at) VALUES (?, ?, 1)', ana.id, 'x').run();
		expect((await del(token, { confirm: 'DELETE' })).status).toBeGreaterThanOrEqual(400);
		expect(await getUser(h.env, ana.id)).not.toBe(null);
	});
});

it('a socket token comes from a header, or the address for older programs', () => {
	const url = new URL('https://x.test/api/ws?token=old');
	expect(socketToken('puretalk, token.abc', null, url)).toBe('abc');
	expect(socketToken(undefined, 'Bearer def', url)).toBe('def');
	expect(socketToken(null, null, url)).toBe('old');
	expect(socketToken('chat', '', new URL('https://x.test/api/ws'))).toBe(null);
});
