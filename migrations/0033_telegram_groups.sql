-- Telegram groups as PureTalk rooms (src/platform/telegram-groups/).
-- A connected group is a room of its own. Its "seat" is a member account whose
-- messages are posted into the Telegram group; group members talk into the room
-- under their own PureTalk accounts.
CREATE TABLE IF NOT EXISTS tg_groups (
    chat_id TEXT PRIMARY KEY,               -- Telegram chat id (negative)
    room_id TEXT NOT NULL UNIQUE,           -- tg_n123…
    seat_id TEXT NOT NULL,                  -- the seat account (bots table, kind 'tg_group')
    title TEXT,
    status TEXT NOT NULL DEFAULT 'active',  -- active, disconnected
    visibility TEXT NOT NULL DEFAULT 'private', -- private, invite, open
    audience TEXT NOT NULL DEFAULT 'adults',    -- adults, teens, nsfw
    bots_allowed INTEGER NOT NULL DEFAULT 1,
    connected_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    post_window_start INTEGER NOT NULL DEFAULT 0, -- posts into the group this minute (Telegram allows ~20)
    post_window_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_tg_groups_room ON tg_groups (room_id);

-- People and bots a group's admins removed from the group's room.
CREATE TABLE IF NOT EXISTS tg_group_bans (
    room_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (room_id, user_id)
);

-- Posts waiting while a group is busy; bundled into one post (kept minutes at most).
CREATE TABLE IF NOT EXISTS tg_group_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

-- Who wrote each post the bot made in a group, so a group admin can reply /ptban (kept 48 h).
CREATE TABLE IF NOT EXISTS tg_group_posts (
    chat_id TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    sender_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (chat_id, message_id)
);

-- Messages per member per group, for the group's /top board.
CREATE TABLE IF NOT EXISTS tg_group_activity (
    chat_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    messages INTEGER NOT NULL DEFAULT 0,
    last_at INTEGER NOT NULL,
    PRIMARY KEY (chat_id, user_id)
);

-- Accounts made for group members who never started the bot (no profile yet).
-- Cleared once they open the bot privately; unused ones are deleted after 30 days.
ALTER TABLE users ADD COLUMN group_only INTEGER NOT NULL DEFAULT 0;
