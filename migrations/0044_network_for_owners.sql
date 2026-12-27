-- For people who run a server: the public directory and shared blocklists (docs/FEDERATION.md).
ALTER TABLE fed_peers ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;  -- left out of this server's public directory
ALTER TABLE fed_peers ADD COLUMN blocked_by TEXT;                    -- the server whose blocklist blocked it; NULL: blocked here
ALTER TABLE fed_peers ADD COLUMN block_reason TEXT;
