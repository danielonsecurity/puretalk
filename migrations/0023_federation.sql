-- Federation (see docs/FEDERATION.md).
-- Host side: servers allowed to send visitors, and the guest accounts they own.
CREATE TABLE IF NOT EXISTS fed_peers (
    name TEXT PRIMARY KEY,
    public_key TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | blocked
    created_at INTEGER NOT NULL,
    last_seen INTEGER
);
CREATE TABLE IF NOT EXISTS fed_accounts (
    user_id TEXT PRIMARY KEY,
    peer TEXT NOT NULL,
    remote_user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (peer, remote_user_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
-- Home side: local users currently visiting another instance, and how the
-- host's message ids map onto the ids the user sees here.
CREATE TABLE IF NOT EXISTS fed_visits (
    user_id TEXT PRIMARY KEY,
    host_url TEXT NOT NULL,
    host_name TEXT NOT NULL,
    remote_user_id TEXT NOT NULL,
    token TEXT NOT NULL,
    last_rev INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS fed_msg_map (
    user_id TEXT NOT NULL,
    host_name TEXT NOT NULL,
    remote_msg_id INTEGER NOT NULL,
    local_msg_id INTEGER NOT NULL,
    rev INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, host_name, remote_msg_id)
);
CREATE INDEX IF NOT EXISTS idx_fed_msg_map_local ON fed_msg_map (user_id, local_msg_id);
