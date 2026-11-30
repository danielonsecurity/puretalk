// src/lib/db.js

export * from './db/legacy.js';
export * from './db/users.js';
export * from './db/rooms.js';
export * from './db/bans.js';
export * from './db/messages.js';
export * from './db/economy.js';
export * from './db/upsert.js';
export * from './db/inbox.js';
export * from './db/shoutouts.js';
export * from './db/jail.js';
export * from './db/party_mod.js';
export * from './db/poker.js';
export * from './db/masquerade.js';
export * from './db/betting.js';
export * from './db/clubs.js';

// Legacy Aliases for Seamless Incremental Migration
import { getDb, putDb, delDb } from './db/legacy.js';
export { getDb as getKV, putDb as putKV, delDb as delKV };
