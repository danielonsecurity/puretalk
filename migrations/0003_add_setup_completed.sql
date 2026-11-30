-- Migration number: 0003 	 2026-06-04T09:39:13.574Z
ALTER TABLE users ADD COLUMN setup_completed INTEGER DEFAULT 0;
