PRAGMA defer_foreign_keys=TRUE;
CREATE TABLE kv_store (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE banned_users (
    user_id TEXT PRIMARY KEY,
    reason TEXT NOT NULL,
    banned_by TEXT,
    banned_at INTEGER NOT NULL
);
CREATE TABLE users (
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
    achievements TEXT DEFAULT '[]' -- JSON array of achievements
, is_mod INTEGER DEFAULT 0, is_admin INTEGER DEFAULT 0, setup_completed INTEGER DEFAULT 0, referral_code TEXT, inbox_code TEXT, pending_poll TEXT, pending_party TEXT DEFAULT NULL, pending_shoutout_text TEXT DEFAULT NULL, pending_payload TEXT DEFAULT NULL, location TEXT DEFAULT NULL, arcade_multiplier INTEGER DEFAULT 1, ghost_until INTEGER DEFAULT 0, ghost_enabled INTEGER DEFAULT 0, ghost_salt INTEGER DEFAULT 0, rep_points INTEGER DEFAULT 0, telegram_id TEXT, email TEXT, password_hash TEXT, account_status TEXT DEFAULT 'registered');
CREATE TABLE user_languages (
    user_id TEXT NOT NULL,
    language_code TEXT NOT NULL,
    PRIMARY KEY (user_id, language_code),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE user_interests (
    user_id TEXT NOT NULL,
    interest TEXT NOT NULL,
    PRIMARY KEY (user_id, interest),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE user_boundaries (
    user_id TEXT NOT NULL,
    boundary TEXT NOT NULL,
    PRIMARY KEY (user_id, boundary),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE user_titles (
    user_id TEXT NOT NULL,
    title TEXT NOT NULL,
    PRIMARY KEY (user_id, title),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE friendships (
    user_id TEXT NOT NULL,
    friend_id TEXT NOT NULL,
    interaction_ts INTEGER DEFAULT 0,
    PRIMARY KEY (user_id, friend_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE blocks (
    user_id TEXT NOT NULL,
    blocked_id TEXT NOT NULL,
    blocked_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, blocked_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE rooms (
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
, last_icebreaker_ts INTEGER DEFAULT 0, last_victim_id TEXT);
CREATE TABLE room_members (
    room_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    joined_at INTEGER NOT NULL,
    PRIMARY KEY (room_id, user_id),
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
);
CREATE TABLE shoutouts (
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
CREATE TABLE inbox_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    from_id TEXT NOT NULL,
    text TEXT NOT NULL,
    type TEXT NOT NULL, -- secret_dm, chat_invite, bounty_claim
    created_at INTEGER NOT NULL,
    bounty_id TEXT,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE whispers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uid TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE message_maps (
    room_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    msg_id INTEGER NOT NULL,
    global_id TEXT NOT NULL,
    PRIMARY KEY (room_id, user_id, msg_id)
);
CREATE TABLE message_links (
    room_id TEXT NOT NULL,
    global_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    local_id INTEGER NOT NULL,
    PRIMARY KEY (room_id, global_id, user_id)
);
CREATE TABLE economy_logs (
    date TEXT NOT NULL,
    type TEXT NOT NULL, -- faucet, sink
    amount INTEGER NOT NULL,
    PRIMARY KEY (date, type)
);
CREATE TABLE d1_migrations(
		id         INTEGER PRIMARY KEY AUTOINCREMENT,
		name       TEXT UNIQUE,
		applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);
CREATE TABLE rating_cooldowns (
    voter_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (voter_id, target_id)
);
CREATE TABLE room_game_states (
    room_id TEXT PRIMARY KEY,
    used_truths TEXT NOT NULL DEFAULT '[]',
    used_dares TEXT NOT NULL DEFAULT '[]',
    used_nsfw_truths TEXT NOT NULL DEFAULT '[]',
    used_nsfw_dares TEXT NOT NULL DEFAULT '[]'
, last_victim_id TEXT);
CREATE TABLE poke_cooldowns (
    sender_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (sender_id, target_id)
);
CREATE TABLE match_skips (
    user_id TEXT NOT NULL,
    skipped_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, skipped_id)
);
CREATE TABLE group_skips (
    user_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, room_id)
);
CREATE TABLE cooldowns (
    key TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
);
CREATE TABLE arcade_kings (
    date TEXT PRIMARY KEY, 
    name TEXT NOT NULL,
    win INTEGER NOT NULL
);
CREATE TABLE seen_updates (
    update_id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL
);
CREATE TABLE werewolf_games (
    group_id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL,
    type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'lobby',
    phase TEXT NOT NULL DEFAULT 'night',
    phase_end_ts INTEGER NOT NULL DEFAULT 0,
    pot INTEGER NOT NULL DEFAULT 0,
    last_action_ts INTEGER NOT NULL DEFAULT 0,
    warning_sent INTEGER DEFAULT 0
, lobby_message_ids TEXT);
CREATE TABLE werewolf_players (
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
CREATE TABLE werewolf_actions (
    group_id TEXT NOT NULL,
    voter_id TEXT NOT NULL,
    target_id TEXT,
    action_type TEXT NOT NULL, 
    created_at INTEGER NOT NULL,
    PRIMARY KEY (group_id, voter_id, action_type),
    FOREIGN KEY (group_id) REFERENCES werewolf_games(group_id) ON DELETE CASCADE
);
CREATE TABLE blackjack_games (
    user_id TEXT PRIMARY KEY,
    deck TEXT NOT NULL, 
    player_hand TEXT NOT NULL, 
    dealer_hand TEXT NOT NULL, 
    cost INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE polls (
    group_id TEXT PRIMARY KEY,
    creator_id TEXT NOT NULL,
    title TEXT NOT NULL,
    is_anonymous INTEGER NOT NULL DEFAULT 1,
    options TEXT NOT NULL, 
    created_at INTEGER NOT NULL
);
CREATE TABLE poll_votes (
    group_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    option_index INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (group_id, user_id),
    FOREIGN KEY (group_id) REFERENCES polls(group_id) ON DELETE CASCADE
);
CREATE TABLE poll_messages (
    group_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    PRIMARY KEY (group_id, user_id),
    FOREIGN KEY (group_id) REFERENCES polls(group_id) ON DELETE CASCADE
);
CREATE TABLE pending_gifts (
    user_id TEXT PRIMARY KEY,
    target_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE blackjack_tables (
    table_id TEXT PRIMARY KEY,
    group_id TEXT,
    host_id TEXT NOT NULL,
    status TEXT NOT NULL, 
    current_player_idx INTEGER NOT NULL DEFAULT 0,
    deck TEXT NOT NULL, 
    dealer_hand TEXT NOT NULL, 
    bet_amount INTEGER NOT NULL,
    last_action_ts INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE blackjack_players (
    table_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    hand TEXT NOT NULL, 
    status TEXT NOT NULL, 
    lobby_message_id TEXT,
    PRIMARY KEY (table_id, user_id),
    FOREIGN KEY (table_id) REFERENCES blackjack_tables(table_id) ON DELETE CASCADE
);
CREATE TABLE jail_sentences (
					user_id TEXT PRIMARY KEY,
					jail_id TEXT,
					expires_at INTEGER,
					original_group_id TEXT
				);
CREATE TABLE jail_votes (
					group_id TEXT,
					target_id TEXT,
					voter_id TEXT,
					created_at INTEGER,
					PRIMARY KEY(group_id, target_id, voter_id)
				);
CREATE TABLE party_bans (
					room_id TEXT,
					user_id TEXT,
					banned_at INTEGER,
					PRIMARY KEY(room_id, user_id)
				);
CREATE TABLE party_mutes (
					room_id TEXT,
					user_id TEXT,
					muted_at INTEGER,
					PRIMARY KEY(room_id, user_id)
				);
CREATE TABLE party_rsvps (
					room_id TEXT,
					user_id TEXT,
					joined_at INTEGER,
					PRIMARY KEY(room_id, user_id)
				);
CREATE TABLE user_transactions (
				user_id TEXT,
				amount INTEGER,
				type TEXT,
				created_at INTEGER
			, target_id TEXT);
CREATE TABLE support_tickets (admin_message_id TEXT PRIMARY KEY, user_id TEXT, created_at INTEGER);
CREATE TABLE poker_tables (
					room_id TEXT PRIMARY KEY,
					host_id TEXT,
					status TEXT,
					pot INTEGER,
					current_bet INTEGER,
					turn_user_id TEXT,
					deck TEXT,
					community_cards TEXT,
					dealer_idx INTEGER,
					small_blind INTEGER,
					big_blind INTEGER,
					last_action_ts INTEGER
				);
CREATE TABLE poker_players (
					room_id TEXT,
					user_id TEXT,
					name TEXT,
					stack INTEGER,
					bet INTEGER,
					status TEXT,
					seat_idx INTEGER,
					cards TEXT,
					PRIMARY KEY(room_id, user_id)
				);
CREATE TABLE user_no_trans (
				user_id TEXT,
				target_id TEXT,
				PRIMARY KEY(user_id, target_id)
			);
CREATE TABLE masquerade_games (
					room_id TEXT PRIMARY KEY,
					host_id TEXT,
					status TEXT,
					created_at INTEGER,
					last_action_ts INTEGER
				, current_target_id TEXT, round INTEGER, pot INTEGER, lobby_message_ids TEXT);
CREATE TABLE masquerade_players (
					room_id TEXT,
					user_id TEXT,
					name TEXT,
					mock_user_id TEXT,
					real_profile_json TEXT,
					PRIMARY KEY(room_id, user_id)
				);
CREATE TABLE masquerade_votes (
					room_id TEXT,
					voter_id TEXT,
					target_mask_id TEXT,
					guessed_user_id TEXT,
					PRIMARY KEY(room_id, voter_id, target_mask_id)
				);
CREATE TABLE bet_events (
					id TEXT PRIMARY KEY,
					room_id TEXT,
					creator_id TEXT,
					title TEXT,
					options TEXT,
					status TEXT,
					winning_option_index INTEGER,
					total_pool INTEGER,
					created_at INTEGER
				);
CREATE TABLE user_bets (
					event_id TEXT,
					user_id TEXT,
					option_index INTEGER,
					amount INTEGER,
					created_at INTEGER,
					PRIMARY KEY(event_id, user_id)
				);
CREATE TABLE user_gifts (
				user_id TEXT,
				gift_id TEXT,
				count INTEGER,
				PRIMARY KEY(user_id, gift_id)
			);
CREATE TABLE clubs (
					id TEXT PRIMARY KEY,
					owner_id TEXT,
					title TEXT,
					balance INTEGER DEFAULT 0,
					price_day INTEGER DEFAULT 5,
					price_week INTEGER DEFAULT 25,
					price_month INTEGER DEFAULT 75,
					price_lifetime INTEGER DEFAULT 500,
					created_at INTEGER
				);
CREATE TABLE club_employees (
					club_id TEXT,
					user_id TEXT,
					salary INTEGER DEFAULT 100,
					last_paid_at INTEGER DEFAULT 0,
					PRIMARY KEY(club_id, user_id)
				);
CREATE TABLE club_memberships (
					club_id TEXT,
					user_id TEXT,
					expires_at INTEGER,
					PRIMARY KEY(club_id, user_id)
				);
CREATE TABLE club_messages_count (
					club_id TEXT,
					user_id TEXT,
					msg_count INTEGER DEFAULT 0,
					PRIMARY KEY(club_id, user_id)
				);
CREATE TABLE user_reports (
					target_id TEXT,
					reporter_id TEXT,
					reason TEXT,
					created_at INTEGER,
					PRIMARY KEY(target_id, reporter_id)
				);
CREATE TABLE user_sessions (
    session_id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL,
    last_active INTEGER DEFAULT (strftime('%s', 'now') * 1000),
    expires_at INTEGER NOT NULL,
    ip_address TEXT,
    user_agent TEXT,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE room_messages (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			room_id TEXT,
			sender_id TEXT,
			sender_name TEXT,
			text TEXT,
			created_at INTEGER
		);
DELETE FROM sqlite_sequence;
CREATE INDEX idx_updated_at ON kv_store(updated_at);
CREATE INDEX idx_banned_at ON banned_users(banned_at);
CREATE INDEX idx_users_bot_id ON users(bot_id);
CREATE INDEX idx_msg_maps_global ON message_maps(global_id);
CREATE UNIQUE INDEX idx_users_telegram_id ON users(telegram_id);
CREATE UNIQUE INDEX idx_users_email ON users(email);
