-- Migration number: 0005 	 2026-06-04T10:39:39.517Z
CREATE TABLE IF NOT EXISTS room_game_states (
    room_id TEXT PRIMARY KEY,
    used_truths TEXT NOT NULL DEFAULT '[]',
    used_dares TEXT NOT NULL DEFAULT '[]',
    used_nsfw_truths TEXT NOT NULL DEFAULT '[]',
    used_nsfw_dares TEXT NOT NULL DEFAULT '[]'
);
