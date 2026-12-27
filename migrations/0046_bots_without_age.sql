-- Bots are programs: they have no age. Where one may go follows from its owner.
UPDATE users SET age = NULL WHERE id IN (SELECT user_id FROM bots);

-- Bots an admin offers to every Telegram group: a group's admins can switch them on
-- (/botgroups). Everything else is offered only to its owner.
ALTER TABLE bots ADD COLUMN offered INTEGER NOT NULL DEFAULT 0;

-- A bot is in a group's room only when an admin there switched it on (tg_group_bots).
-- The ones that are in a room today stay.
INSERT OR IGNORE INTO tg_group_bots (room_id, bot_id, added_by, created_at)
SELECT rm.room_id, rm.user_id, NULL, CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM room_members rm JOIN bots b ON b.user_id = rm.user_id
WHERE substr(rm.room_id, 1, 3) = 'tg_' AND b.kind = 'external' AND b.everywhere = 0;
