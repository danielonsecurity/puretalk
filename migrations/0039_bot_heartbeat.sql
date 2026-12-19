-- When an external bot's program was last connected (src/platform/bots/index.js,
-- noteBotAlive). Bots whose program has been gone for long are taken out of their
-- rooms (sweepSilentBots), like inactive people. Bots that already exist start
-- counting from now, so none is removed the moment this ships.
ALTER TABLE bots ADD COLUMN last_seen INTEGER;
UPDATE bots SET last_seen = CAST(strftime('%s', 'now') AS INTEGER) * 1000;
