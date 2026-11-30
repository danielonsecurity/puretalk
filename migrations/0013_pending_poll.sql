-- Migration number: 0013 	 2026-06-04T15:46:15.028Z
ALTER TABLE users ADD COLUMN pending_poll TEXT;
