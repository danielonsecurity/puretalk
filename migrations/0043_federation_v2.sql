-- Federation protocol 2 (docs/FEDERATION.md): requests signed for one server and
-- usable once, messages retried without duplicates, and what each server supports.
ALTER TABLE fed_peers ADD COLUMN protocol INTEGER;                   -- what its /server says; NULL: not asked yet
ALTER TABLE fed_peers ADD COLUMN min_protocol INTEGER;               -- the oldest it still talks to
ALTER TABLE fed_peers ADD COLUMN capabilities TEXT;                  -- JSON list
ALTER TABLE fed_peers ADD COLUMN checked_at INTEGER;                 -- when we last asked
ALTER TABLE fed_peers ADD COLUMN signs_v2 INTEGER NOT NULL DEFAULT 0; -- it has signed with protocol 2: older signatures in its name are refused
ALTER TABLE fed_peers ADD COLUMN last_offer_at INTEGER;              -- it had someone waiting then (asked first when someone searches here)
ALTER TABLE fed_peers ADD COLUMN down_until INTEGER;                 -- didn't answer: not offered anyone until then
ALTER TABLE fed_partners ADD COLUMN chat TEXT;                       -- this chat's id on both servers (the match ticket)
-- Request nonces and message refs already handled, so nothing is accepted twice.
CREATE TABLE IF NOT EXISTS fed_seen (
    key TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fed_seen_expires ON fed_seen (expires_at);
-- Messages another server hasn't taken yet: retried for a few minutes, then deleted.
CREATE TABLE IF NOT EXISTS fed_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    peer TEXT NOT NULL,
    stand_in TEXT NOT NULL,
    chat TEXT,
    path TEXT NOT NULL,
    payload TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    next_at INTEGER NOT NULL,
    lease_until INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_fed_outbox_stand_in ON fed_outbox (stand_in, id);
