-- Migration number: 0011 	 2026-06-04T13:01:29.216Z
-- Werewolf Session Tables
CREATE TABLE IF NOT EXISTS werewolf_games (
    group_id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL,
    type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'lobby',
    phase TEXT NOT NULL DEFAULT 'night',
    phase_end_ts INTEGER NOT NULL DEFAULT 0,
    pot INTEGER NOT NULL DEFAULT 0,
    last_action_ts INTEGER NOT NULL DEFAULT 0,
    warning_sent INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS werewolf_players (
    group_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'villager',
    is_alive INTEGER NOT NULL DEFAULT 1,
    pending_challenge_type TEXT,
    pending_challenge_idx INTEGER,
    pending_challenge_completed INTEGER DEFAULT 0,
    missed_votes INTEGER DEFAULT 0,
    lobby_message_id TEXT,
    PRIMARY KEY (group_id, user_id),
    FOREIGN KEY (group_id) REFERENCES werewolf_games(group_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS werewolf_actions (
    group_id TEXT NOT NULL,
    voter_id TEXT NOT NULL,
    target_id TEXT,
    action_type TEXT NOT NULL, -- 'kill', 'inspect', 'vote', 'challenge_complete'
    created_at INTEGER NOT NULL,
    PRIMARY KEY (group_id, voter_id, action_type),
    FOREIGN KEY (group_id) REFERENCES werewolf_games(group_id) ON DELETE CASCADE
);

-- Blackjack Session Table
CREATE TABLE IF NOT EXISTS blackjack_games (
    user_id TEXT PRIMARY KEY,
    deck TEXT NOT NULL, -- JSON array of card objects
    player_hand TEXT NOT NULL, -- JSON array of card objects
    dealer_hand TEXT NOT NULL, -- JSON array of card objects
    cost INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- Custom Poll Tables
CREATE TABLE IF NOT EXISTS polls (
    group_id TEXT PRIMARY KEY,
    creator_id TEXT NOT NULL,
    title TEXT NOT NULL,
    is_anonymous INTEGER NOT NULL DEFAULT 1,
    options TEXT NOT NULL, -- JSON array of strings
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS poll_votes (
    group_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    option_index INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (group_id, user_id),
    FOREIGN KEY (group_id) REFERENCES polls(group_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS poll_messages (
    group_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    PRIMARY KEY (group_id, user_id),
    FOREIGN KEY (group_id) REFERENCES polls(group_id) ON DELETE CASCADE
);

-- Transient Gift Targets
CREATE TABLE IF NOT EXISTS pending_gifts (
    user_id TEXT PRIMARY KEY,
    target_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- Support 1v1 Spin-the-Bottle last victim tracking
ALTER TABLE room_game_states ADD COLUMN last_victim_id TEXT;
