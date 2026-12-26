-- Bots in 1-on-1 chats (src/platform/bots/private.js) and per-group settings.
-- Only an admin lets a bot into 1-on-1s (/botprivate). The bot is never a member of the
-- chat: it gets the messages meant for it (its commands and trigger words) and may answer.
ALTER TABLE bots ADD COLUMN private_chats INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bots ADD COLUMN private_triggers TEXT; -- JSON { commands, words, nsfw_words }, declared by the bot

-- A 1-on-1 as one bot knows it: a random id (dm_…) instead of who is in it. Deleted when the chat ends.
CREATE TABLE IF NOT EXISTS bot_private_chats (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    user_a TEXT NOT NULL,                   -- the two people, sorted
    user_b TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_at INTEGER NOT NULL,               -- when the bot was last spoken to
    replies_left INTEGER NOT NULL DEFAULT 0,
    UNIQUE (bot_id, user_a, user_b)
);
CREATE INDEX IF NOT EXISTS idx_bot_private_chats_a ON bot_private_chats (user_a);
CREATE INDEX IF NOT EXISTS idx_bot_private_chats_b ON bot_private_chats (user_b);
CREATE INDEX IF NOT EXISTS idx_bot_private_chats_last ON bot_private_chats (last_at);

-- Bots a person switched off for their own 1-on-1s.
CREATE TABLE IF NOT EXISTS user_bots_off (
    user_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, bot_id)
);

-- Conversation prompts posted into a Telegram group: its admins can switch them off.
ALTER TABLE tg_groups ADD COLUMN prompts INTEGER NOT NULL DEFAULT 1;
