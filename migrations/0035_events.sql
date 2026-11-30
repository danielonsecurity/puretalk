-- Events and the schedule (src/core/events.js): a title, a time, a place (a party room
-- made for it, a lobby, a club or a Telegram group's room) and an activity, with RSVPs.
CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    series_id TEXT,                       -- repeats share one
    host_id TEXT NOT NULL,
    title TEXT NOT NULL,
    activity TEXT NOT NULL DEFAULT 'hangout', -- hangout, werewolf, poker, masquerade, spin
    place_kind TEXT NOT NULL,             -- party, lobby, club, tg
    room_id TEXT,                         -- the room (for party: made 15 min before)
    type TEXT NOT NULL DEFAULT 'sfw',     -- sfw, nsfw
    starts_at INTEGER NOT NULL,
    repeat TEXT NOT NULL DEFAULT 'none',  -- none, daily, weekly
    status TEXT NOT NULL DEFAULT 'scheduled', -- pending, scheduled, live, done, cancelled, rejected, expired
    is_private INTEGER NOT NULL DEFAULT 0, -- invite-only party: not on the schedule
    adult INTEGER NOT NULL DEFAULT 1,     -- adults see adults' events, teens see teens'
    reminded INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_time ON events (status, starts_at);
CREATE INDEX IF NOT EXISTS idx_events_host ON events (host_id);
CREATE TABLE IF NOT EXISTS event_rsvps (
    event_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (event_id, user_id)
);
-- Minutes ahead of UTC, set once by the user (Telegram) or by the browser (web).
ALTER TABLE users ADD COLUMN tz_offset INTEGER;
