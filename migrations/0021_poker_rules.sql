-- Poker: per-hand contributions (side pots), who has acted this street,
-- players leaving mid-hand, minimum raise, and the table card message per viewer.
ALTER TABLE poker_players ADD COLUMN committed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE poker_players ADD COLUMN acted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE poker_players ADD COLUMN left_table INTEGER NOT NULL DEFAULT 0;
ALTER TABLE poker_tables ADD COLUMN min_raise INTEGER NOT NULL DEFAULT 2;
ALTER TABLE poker_tables ADD COLUMN message_ids TEXT;
ALTER TABLE poker_tables ADD COLUMN hand_no INTEGER NOT NULL DEFAULT 0;
