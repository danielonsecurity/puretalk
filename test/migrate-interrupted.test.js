// A new server stopped while it makes its database (a restart, a crash) starts normally next time.
import { it, expect } from 'vitest';
import { cpSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../src/platform/node/migrate.js';

it('leaves nothing half made', () => {
	const root = resolve(import.meta.dirname, '..');
	const dir = mkdtempSync(join(tmpdir(), 'pt-migrate-'));
	try {
		const file = join(dir, 'db');
		cpSync(join(root, 'migrations'), join(dir, 'migrations'), { recursive: true });
		// The schema breaks off in the middle, after the users table.
		const schema = readFileSync(join(root, 'schema.sql'), 'utf8');
		const cut = schema.indexOf('CREATE TABLE', schema.lastIndexOf('CREATE TABLE') - 2000);
		writeFileSync(join(dir, 'schema.sql'), `${schema.slice(0, cut)}\nNOT SQL;`);
		let raw = new DatabaseSync(file);
		expect(() => migrate({ _raw: raw }, dir)).toThrow();
		expect(raw.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name NOT LIKE 'sqlite%'").get().n).toBe(0);
		raw.close();
		raw = new DatabaseSync(file);
		expect(migrate({ _raw: raw }, root).length).toBeGreaterThan(10);
		expect(migrate({ _raw: raw }, root)).toEqual([]);
		raw.close();
	} finally {
		rmSync(dir, { recursive: true });
	}
});
