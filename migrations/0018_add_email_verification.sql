-- Migration number: 0018 	 2026-06-24T21:30:14.506Z
CREATE TABLE IF NOT EXISTS email_verifications (
    user_id TEXT PRIMARY KEY NOT NULL,
    token TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
