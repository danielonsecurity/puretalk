-- Friends you can actually reach (src/core/friends.js).

-- Some friendships were saved with a Telegram chat id instead of the account id
-- (accepting a request on Telegram did that): store the account id everywhere.
UPDATE OR IGNORE friendships
   SET friend_id = (SELECT id FROM identities WHERE telegram_id = friendships.friend_id)
 WHERE friend_id IN (SELECT telegram_id FROM identities WHERE telegram_id IS NOT NULL);
-- What's left with a Telegram id was a duplicate of a row that already had the account id.
DELETE FROM friendships WHERE friend_id IN (SELECT telegram_id FROM identities WHERE telegram_id IS NOT NULL);

-- Settings: friend alerts (the daily nudge and party notices; chat requests always come
-- through) and hiding your online status from friends.
ALTER TABLE users ADD COLUMN friend_alerts INTEGER NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN hide_presence INTEGER NOT NULL DEFAULT 0;

-- When two friends last had a 1-on-1: "close friends" are the ones you talked to in the
-- last 30 days. Only kept for people who are friends (both directions, one row each).
CREATE TABLE IF NOT EXISTS friend_contacts (
    user_id TEXT NOT NULL,
    friend_id TEXT NOT NULL,
    last_chat_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, friend_id)
);
-- Seed it from today's friendships so nobody starts with zero close friends.
INSERT OR IGNORE INTO friend_contacts (user_id, friend_id, last_chat_at)
SELECT f.user_id, f.friend_id, COALESCE(MAX(u.last_action_ts, 0), 0) FROM friendships f JOIN users u ON u.id = f.friend_id
 WHERE u.last_action_ts > (strftime('%s', 'now') - 30 * 86400) * 1000;

-- Live "X wants to chat" requests between friends (expire after 2 minutes).
CREATE TABLE IF NOT EXISTS friend_chat_requests (
    id TEXT PRIMARY KEY,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'open', -- open, accepted, declined, expired
    to_message_id INTEGER,
    from_message_id INTEGER
);
CREATE INDEX IF NOT EXISTS idx_friend_chat_requests_open ON friend_chat_requests (status, created_at);

-- Old chat invites nobody answered.
DELETE FROM inbox_messages WHERE type = 'chat_invite' AND created_at < (strftime('%s', 'now') - 14 * 86400) * 1000;
