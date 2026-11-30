-- Instance settings (src/config/instance.js). Instances that already have users
-- keep everything as it was: all rooms, NSFW allowed, setup done. A brand-new
-- database gets no row, so its first admin sees the setup wizard.
INSERT OR IGNORE INTO kv_store (key, value, updated_at)
SELECT 'instance_settings', '{"setupDone":true,"nsfw":true,"rooms":null,"custom":[]}', CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE EXISTS (SELECT 1 FROM users);
