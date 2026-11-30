-- Clubs (src/core/clubs.js): everything keyed by account (uuid), not Telegram id;
-- a free first visit; weekly activity and rewards.
UPDATE clubs SET owner_id = (SELECT i.id FROM identities i WHERE i.telegram_id = clubs.owner_id)
 WHERE owner_id NOT LIKE '%-%' AND EXISTS (SELECT 1 FROM identities i WHERE i.telegram_id = clubs.owner_id);
UPDATE rooms SET host_id = (SELECT i.id FROM identities i WHERE i.telegram_id = rooms.host_id)
 WHERE id LIKE 'club_%' AND host_id NOT LIKE '%-%' AND EXISTS (SELECT 1 FROM identities i WHERE i.telegram_id = rooms.host_id);
UPDATE OR IGNORE club_memberships SET user_id = (SELECT i.id FROM identities i WHERE i.telegram_id = club_memberships.user_id)
 WHERE user_id NOT LIKE '%-%' AND EXISTS (SELECT 1 FROM identities i WHERE i.telegram_id = club_memberships.user_id);
DELETE FROM club_memberships WHERE user_id NOT LIKE '%-%' AND EXISTS (SELECT 1 FROM identities i WHERE i.telegram_id = club_memberships.user_id);
UPDATE OR IGNORE club_employees SET user_id = (SELECT i.id FROM identities i WHERE i.telegram_id = club_employees.user_id)
 WHERE user_id NOT LIKE '%-%' AND EXISTS (SELECT 1 FROM identities i WHERE i.telegram_id = club_employees.user_id);
UPDATE OR IGNORE club_messages_count SET user_id = (SELECT i.id FROM identities i WHERE i.telegram_id = club_messages_count.user_id)
 WHERE user_id NOT LIKE '%-%' AND EXISTS (SELECT 1 FROM identities i WHERE i.telegram_id = club_messages_count.user_id);

CREATE TABLE IF NOT EXISTS club_trials (
    club_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (club_id, user_id)
);
-- Messages per person per club per week (week = Monday-based number, core/clubs.js weekOf).
CREATE TABLE IF NOT EXISTS club_activity (
    club_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    week INTEGER NOT NULL,
    messages INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (club_id, user_id, week)
);
CREATE INDEX IF NOT EXISTS idx_club_activity_week ON club_activity (week, club_id);
CREATE TABLE IF NOT EXISTS club_rewards (
    week INTEGER NOT NULL,
    club_id TEXT NOT NULL,
    rank INTEGER NOT NULL,
    score INTEGER NOT NULL,
    amount INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (week, club_id)
);
