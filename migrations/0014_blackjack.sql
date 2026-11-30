-- Migration number: 0014 	 2026-06-04T18:37:22.558Z
-- 1. Blackjack Tables Table
CREATE TABLE IF NOT EXISTS blackjack_tables (
    table_id TEXT PRIMARY KEY,
    group_id TEXT,
    host_id TEXT NOT NULL,
    status TEXT NOT NULL, -- 'lobby', 'playing', 'ended'
    current_player_idx INTEGER NOT NULL DEFAULT 0,
    deck TEXT NOT NULL, -- JSON array of card objects
    dealer_hand TEXT NOT NULL, -- JSON array of card objects
    bet_amount INTEGER NOT NULL,
    last_action_ts INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);

-- 2. Blackjack Players Table
CREATE TABLE IF NOT EXISTS blackjack_players (
    table_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    hand TEXT NOT NULL, -- JSON array of card objects
    status TEXT NOT NULL, -- 'playing', 'stood', 'bust', 'blackjack'
    lobby_message_id TEXT,
    PRIMARY KEY (table_id, user_id),
    FOREIGN KEY (table_id) REFERENCES blackjack_tables(table_id) ON DELETE CASCADE
);
