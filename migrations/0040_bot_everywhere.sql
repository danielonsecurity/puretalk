-- Bots an admin put in every Telegram group (/boteverywhere): they may join any
-- connected group's room, teens groups included (SFW content only: the server
-- refuses 18+ media outside 18+ rooms), and are placed in new groups as they
-- connect. A group's admins can still switch bots off or remove (ban) it.
ALTER TABLE bots ADD COLUMN everywhere INTEGER NOT NULL DEFAULT 0;
