-- Migration number: 0001 	 2026-06-04T09:32:46.809Z
-- migrations/0000_init_schema.sql

CREATE TABLE IF NOT EXISTS kv_store (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_updated_at ON kv_store(updated_at);

CREATE TABLE IF NOT EXISTS banned_users (
    user_id TEXT PRIMARY KEY,
    reason TEXT NOT NULL,
    banned_by TEXT,
    banned_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_banned_at ON banned_users(banned_at);

-- 1. Core Users Table (Profiles, Wallets, and Stats)
CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    bot_id TEXT UNIQUE NOT NULL,
    temp_name TEXT,
    state TEXT NOT NULL DEFAULT 'idle',
    partner_id TEXT,
    group_id TEXT,
    awaiting_input TEXT,
    awaiting_input_ts INTEGER DEFAULT 0,
    last_partner TEXT,
    last_action_ts INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL,
    -- Profile Preferences
    nickname TEXT DEFAULT 'identity_anon',
    bio TEXT,
    age TEXT DEFAULT '?',
    gender TEXT DEFAULT 'a',
    gender_pref TEXT DEFAULT '["m","w","d","a"]', -- JSON array of targeted genders
    age_min INTEGER DEFAULT 13,
    age_max INTEGER DEFAULT 99,
    bot_lang TEXT DEFAULT 'en',
    country TEXT,
    nsfw_enabled INTEGER DEFAULT 0, -- Boolean (0 or 1)
    mood TEXT DEFAULT 'chill',
    active_title TEXT,
    -- Wallet & Coins
    coins INTEGER DEFAULT 0,
    is_premium INTEGER DEFAULT 0,
    premium_until INTEGER DEFAULT 0,
    boost_until INTEGER DEFAULT 0,
    one_shot_filter INTEGER DEFAULT 0,
    welcome_claimed INTEGER DEFAULT 0,
    profile_bonus_claimed INTEGER DEFAULT 0,
    -- User Statistics
    matches INTEGER DEFAULT 0,
    groups_joined INTEGER DEFAULT 0,
    gifts_count INTEGER DEFAULT 0,
    msg_sent INTEGER DEFAULT 0,
    reports_count INTEGER DEFAULT 0,
    rating_sum REAL DEFAULT 0.0,
    rating_count REAL DEFAULT 0.0,
    five_star_count INTEGER DEFAULT 0,
    -- Streaks & Referrals
    streak_last INTEGER DEFAULT 0,
    streak_count INTEGER DEFAULT 0,
    referrals INTEGER DEFAULT 0,
    referred_by TEXT,
    achievements TEXT DEFAULT '[]', -- JSON array of achievements
    -- Structured Codes (Relational Migration additions)
    referral_code TEXT UNIQUE,
    inbox_code TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_users_bot_id ON users(bot_id);

-- 2. Multi-Value User Sub-Tables (Relational Joins)
CREATE TABLE IF NOT EXISTS user_languages (
    user_id TEXT NOT NULL,
    language_code TEXT NOT NULL,
    PRIMARY KEY (user_id, language_code),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS user_interests (
    user_id TEXT NOT NULL,
    interest TEXT NOT NULL,
    PRIMARY KEY (user_id, interest),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS user_boundaries (
    user_id TEXT NOT NULL,
    boundary TEXT NOT NULL,
    PRIMARY KEY (user_id, boundary),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS user_titles (
    user_id TEXT NOT NULL,
    title TEXT NOT NULL,
    PRIMARY KEY (user_id, title),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- 3. Social Directories (Friendships & Blocks)
CREATE TABLE IF NOT EXISTS friendships (
    user_id TEXT NOT NULL,
    friend_id TEXT NOT NULL,
    interaction_ts INTEGER DEFAULT 0,
    PRIMARY KEY (user_id, friend_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS blocks (
    user_id TEXT NOT NULL,
    blocked_id TEXT NOT NULL,
    blocked_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, blocked_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- 4. Rooms & Rosters (Lobbies, Parties, and Temporary Groups)
CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY,
    host_id TEXT,
    type TEXT NOT NULL DEFAULT 'sfw', -- sfw, nsfw
    topic TEXT,
    status TEXT NOT NULL DEFAULT 'live', -- matching, filling, live, scheduled
    is_lobby INTEGER DEFAULT 0,
    is_party INTEGER DEFAULT 0,
    is_private INTEGER DEFAULT 0,
    limit_override INTEGER,
    start_time INTEGER,
    last_activity_ts INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS room_members (
    room_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    joined_at INTEGER NOT NULL,
    PRIMARY KEY (room_id, user_id),
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
);

-- 5. Shoutouts & Bounties
CREATE TABLE IF NOT EXISTS shoutouts (
    id TEXT PRIMARY KEY,
    uid TEXT NOT NULL, -- botId of sender
    tid TEXT NOT NULL, -- Telegram ID of sender
    text TEXT NOT NULL,
    type TEXT NOT NULL, -- sfw, nsfw
    tier TEXT NOT NULL, -- standard, flash, billboard, bounty
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    bounty_reward INTEGER DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending' -- pending, active
);

-- 6. Inbox Messages
CREATE TABLE IF NOT EXISTS inbox_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    from_id TEXT NOT NULL,
    text TEXT NOT NULL,
    type TEXT NOT NULL, -- secret_dm, chat_invite, bounty_claim
    created_at INTEGER NOT NULL,
    bounty_id TEXT,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- 7. Whispers (Global Feed)
CREATE TABLE IF NOT EXISTS whispers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uid TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

-- 8. Chat Message Relay Mappings
CREATE TABLE IF NOT EXISTS message_maps (
    room_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    msg_id INTEGER NOT NULL,
    global_id TEXT NOT NULL,
    PRIMARY KEY (room_id, user_id, msg_id)
);
CREATE INDEX IF NOT EXISTS idx_msg_maps_global ON message_maps(global_id);

CREATE TABLE IF NOT EXISTS message_links (
    room_id TEXT NOT NULL,
    global_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    local_id INTEGER NOT NULL,
    PRIMARY KEY (room_id, global_id, user_id)
);

-- 9. Financial Logs (Economy stats)
CREATE TABLE IF NOT EXISTS economy_logs (
    date TEXT NOT NULL,
    type TEXT NOT NULL, -- faucet, sink
    amount INTEGER NOT NULL,
    PRIMARY KEY (date, type)
);
