-- Sessions no longer note the visitor's IP address and browser; forget the ones noted so far.
UPDATE user_sessions SET ip_address = NULL, user_agent = NULL WHERE ip_address IS NOT NULL OR user_agent IS NOT NULL;
-- The coin ledger (servers that ran before have it already; lib/db/economy.js).
CREATE TABLE IF NOT EXISTS user_transactions (user_id TEXT, amount INTEGER, type TEXT, target_id TEXT, created_at INTEGER);
CREATE INDEX IF NOT EXISTS idx_user_transactions_created ON user_transactions (created_at);
