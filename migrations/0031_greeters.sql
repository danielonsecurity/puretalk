-- Newcomers meet the community (src/core/greeters.js).
-- looking_since: when this person started looking for a 1-on-1 (0 = not); they
-- may wait in the queue or in a room. return_room: "<room id>|<ms>", the room to
-- go back to when a 1-on-1 ends. greets: 1-on-1s started with "Say hi".
ALTER TABLE users ADD COLUMN looking_since INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN return_room TEXT;
ALTER TABLE users ADD COLUMN greets INTEGER NOT NULL DEFAULT 0;

-- "Someone new is looking for a chat" cards posted in a room; the first to tap gets the chat.
CREATE TABLE IF NOT EXISTS greet_requests (
    id TEXT PRIMARY KEY,
    searcher_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'open', -- open, taken, closed
    taken_by TEXT,
    taken_at INTEGER,
    rated INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_greet_requests_searcher ON greet_requests (searcher_id, created_at);
-- Who got which card, so it can be updated once someone said hi.
CREATE TABLE IF NOT EXISTS greet_cards (
    request_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    message_id INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_greet_cards_request ON greet_cards (request_id);

-- How long people wait for a 1-on-1 and how it ends (numbers only, no content; kept 60 days).
CREATE TABLE IF NOT EXISTS match_waits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    outcome TEXT,              -- matched, cancelled, timeout, abandoned
    via TEXT,                  -- queue, greet, alert
    new_user INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_match_waits_user ON match_waits (user_id, ended_at);
CREATE INDEX IF NOT EXISTS idx_match_waits_started ON match_waits (started_at);
