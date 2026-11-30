-- Migration number: 0004 	 2026-06-04T09:58:22.233Z
CREATE TABLE IF NOT EXISTS rating_cooldowns (
    voter_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (voter_id, target_id)
);
