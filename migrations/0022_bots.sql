-- Bot accounts. A bot is a normal user (so it can join rooms, play, be blocked)
-- plus this row. Built-in bots (kind = module name) run inside the server;
-- external bots (kind = 'external') connect to /api/ws with their token.
CREATE TABLE IF NOT EXISTS bots (
    user_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    owner_id TEXT,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
