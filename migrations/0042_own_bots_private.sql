-- A bot's owner may let it into their own 1-on-1s without an admin (src/platform/bots/private.js).
-- Off until they switch it on in /chatbots. private_chats stays the admin's switch: everyone's 1-on-1s.
ALTER TABLE bots ADD COLUMN own_chats INTEGER NOT NULL DEFAULT 0;
