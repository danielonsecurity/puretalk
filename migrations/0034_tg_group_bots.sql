-- Telegram groups: two audiences now (adults, where NSFW is allowed, and teens), and the
-- bots a group's admins added to their room (src/platform/telegram-groups).
UPDATE tg_groups SET audience = 'adults' WHERE audience = 'nsfw';
CREATE TABLE IF NOT EXISTS tg_group_bots (
    room_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    added_by TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (room_id, bot_id)
);
