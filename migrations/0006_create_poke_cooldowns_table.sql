-- Migration number: 0006 	 2026-06-04T11:37:19.548Z
CREATE TABLE IF NOT EXISTS poke_cooldowns (
    sender_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (sender_id, target_id)
);
