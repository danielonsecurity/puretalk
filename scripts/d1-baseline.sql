-- Marks the migrations already contained in schema.sql (0001-0017) as applied, the way
-- src/platform/node/migrate.js does for a new SQLite database. For a fresh D1 database:
--   wrangler d1 execute puretalk-db --remote --file schema.sql
--   wrangler d1 execute puretalk-db --remote --file scripts/d1-baseline.sql
--   wrangler d1 migrations apply puretalk-db --remote
CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0001_init_schema.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0002_add_mod_admin_columns.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0003_add_setup_completed.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0004_create_rating_cooldowns_table.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0005_create_room_game_states_table.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0006_create_poke_cooldowns_table.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0007_create_matching_skip_tables.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0008_create_generic_cooldowns_table.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0009_add_last_victim_id_to_rooms.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0010_create_arcade_kings_and_seen_updates_tables.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0011_active_sessions.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0012_werewolf_lobbies.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0013_pending_poll.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0014_blackjack.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0015_parties.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0016_location.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0017_add_web_auth.sql');
