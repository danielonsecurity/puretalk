// src/platform/node/migrate.js
//
// Applies migrations/ to a SQLite database, tracking them in d1_migrations like
// `wrangler d1 migrations apply` does. That keeps one migration history for
// both runtimes, and a database exported from D1 (`wrangler d1 export`) can be
// loaded here and keep migrating.
//
// A brand-new database starts from schema.sql (the schema up to BASELINE), and
// only later migrations run on top of it.

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const BASELINE = '0017_add_web_auth.sql';

export function migrate(db, root) {
	const raw = db._raw;
	const dir = join(root, 'migrations');
	const files = readdirSync(dir)
		.filter((f) => /^\d{4}_.+\.sql$/.test(f))
		.sort();

	const hasUsers = raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'users'").get();
	if (!hasUsers) {
		const schema = join(root, 'schema.sql');
		if (!existsSync(schema)) throw new Error('schema.sql not found');
		// All or nothing: a server stopped in the middle of this starts over next time.
		raw.exec('BEGIN IMMEDIATE');
		try {
			raw.exec(readFileSync(schema, 'utf8'));
			const mark = raw.prepare('INSERT OR IGNORE INTO d1_migrations (name) VALUES (?)');
			for (const f of files) if (f <= BASELINE) mark.run(f);
			raw.exec('COMMIT');
		} catch (e) {
			raw.exec('ROLLBACK');
			throw e;
		}
		console.log(`[MIGRATE] created a new database from schema.sql`);
	}

	raw.exec(`CREATE TABLE IF NOT EXISTS d1_migrations(
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		name TEXT UNIQUE,
		applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
	)`);
	const applied = new Set(raw.prepare('SELECT name FROM d1_migrations').all().map((r) => r.name));

	const ran = [];
	for (const f of files) {
		if (applied.has(f)) continue;
		const sql = readFileSync(join(dir, f), 'utf8');
		raw.exec('BEGIN IMMEDIATE');
		try {
			raw.exec(sql);
			raw.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(f);
			raw.exec('COMMIT');
			ran.push(f);
		} catch (e) {
			raw.exec('ROLLBACK');
			throw new Error(`migration ${f} failed: ${e.message}`);
		}
	}
	if (ran.length) console.log(`[MIGRATE] applied ${ran.join(', ')}`);
	return ran;
}
