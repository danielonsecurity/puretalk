-- Migration number: 0007 	 2026-06-04T11:39:58.063Z
CREATE TABLE IF NOT EXISTS match_skips (
    user_id TEXT NOT NULL,
    skipped_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, skipped_id)
);

CREATE TABLE IF NOT EXISTS group_skips (
    user_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, room_id)
);
