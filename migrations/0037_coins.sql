-- Spending coins (core/wallet.js, core/shop.js): bots charging and paying people,
-- monthly style, featured events and event prizes.

-- Who wrote each message a bot got, so it can charge or pay "the author of message N"
-- without ever seeing an account id. Kept 2 days (lib/retention.js).
CREATE TABLE IF NOT EXISTS bot_senders (
    bot_id TEXT NOT NULL,
    msg_id INTEGER NOT NULL,
    user_id TEXT NOT NULL,
    room_id TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (bot_id, msg_id)
);
-- A bot asking someone for coins; they tap Pay or No.
CREATE TABLE IF NOT EXISTS coin_requests (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    amount INTEGER NOT NULL,
    reason TEXT,
    msg_id INTEGER,                       -- the bot's message id it was about
    status TEXT NOT NULL DEFAULT 'pending', -- pending, paid, declined, expired
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_coin_requests_user ON coin_requests (user_id, status);

-- Monthly style: an emoji before your name, and a line when you join a room.
ALTER TABLE users ADD COLUMN flair TEXT;
ALTER TABLE users ADD COLUMN flair_until INTEGER DEFAULT 0;
ALTER TABLE users ADD COLUMN entry_style TEXT;
ALTER TABLE users ADD COLUMN entry_until INTEGER DEFAULT 0;

-- Featured events and prizes (coins held by PureTalk until the host gives them).
ALTER TABLE events ADD COLUMN featured INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN prize INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN prize_status TEXT;  -- held, given, refunded
ALTER TABLE events ADD COLUMN prize_winner TEXT;
