-- Logging in on the web with Telegram through the bot (platform/telegram-login.js):
-- no Telegram Login Widget, so no /setdomain in BotFather. Also links a Telegram
-- account to a web account (the setup wizard, the profile).
CREATE TABLE IF NOT EXISTS tg_logins (
    code TEXT PRIMARY KEY,
    kind TEXT NOT NULL,                 -- login, link
    web_user_id TEXT,                   -- link: the web account to attach Telegram to
    user_id TEXT,                       -- the account that was confirmed
    status TEXT NOT NULL DEFAULT 'pending', -- pending, approved, linked, done, refused
    message TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
