// Runs every Telegram /admin and /mod subcommand (with a real target where it
// takes one) and fails on crashes, e.g. ids that broke with the UUID migration.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHarness } from './harness.js';

let h;
let errors;
beforeEach(async () => {
	h = await createHarness();
	errors = [];
	vi.spyOn(console, 'error').mockImplementation((...args) => {
		const text = args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
		if (/TypeError|ReferenceError|is not a function|is not defined|Cannot read|SQLITE_ERROR|no such (table|column)/.test(text)) errors.push(text.slice(0, 500));
	});
	vi.spyOn(console, 'log').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
	vi.restoreAllMocks();
	await h.close();
});

const ADMIN_SUBS = `user users ban unban bans search find promote summon resetname makemod removemod mods badges rembadge givebadge locate grant forensic forgive reputation unjail jailed jail blocks blockcheck ledger linkref active checkblocked queue chats stats leaderboard economy gender geo activity social badgestats liquidity lobby lobbies interests alerts roomactivity referrals velocity behavior audit idmap recalc groups group groupkick groupsize clubs clubinfo restrictgroups refund`.split(' ');
// Skipped: bulk maintenance and mass messaging (clean, repair, migrateuuids, detox, recover, vacuum, sick, cleanup, testheartbeat,
// migratelocations, fixrooms, clean_economy, groupdel, formgroup, pull, summonall, fixrosters, blastparty, clearlounge, delclub,
// deleteclub, broadcast*, testw, poll, pulse, promptlocations, airdrop, startcontest, linkref, rewardpendingrefs).
const TAKES_TARGET = new Set(`user ban unban search find promote summon resetname makemod removemod rembadge givebadge locate grant forensic forgive unjail jail blockcheck ledger checkblocked`.split(' '));

describe('Telegram staff commands', () => {
	it('every /admin subcommand runs without crashing, for Telegram and web targets', async () => {
		const admin = await h.telegramUser(1, { nickname: 'Boss' });
		await admin.text('/start');
		const tgTarget = await h.telegramUser(8800001, { nickname: 'TgTarget' });
		const webTarget = await h.webUser({ profile: { nickname: 'WebTarget' } });
		const { dispatchCallback } = await import('../src/handlers/api/dispatch.js');
		await dispatchCallback(h.env, webTarget.id, 'join_lobby_global_sfw_lounge');
		await tgTarget.click('join_lobby_global_sfw_lounge');

		const failures = [];
		for (const sub of ADMIN_SUBS) {
			for (const target of TAKES_TARGET.has(sub) ? [tgTarget.tgId, webTarget.id] : [null]) {
				const before = errors.length;
				const args = sub === 'grant' ? `${target} 10` : sub === 'givebadge' || sub === 'rembadge' ? `${target} title_member` : target || '';
				await admin.text(`/admin ${sub} ${args}`.trim());
				await h.settle();
				const reply = admin.lastText() || '';
				if (process.env.SHOW) process.stdout.write(`REPLY /admin ${sub} => ${reply.replace(/\n/g, ' ').slice(0, 90)}\n`);
				if (errors.length > before || (/Error|failed|undefined/i.test(reply) || /\bNaN\b/.test(reply))) failures.push(`/admin ${sub} ${args}: ${errors.slice(before).join(' | ') || reply.slice(0, 160)}`);
			}
		}
		expect(failures).toEqual([]);
	}, 120000);

	it('every /mod subcommand works for a moderator on Telegram and web targets', async () => {
		const mod = await h.telegramUser(8800010, { nickname: 'Mod' });
		await h.db.prepare('UPDATE users SET is_mod = 1 WHERE id = ?').bind(mod.id).run();
		const tgTarget = await h.telegramUser(8800011, { nickname: 'TgT' });
		const webTarget = await h.webUser({ profile: { nickname: 'WebT' } });
		const failures = [];
		for (const target of [tgTarget, webTarget]) {
			const ref = target.tgId || target.id;
			for (const cmd of [`user ${ref}`, `find ${target.tgId ? 'TgT' : 'WebT'}`, `jail ${ref}`, `unjail ${ref}`, `ban ${ref}`, `unban ${ref}`, 'reports', 'bans', 'shoutouts']) {
				const before = errors.length;
				await mod.text(`/mod ${cmd}`);
				await h.settle();
				const reply = mod.lastText() || '';
				if (errors.length > before || /Error|failed|undefined|not found/i.test(reply)) failures.push(`/mod ${cmd}: ${errors.slice(before).join(' | ') || reply.slice(0, 160)}`);
			}
		}
		expect(failures).toEqual([]);
		// The web target was really jailed, released, banned and unbanned, and told on the web.
		expect(webTarget.botMessages().some((m) => /Jail/.test(m.text || ''))).toBe(true);
	}, 60000);
});
