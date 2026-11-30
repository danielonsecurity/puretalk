-- Shoutouts with a purpose (src/core/shoutouts.js): each post asks people to do
-- something (chat with me, reply anonymously, join my room) or is a bounty.
-- A post's time now starts when a moderator approves it, live posts are
-- announced once in a room, and posters see how far they reached.
ALTER TABLE shoutouts ADD COLUMN action TEXT NOT NULL DEFAULT 'chat'; -- chat, reply, room (bounties: claim)
ALTER TABLE shoutouts ADD COLUMN room_id TEXT;                        -- for action 'room'
ALTER TABLE shoutouts ADD COLUMN adult INTEGER NOT NULL DEFAULT 1;    -- poster is 18+: shown to adults only, else to teens only
ALTER TABLE shoutouts ADD COLUMN approved_at INTEGER;
ALTER TABLE shoutouts ADD COLUMN announced_at INTEGER;
ALTER TABLE shoutouts ADD COLUMN views INTEGER NOT NULL DEFAULT 0;
ALTER TABLE shoutouts ADD COLUMN replies INTEGER NOT NULL DEFAULT 0;

-- Posts that are already live: nothing to announce, and bounties now end after 7 days.
UPDATE shoutouts SET approved_at = created_at, announced_at = created_at WHERE status = 'active';
UPDATE shoutouts SET expires_at = COALESCE(approved_at, created_at) + 604800000 WHERE tier = 'bounty' AND status = 'active' AND expires_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_shoutouts_live ON shoutouts (status, expires_at);
CREATE INDEX IF NOT EXISTS idx_shoutouts_poster ON shoutouts (tid);
