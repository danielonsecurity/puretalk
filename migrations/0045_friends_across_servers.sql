-- Friends on other servers (src/platform/federation/friends.js): requests waiting for an answer.
CREATE TABLE IF NOT EXISTS fed_friend_requests (
    user_id TEXT NOT NULL,       -- who it is about here
    stand_in TEXT NOT NULL,      -- the person on the other server
    direction TEXT NOT NULL,     -- 'out': asked from here; 'in': asked from there
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, stand_in, direction)
);
