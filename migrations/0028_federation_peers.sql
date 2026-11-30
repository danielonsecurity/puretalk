-- Federation peers (src/platform/federation/peers.js): servers are identified
-- by their address (name = host[:port] of url), learned from a seed, added by
-- the admin, discovered through other peers, or introduced themselves.
ALTER TABLE fed_peers ADD COLUMN url TEXT;
ALTER TABLE fed_peers ADD COLUMN source TEXT NOT NULL DEFAULT 'inbound'; -- seed | manual | discovered | inbound
ALTER TABLE fed_peers ADD COLUMN remote_status TEXT;                    -- how they treat us: approved | pending | blocked
ALTER TABLE fed_peers ADD COLUMN verified INTEGER NOT NULL DEFAULT 0;   -- name and key checked at url
ALTER TABLE fed_peers ADD COLUMN last_error TEXT;
ALTER TABLE fed_peers ADD COLUMN remote_mode TEXT;                      -- open | private (private ones are never shared)
