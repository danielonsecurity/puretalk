-- Servers reached through this one's relay (src/platform/federation/relay.js).
CREATE TABLE IF NOT EXISTS fed_relays (
    label TEXT PRIMARY KEY,          -- pt-…, made from the server's key
    created_at INTEGER NOT NULL,
    seen_at INTEGER NOT NULL
);

-- Test chats between servers (src/platform/federation/testchat.js). They never touch a person.
CREATE TABLE IF NOT EXISTS fed_tests (
    chat TEXT PRIMARY KEY,
    peer TEXT NOT NULL,
    remote_user_id TEXT NOT NULL,
    kind TEXT NOT NULL,              -- 'echo': they test with us; 'check': we test with them
    state TEXT NOT NULL,             -- offered, active, ok
    messages INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);
