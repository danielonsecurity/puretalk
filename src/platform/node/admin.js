// src/platform/node/admin.js
//
// Staff roles from the command line, for self-hosted instances (the first admin
// of a web-only instance has no other way in). Safe while the server runs.
//
//   node --experimental-sqlite src/platform/node/admin.js list
//   node --experimental-sqlite src/platform/node/admin.js admin  <email | account id | telegram id>
//   node --experimental-sqlite src/platform/node/admin.js mod    <...>
//   node --experimental-sqlite src/platform/node/admin.js remove <...>    (back to a normal user)
//   node --experimental-sqlite src/platform/node/admin.js setup-link      (a new server's owner: works once, 7 days)
//   node --experimental-sqlite src/platform/node/admin.js reset-link <...> (to set a new password: works once, 24 hours)
//
// In Docker: docker compose exec puretalk node --experimental-sqlite src/platform/node/admin.js admin you@example.com
//
// Telegram users whose id is ADMIN_ID are made admin automatically.

import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const dbPath = process.env.DATABASE_PATH || join(ROOT, 'data/puretalk.db');
const [cmd, who] = process.argv.slice(2);
const usage = 'usage: admin.js list | admin <who> | mod <who> | remove <who> | reset-link <who> | setup-link   (who: email, account id or telegram id)';

if (!existsSync(dbPath)) {
	console.error(`No database at ${dbPath} (set DATABASE_PATH). Start the server once first.`);
	process.exit(1);
}
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout = 5000;');

const show = (u) =>
	`${u.is_admin ? 'admin' : u.is_mod ? 'mod  ' : 'user '}  ${u.id}  ${u.email || '-'}  ${u.telegram_id ? `tg:${u.telegram_id}` : ''}  ${u.nickname || u.temp_name || ''}`.trimEnd();

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
function baseUrl() {
	const base = String(process.env.WEBAPP_URL || process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
	if (base) return base;
	console.error('Set PUBLIC_BASE_URL first.');
	process.exit(1);
}

if (cmd === 'list') {
	const staff = db.prepare('SELECT id, email, telegram_id, nickname, temp_name, is_admin, is_mod FROM users WHERE is_admin = 1 OR is_mod = 1').all();
	console.log(staff.length ? staff.map(show).join('\n') : 'No admins or mods yet.');
	process.exit(0);
}

if (cmd === 'setup-link') {
	// Checked by config/signups.js. Only the hash is kept.
	if (db.prepare('SELECT 1 FROM users WHERE is_admin = 1').get()) {
		console.error('This server has an admin already.');
		process.exit(1);
	}
	const base = baseUrl();
	const code = randomBytes(16).toString('hex');
	const value = JSON.stringify({ hash: sha256(code), expires_at: Date.now() + 7 * 86400_000 });
	db.prepare("INSERT INTO kv_store (key, value, updated_at) VALUES ('setup_link', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(value, Date.now());
	if (process.env.SETUP_LINK !== 'required') console.error('Note: without SETUP_LINK=required, anyone who signs up first becomes admin.');
	console.log(`${base}/#setup=${code}`);
	process.exit(0);
}

const roles = { admin: [1, 0], mod: [0, 1], remove: [0, 0] };
if ((!roles[cmd] && cmd !== 'reset-link') || !who) {
	console.error(usage);
	process.exit(1);
}

const matches = db
	.prepare('SELECT id, email, telegram_id, nickname, temp_name, is_admin, is_mod FROM users WHERE lower(email) = lower(?) OR id = ? OR telegram_id = ?')
	.all(who, who, who);
if (matches.length !== 1) {
	console.error(matches.length ? `"${who}" matches ${matches.length} accounts; use the account id:\n${matches.map(show).join('\n')}` : `No account found for "${who}".`);
	process.exit(1);
}

const u = matches[0];
const audit = (action) =>
	db.prepare('INSERT INTO admin_audit (actor_id, action, target_id, details, created_at) VALUES (?, ?, ?, ?, ?)').run('cli', action, u.id, JSON.stringify({ via: 'admin.js' }), Date.now());

if (cmd === 'reset-link') {
	// Used by core/password-reset.js. Only the hash is kept.
	if (!u.email) {
		console.error('This account has no email login (it uses Telegram or Google, or is a guest).');
		process.exit(1);
	}
	const base = baseUrl();
	const code = randomBytes(16).toString('hex');
	db.prepare('INSERT OR REPLACE INTO password_resets (user_id, code_hash, by_email, expires_at, created_at) VALUES (?, ?, 0, ?, ?)').run(u.id, sha256(code), Date.now() + 86400_000, Date.now());
	audit('reset_password');
	console.log(`${base}/#reset=${code}`);
	process.exit(0);
}

const [isAdmin, isMod] = roles[cmd];
db.prepare('UPDATE users SET is_admin = ?, is_mod = ? WHERE id = ?').run(isAdmin, isMod, u.id);
audit(`role_${cmd}`);
console.log(show({ ...u, is_admin: isAdmin, is_mod: isMod }));
