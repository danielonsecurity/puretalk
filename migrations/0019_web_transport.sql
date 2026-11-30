-- Migration number: 0019
-- Unified Telegram/Web transport.
--
-- Web users get a Telegram-like "bot chat": every message the bot sends them
-- (and every message they send) is stored here with a per-user message_id, so
-- edits, deletes, replies, callbacks and reconnect-replay work exactly as they
-- do on Telegram.

-- Identity mapping (previously only created by a manual migration.sql).
CREATE TABLE IF NOT EXISTS identities (
    id TEXT PRIMARY KEY,
    telegram_id TEXT UNIQUE,
    web_id TEXT UNIQUE,
    federated_handle TEXT UNIQUE,
    created_at INTEGER
);

-- Which transport a user is currently reachable on ('telegram' | 'web').
-- NULL means "derive it": Telegram if they have a Telegram identity, else web.
ALTER TABLE users ADD COLUMN active_transport TEXT;

-- Per-user counters. message_id is the Telegram-style id; rev increases on
-- every insert/edit/delete so clients can sync incrementally.
CREATE TABLE IF NOT EXISTS web_chats (
    user_id TEXT PRIMARY KEY,
    last_message_id INTEGER NOT NULL DEFAULT 0,
    last_rev INTEGER NOT NULL DEFAULT 0,
    reply_keyboard TEXT
);

CREATE TABLE IF NOT EXISTS web_messages (
    user_id TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    rev INTEGER NOT NULL,
    direction TEXT NOT NULL,          -- 'in' (user -> bot) | 'out' (bot -> user)
    payload TEXT NOT NULL,            -- JSON, see src/platform/web/store.js
    created_at INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_web_messages_rev ON web_messages(user_id, rev);
CREATE INDEX IF NOT EXISTS idx_web_messages_created ON web_messages(created_at);

-- Cache of Telegram getFile lookups for the media proxy.
CREATE TABLE IF NOT EXISTS tg_files (
    file_id TEXT PRIMARY KEY,
    file_path TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
);
