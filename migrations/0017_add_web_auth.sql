-- Migration number: 0017 	 2026-06-21T12:50:31.840Z
-- migrations/0001_add_web_auth.sql

-- 1. Add new columns as Nullable (safe metadata-only operations)
ALTER TABLE users ADD COLUMN telegram_id TEXT;
ALTER TABLE users ADD COLUMN email TEXT;
ALTER TABLE users ADD COLUMN password_hash TEXT;
ALTER TABLE users ADD COLUMN account_status TEXT DEFAULT 'registered';

-- 2. Populate the telegram_id for existing bot users so they don't lose association
UPDATE users SET telegram_id = id WHERE telegram_id IS NULL;

-- 3. Now that the data is populated and unique, safely apply the index
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_telegram_id ON users(telegram_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email);

-- 4. Create the sessions table for your new web app frontend
CREATE TABLE IF NOT EXISTS user_sessions (
    session_id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL,
    last_active INTEGER DEFAULT (strftime('%s', 'now') * 1000),
    expires_at INTEGER NOT NULL,
    ip_address TEXT,
    user_agent TEXT,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
