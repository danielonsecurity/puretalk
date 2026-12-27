// src/platform/node/d1-sqlite.js
//
// A Cloudflare D1-compatible facade over node:sqlite, so the same data layer
// runs on Workers (real D1) and on a plain Node/VPS process (or in tests).
//
// Only the D1 surface this codebase uses is implemented:
//   db.prepare(sql).bind(...args).first(col?) / .all() / .run() / .raw()
//   db.batch([stmts])  (atomic, like D1)
//   db.exec(sql)

import { DatabaseSync } from 'node:sqlite';

function normalizeArg(v) {
	if (v === undefined || v === null) return null;
	if (typeof v === 'boolean') return v ? 1 : 0;
	if (v instanceof Date) return v.getTime();
	return v;
}

function normalizeRow(row) {
	if (!row) return row;
	// node:sqlite returns null-prototype objects; give callers plain objects.
	return { ...row };
}

class D1Statement {
	constructor(db, sql, args = []) {
		this._db = db;
		this._sql = sql;
		this._args = args;
	}

	bind(...args) {
		return new D1Statement(this._db, this._sql, args.map(normalizeArg));
	}

	_stmt() {
		return this._db._raw.prepare(this._sql);
	}

	_firstSync(col) {
		const row = this._stmt().get(...this._args);
		if (row === undefined) return null;
		if (col !== undefined) return row[col] ?? null;
		return normalizeRow(row);
	}

	_allSync() {
		const results = this._stmt().all(...this._args).map(normalizeRow);
		return { success: true, results, meta: { changes: 0, rows_read: results.length } };
	}

	_runSync() {
		const stmt = this._stmt();
		// Statements with RETURNING must be stepped through all() to yield rows.
		if (/\breturning\b/i.test(this._sql)) {
			const results = stmt.all(...this._args).map(normalizeRow);
			return { success: true, results, meta: { changes: results.length } };
		}
		const info = stmt.run(...this._args);
		return {
			success: true,
			results: [],
			meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) },
		};
	}

	async first(col) {
		return this._firstSync(col);
	}

	async all() {
		return this._allSync();
	}

	async run() {
		return this._runSync();
	}

	async raw() {
		const stmt = this._stmt();
		stmt.setReturnArrays?.(true);
		return stmt.all(...this._args);
	}
}

export class D1Sqlite {
	constructor(path = ':memory:') {
		this._raw = new DatabaseSync(path);
		// puretalk-admin writes to it too, while the server runs: wait for it instead of failing.
		this._raw.exec('PRAGMA busy_timeout = 5000;');
		this._raw.exec('PRAGMA foreign_keys = ON;');
		if (path !== ':memory:') this._raw.exec('PRAGMA journal_mode = WAL;');
	}

	prepare(sql) {
		return new D1Statement(this, sql);
	}

	async batch(statements) {
		this._raw.exec('BEGIN');
		try {
			const out = statements.map((s) => (/^\s*(select|with)\b/i.test(s._sql) ? s._allSync() : s._runSync()));
			this._raw.exec('COMMIT');
			return out;
		} catch (e) {
			this._raw.exec('ROLLBACK');
			throw e;
		}
	}

	async exec(sql) {
		this._raw.exec(sql);
		return { count: 1, duration: 0 };
	}

	close() {
		this._raw.close();
	}
}
