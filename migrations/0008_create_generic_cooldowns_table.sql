-- Migration number: 0008 	 2026-06-04T11:51:16.621Z
CREATE TABLE IF NOT EXISTS cooldowns (
    key TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
);
