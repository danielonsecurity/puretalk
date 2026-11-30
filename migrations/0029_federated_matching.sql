-- Cross-server 1-on-1 matching (src/platform/federation/match.js).
-- A stand-in is a local account for a person on another server while they
-- chat 1-on-1 with someone here; everything sent to it goes to their server.
CREATE TABLE IF NOT EXISTS fed_partners (
    user_id TEXT PRIMARY KEY,          -- the stand-in's local account
    peer TEXT NOT NULL,                -- their server
    remote_user_id TEXT NOT NULL,      -- their id there
    local_partner_id TEXT,             -- who they're chatting with here
    active INTEGER NOT NULL DEFAULT 0, -- in a chat right now
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (peer, remote_user_id)
);
-- Offers from other servers we answered with a candidate, waiting for their confirmation.
CREATE TABLE IF NOT EXISTS fed_tickets (
    ticket TEXT PRIMARY KEY,
    peer TEXT NOT NULL,
    local_user_id TEXT NOT NULL,
    remote TEXT NOT NULL,              -- the remote user's profile (JSON)
    created_at INTEGER NOT NULL
);
