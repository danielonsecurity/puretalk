// src/lib/db/upsert.js

/**
 * Shared Dynamic SQL Builder: Compiles flat JS objects into atomic SQLite UPSERT queries.
 * Converts both 'undefined' and 'null' values into strict SQL 'null' to insulate against D1 crashes.
 */
export async function upsert(db, table, idColumn, data) {
	const keys = Object.keys(data);
	const placeholders = keys.map(() => '?').join(', ');
	const updateClause = keys
		.filter((k) => k !== idColumn)
		.map((k) => `${k} = excluded.${k}`)
		.join(', ');

	const sql = `
		INSERT INTO ${table} (${keys.join(', ')})
		VALUES (${placeholders})
		ON CONFLICT(${idColumn}) DO UPDATE SET ${updateClause}
	`;

	// Map both null and undefined values cleanly to null
	const values = Object.values(data).map((val) => {
		if (val === undefined || val === null) return null;
		return val;
	});

	return db
		.prepare(sql)
		.bind(...values)
		.run();
}
