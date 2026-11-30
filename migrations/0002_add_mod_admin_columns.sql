-- Migration number: 0002 	 2026-06-04T09:37:18.035Z
-- migrations/0002_add_mod_admin_columns.sql
ALTER TABLE users ADD COLUMN is_mod INTEGER DEFAULT 0;
ALTER TABLE users ADD COLUMN is_admin INTEGER DEFAULT 0;
