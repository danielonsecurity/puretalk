-- Links to set a new password (core/password-reset.js). Only the code's hash is kept.
CREATE TABLE IF NOT EXISTS password_resets (
    user_id TEXT PRIMARY KEY NOT NULL,
    code_hash TEXT NOT NULL UNIQUE,
    by_email INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
-- How many emails went out lately, per recipient, sender's IP (both hashed) and in all (platform/email.js).
CREATE TABLE IF NOT EXISTS mail_counts (
    key TEXT PRIMARY KEY NOT NULL,
    n INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
