-- Signing in a CLI or script with an account from the browser (device flow).
CREATE TABLE IF NOT EXISTS device_logins (
    device_code TEXT PRIMARY KEY,
    user_code TEXT NOT NULL UNIQUE,
    client_name TEXT,
    user_id TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
