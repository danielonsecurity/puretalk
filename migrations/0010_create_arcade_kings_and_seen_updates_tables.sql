-- Migration number: 0010 	 2026-06-04T12:41:13.538Z
CREATE TABLE IF NOT EXISTS arcade_kings (
    date TEXT PRIMARY KEY, -- format: 'YYYY-MM-DD'
    name TEXT NOT NULL,
    win INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS seen_updates (
    update_id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL
);
