-- Store bots the admin set up in the admin panel; the bots container runs them (platform/bots/store.js).
CREATE TABLE IF NOT EXISTS store_bots (
    id TEXT PRIMARY KEY NOT NULL,
    use_id TEXT NOT NULL,
    bot_id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    rooms TEXT NOT NULL,
    settings TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
);
