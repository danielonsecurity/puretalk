// src/config/constants.js

export const GENDERS = ['m', 'w', 'd', 'a']; // Man, Woman, Diverse, Anon

export const ALL_INTERESTS = [
	'game',
	'music',
	'movie',
	'tech',
	'sport',
	'art',
	'book',
	'anime',
	'travel',
	'food',
	'fit',
	'date',
	'psych',
	'phil',
	'meme',
	'lang',
	'code',
	'work',
	'party',
	'break',
];

export const MOODS = ['chill', 'vent', 'flirt', 'advice', 'meme', 'deep', 'chaos', 'time', 'friend', 'debate'];

export const BOUNDARY_PAIRS = [
	{ id: 'adult', nsfw: true },
	{ id: 'swear', nsfw: false },
	{ id: 'flirt', nsfw: false },
	{ id: 'txt', nsfw: true },
	{ id: 'pol', nsfw: false },
	{ id: 'rel', nsfw: false },
	{ id: 'deb', nsfw: false },
];

export const DEFAULT_BOUNDARIES = BOUNDARY_PAIRS.map((p) => `${p.id}_0`);
export const REPORT_REASONS = ['harass', 'spam', 'minor', 'nsfw', 'scam', 'hate', 'other'];

export const ICEBREAKERS_1V1_COUNT = 18;
export const ICEBREAKERS_GROUP_COUNT = 10;

export const NICK_ADJ = [
	'Brave',
	'Swift',
	'Calm',
	'Wild',
	'Bright',
	'Quiet',
	'Bold',
	'Sly',
	'Clever',
	'Lucky',
	'Fierce',
	'Gentle',
	'Silver',
	'Golden',
	'Mystic',
	'Vivid',
	'Eager',
	'Daring',
	'Zen',
	'Able',
	'Frosty',
	'Neon',
	'Lunar',
	'Solar',
	'Atomic',
	'Hidden',
	'Silent',
	'Alpha',
	'Beta',
	'Hyper',

	'Crimson',
	'Azure',
	'Emerald',
	'Amber',
	'Ivory',
	'Scarlet',
	'Cobalt',
	'Radiant',
	'Shining',
	'Glowing',
	'Electric',
	'Turbo',
	'Rapid',
	'Epic',
	'Prime',
	'Ultra',
	'Quantum',
	'Cosmic',
	'Galactic',
	'Infinite',

	'Ancient',
	'Nimble',
	'Fearless',
	'Steady',
	'Sharp',
	'Witty',
	'Curious',
	'Restless',
	'Playful',
	'Mighty',
	'Heroic',
	'Noble',
	'Royal',
	'Majestic',
	'Stoic',
	'Dynamic',
	'Agile',
	'Focused',
	'Patient',
	'Resolute',

	'Frozen',
	'Burning',
	'Stormy',
	'Thunderous',
	'Windy',
	'Oceanic',
	'Mountain',
	'Forest',
	'Desert',
	'Arctic',
	'Volcanic',
	'Celestial',

	'Cyber',
	'Digital',
	'Virtual',
	'Synthetic',
	'Encrypted',
	'Secure',
	'Binary',
	'Recursive',
	'Parallel',
	'Distributed',
	'Modular',
	'Adaptive',

	'Whimsical',
	'Mysterious',
	'Enigmatic',
	'Dreaming',
	'Wandering',
	'Roaming',
	'Vibrant',
	'Jovial',
	'Mellow',
	'Cheerful',
	'Optimistic',
];
export const NICK_NOUN = [
	'Tesla',
	'Darwin',
	'Curie',
	'Hopper',
	'Lovelace',
	'Turing',
	'Newton',
	'Sagan',
	'Einstein',
	'Galileo',

	'Hawk',
	'Eagle',
	'Wolf',
	'Tiger',
	'Panda',
	'Fox',
	'Falcon',
	'Raven',
	'Owl',
	'Bear',
	'Lynx',
	'Otter',
	'Jaguar',
	'Leopard',
	'Cobra',
	'Viper',

	'Orion',
	'Vega',
	'Nova',
	'Comet',
	'Meteor',
	'Nebula',
	'Quasar',
	'Pulsar',
	'Galaxy',
	'Cosmos',
	'Star',
	'Planet',
	'Asteroid',

	'Shadow',
	'Storm',
	'Bolt',
	'Pulse',
	'Pixel',
	'Vector',
	'Ghost',
	'Phantom',
	'Atlas',
	'Apollo',
	'Axiom',
	'Cipher',
	'Signal',
	'Beacon',
	'Kernel',
	'Circuit',
	'Protocol',
	'Matrix',
	'Node',

	'Voyager',
	'Explorer',
	'Nomad',
	'Pioneer',
	'Ranger',
	'Guardian',
	'Sentinel',
	'Keeper',
	'Scholar',
	'Inventor',
	'Architect',
	'Builder',

	'Dragon',
	'Phoenix',
	'Griffin',
	'Hydra',
	'Titan',
	'Kraken',
	'Pegasus',
	'Basilisk',

	'River',
	'Mountain',
	'Ocean',
	'Forest',
	'Thunder',
	'Blizzard',
	'Hurricane',
	'Tornado',
	'Volcano',

	'Chessmaster',
	'Strategist',
	'Analyst',
	'Engineer',
	'Scientist',
	'Hacker',
	'Navigator',
	'Pilot',
	'Captain',
	'Commander',
];

export const PARTY_TIME_OPTIONS = [
	{ label: 'party_time_now', mins: 0 },
	{ label: 'party_time_30m', mins: 30 },
	{ label: 'party_time_2h', mins: 120 },
	{ label: 'party_time_12h', mins: 720 },
	{ label: 'party_time_1d', mins: 1440 },
	{ label: 'party_time_2d', mins: 2880 },
	{ label: 'party_time_3d', mins: 4320 },
];

export const STREAK_CAP_DAYS = 6;
export const MAX_GROUP_SIZE = 5;
export const RATE_LIMIT_MSGS = 20;
export const RATE_LIMIT_WINDOW = 10;
export const AUTO_BAN_REPORTS = 3;
export const BOOST_DURATION_MS = 10 * 60 * 1000;
export const MAX_NICKNAME_LEN = 20;
export const MAX_BIO_LEN = 200;
export const MIN_AGE = 13;
export const MAX_AGE = 120;
export const SKIP_COOLDOWN_MS = 10 * 60 * 1000;
export const GROUP_ICEBREAKER_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const GROUP_STALE_PURGE_MS = 12 * 60 * 60 * 1000;
export const GROUP_LONELY_PURGE_MS = 30 * 60 * 1000;
export const GROUP_TINY_SILENCE_MS = 6 * 60 * 60 * 1000;
export const MAINTENANCE_COOLDOWN_MS = 20 * 60 * 60 * 1000;
export const MAX_PARTY_SIZE = 10; // the default capacity a party opens with
export const MIN_PARTY_CAPACITY = 2; // a host may set a capacity this small...
export const MAX_PARTY_CAPACITY = 100; // ...or this large; outside is clamped in

/** A party's chosen capacity, clamped to [MIN_PARTY_CAPACITY, MAX_PARTY_CAPACITY], or null for the default. */
export function clampPartyCapacity(value) {
	if (value === null || value === undefined || value === '') return null; // nothing chosen: use the default
	const n = Math.round(Number(value));
	if (!Number.isFinite(n) || n <= 0) return null;
	return Math.max(MIN_PARTY_CAPACITY, Math.min(MAX_PARTY_CAPACITY, n));
}
export const PARTY_INVITE_COOLDOWN_MS = 60 * 1000;
export const LOBBY_SFW_ID = 'global_sfw_lounge';
export const LOBBY_NSFW_ID = 'global_nsfw_den';
export const MAX_LOBBY_SIZE = 100;
export const LOBBY_LADIES_ID = 'lobby_ladies_sfw';

export const DAILY_ARCADE_LOSS_LIMIT = 100;
export const ARCADE_GAMES = {
	dice: {
		id: 'dice',
		name: 'game_name_dice',
		cost: 2,
		// RTP: 91.67% | House Edge: 8.33% (Max integer RTP for 2-coin games)
		payouts: { 6: 6, 5: 3, 4: 2 },
	},
	darts: {
		id: 'darts',
		name: 'game_name_darts',
		cost: 2,
		// RTP: 91.67% | House Edge: 8.33% (Max integer RTP for 2-coin games)
		payouts: { 6: 8, 5: 2, 4: 1 },
	},
	hoops: {
		id: 'hoops',
		name: 'game_name_hoops',
		cost: 4,
		// RTP: 95.00% | House Edge: 5.00% (Surgically calibrated for 1-5 limit!)
		payouts: { 5: 13, 4: 6 },
	},
	goal: {
		id: 'goal',
		name: 'game_name_goal',
		cost: 4,
		// RTP: 95.00% | House Edge: 5.00% (Surgically calibrated for 1-5 limit!)
		payouts: { 5: 13, 4: 4, 3: 2 },
	},
	bowling: {
		id: 'bowling',
		name: 'game_name_bowling',
		cost: 4,
		// RTP: 95.83% | House Edge: 4.17% (Max integer RTP for 4-coin, 6-outcome games)
		payouts: { 6: 15, 5: 6, 4: 2 },
	},
	slots: {
		id: 'slots',
		name: 'game_name_slots',
		cost: 6,
		// RTP: 95.31% | House Edge: 4.69% (Optimized to give high-roller thrills while acting as a sink)
		payouts: { jackpot: 180, threeKind: 30, twoKind: 4 },
	},
	blackjack: {
		id: 'blackjack',
		name: 'game_name_blackjack',
		cost: 10,
		// RTP: ~99.20% | House Edge: ~0.80% (Highly generous, but guarantees long-term house protection)
		payouts: { win: 20, blackjack: 23 },
	},
};

export const SPIN_COST = 2;
export const VOTE_WEIGHTS = { admin: 500, mod: 100, elite: 25, trusted: 10, neutral: 2, new: 1 };
export const GIFT_REP_BONUS = 0.02;

export const SHOUTOUT_TIERS = {
	flash: { id: 'flash', label: 'shout_tier_flash', price: 10, duration: 2 * 60 * 60 * 1000 },
	standard: { id: 'standard', label: 'shout_tier_standard', price: 25, duration: 24 * 60 * 60 * 1000 },
	billboard: { id: 'billboard', label: 'shout_tier_billboard', price: 200, duration: 7 * 24 * 60 * 60 * 1000 },
	bounty: { id: 'bounty', label: 'shout_tier_bounty', price: 50, isBounty: true },
};

export const TRUTH_COUNT_SFW = 250;
export const DARE_COUNT_SFW = 250;
export const TRUTH_COUNT_NSFW = 270;
export const DARE_COUNT_NSFW = 270;



export const ROOM_ACTIVITY_MIN_TIME_MS = 10 * 60 * 1000; // 10 minutes of active talking
export const ROOM_ACTIVITY_MIN_MSGS = 10; // Minimum of 10 messages within that window
export const ROOM_ALERT_COOLDOWN_MS = 3 * 60 * 60 * 1000; // 3-hour cooldown per room alert
export const USER_ROOM_ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6-hour cooldown per user to prevent annoyance
export const ROOM_ALERT_BATCH_SIZE = 10; // 10 users per batch
export const ROOM_ALERT_BATCH_SLEEP_MS = 3000; // 3-second sleep between batches to prevent Telegram 429s

export const JAIL_DURATION_MS = 30 * 60 * 1000; // 30 minutes
export const JAIL_VOTES_REQUIRED = 3;
export const JAIL_VOTE_EXPIRY_MS = 2 * 60 * 60 * 1000; // 2 hours

export const GROUP_INACTIVITY_KICK_MS = 2 * 24 * 60 * 60 * 1000; // 2 days
// An external bot whose program hasn't been connected this long leaves its rooms (platform/bots).
export const BOT_INACTIVITY_KICK_MS = 2 * 24 * 60 * 60 * 1000; // 2 days

// Append these variables to src/config/constants.js:
export const POKER_BUY_IN = 30;
export const POKER_SMALL_BLIND = 1;
export const POKER_BIG_BLIND = 2;
