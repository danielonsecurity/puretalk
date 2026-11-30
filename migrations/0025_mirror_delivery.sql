-- Accounts signed in on both Telegram and the web get every bot message on both.
-- Each pair links the two copies so edits, deletes and replies reach both.
CREATE TABLE IF NOT EXISTS mirror_map (
    user_id TEXT NOT NULL,
    a_kind TEXT NOT NULL,
    a_id INTEGER NOT NULL,
    b_kind TEXT NOT NULL,
    b_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mirror_a ON mirror_map (user_id, a_kind, a_id);
CREATE INDEX IF NOT EXISTS idx_mirror_b ON mirror_map (user_id, b_kind, b_id);
CREATE INDEX IF NOT EXISTS idx_mirror_created ON mirror_map (created_at);
