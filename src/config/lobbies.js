// Every room PureTalk ships with. Which of them an instance offers (plus its own
// custom rooms) is chosen in the admin setup; see config/instance.js.
export const BUILTIN_LOBBIES = [
	{ id: 'global_sfw_lounge', name_key: 'lobby_name_lounge', type: 'sfw' },
	{
		id: 'lobby_tech_sfw',
		name_key: 'lobby_name_tech',
		type: 'sfw',
		canAccess: (u) => u.profile?.interests?.includes('code'),
	},
	{
		id: 'lobby_game_sfw',
		name_key: 'lobby_name_gaming',
		type: 'sfw',
		// THE GATE:
		canAccess: (u) => u.profile?.interests?.includes('game'),
	},
	{
		id: 'lobby_anime_sfw',
		name_key: 'lobby_name_anime',
		type: 'sfw',
		canAccess: (u) => u.profile?.interests?.includes('anime'),
	},
	{
		id: 'lobby_meme_sfw',
		name_key: 'lobby_name_meme',
		type: 'sfw',
		canAccess: (u) => u.profile?.interests?.includes('meme'),
	},
	{
		id: 'lobby_deep_sfw',
		name_key: 'lobby_name_deep',
		type: 'sfw',
		canAccess: (u) => u.profile?.interests?.includes('psych') || u.profile?.interests?.includes('phil'),
	},
	{
		id: 'lobby_music_sfw',
		name_key: 'lobby_name_music',
		type: 'sfw',
		canAccess: (u) => u.profile?.interests?.includes('music'),
	},
	{
		id: 'lobby_movie_sfw',
		name_key: 'lobby_name_movie',
		type: 'sfw',
		canAccess: (u) => u.profile?.interests?.includes('movie'),
	},
	{
		id: 'lobby_romance_sfw',
		name_key: 'lobby_name_romance',
		type: 'sfw',
		canAccess: (u) => u.profile?.interests?.includes('break') || u.profile?.interests?.includes('date'),
	},
	{
		id: 'lobby_ladies_sfw',
		name_key: 'lobby_name_ladies',
		type: 'sfw',
		canAccess: (u) => u.profile?.gender === 'w',
	},

	{
		id: 'lobby_teens_sfw',
		name_key: 'lobby_name_teens',
		type: 'sfw',
		// 🎯 SAFETY GATE: Only allows users aged 13 to 17. Adults are strictly barred.
		canAccess: (u) => {
			const age = parseInt(u.profile?.age, 10);
			return !isNaN(age) && age >= 13 && age <= 17;
		},
	},

	{
		id: 'lobby_asia_sfw',
		name_key: 'lobby_name_asia',
		type: 'sfw',
		canAccess: (u) => u.profile?.location?.continent === 'Asia',
	},
	{
		id: 'lobby_europe_sfw',
		name_key: 'lobby_name_europe',
		type: 'sfw',
		canAccess: (u) => u.profile?.location?.continent === 'Europe',
	},
	{
		id: 'lobby_namerica_sfw',
		name_key: 'lobby_name_namerica',
		type: 'sfw',
		canAccess: (u) => u.profile?.location?.continent === 'North America',
	},

	// --- COUNTRY LOBBIES (SFW) ---
	{
		id: 'lobby_india_sfw',
		name_key: 'lobby_name_india',
		type: 'sfw',
		canAccess: (u) => u.profile?.location?.countryCode === 'IN',
	},
	{
		id: 'lobby_usa_sfw',
		name_key: 'lobby_name_usa',
		type: 'sfw',
		canAccess: (u) => u.profile?.location?.countryCode === 'US',
	},
	{
		id: 'lobby_germany_sfw',
		name_key: 'lobby_name_germany',
		type: 'sfw',
		canAccess: (u) => u.profile?.location?.countryCode === 'DE',
	},
	{
		id: 'lobby_italy_sfw',
		name_key: 'lobby_name_italy',
		type: 'sfw',
		canAccess: (u) => u.profile?.location?.countryCode === 'IT',
	},

	{
		id: 'lobby_indonesia_sfw',
		name_key: 'lobby_name_indonesia',
		type: 'sfw',
		canAccess: (u) => u.profile?.location?.countryCode === 'ID',
	},
	{
		id: 'lobby_turkey_sfw',
		name_key: 'lobby_name_turkey',
		type: 'sfw',
		canAccess: (u) => u.profile?.location?.countryCode === 'TR',
	},
	{
		id: 'lobby_saudi_sfw',
		name_key: 'lobby_name_saudi',
		type: 'sfw',
		canAccess: (u) => u.profile?.location?.countryCode === 'SA',
	},
	{
		id: 'lobby_philippines_sfw',
		name_key: 'lobby_name_philippines',
		type: 'sfw',
		canAccess: (u) => u.profile?.location?.countryCode === 'PH',
	},

	{ id: 'global_nsfw_den', name_key: 'lobby_name_den', type: 'nsfw' },

	{ id: 'global_nsfw_xxx', name_key: 'lobby_name_xxx', type: 'nsfw' },

	{ id: 'lobby_lgbt_nsfw', name_key: 'lobby_name_lgbt', type: 'nsfw' },

	{
		id: 'lobby_casino_nsfw',
		name_key: 'lobby_name_casino',
		type: 'nsfw',
		allowSingleplayer: true,
		allowMultiplayer: true,
	},

	{
		id: 'lobby_casino_sfw',
		name_key: 'lobby_name_casino',
		type: 'sfw',
		allowSingleplayer: true,
		allowMultiplayer: true,
	},

	{
		id: 'sfw_jail',
		name_key: 'lobby_name_sfw_jail',
		type: 'sfw',
		canAccess: (u) => u.isAdmin || u.isMod, // 🎯 VISIBILITY GATE: Only visible to Admins/Mods [3]
	},
	{
		id: 'nsfw_jail',
		name_key: 'lobby_name_nsfw_jail',
		type: 'nsfw',
		canAccess: (u) => u.isAdmin || u.isMod, // 🎯 VISIBILITY GATE: Only visible to Admins/Mods [3]
	},
];

// The rooms this instance offers right now: the built-ins, narrowed down and
// extended by the instance settings (applyInstanceSettings edits it in place, so
// every importer sees the current list).
export const PERMANENT_LOBBIES = [...BUILTIN_LOBBIES];

export function getLobbyIds() {
	return PERMANENT_LOBBIES.map((l) => l.id);
}

/**
 * Dynamic Rule Engine: Resolves game capability flags for active rooms.
 * Defaults to true for 1-on-1s, temporary rooms, and parties.
 */
export function getLobbyRule(lobbyId, ruleKey) {
	if (!lobbyId) return true; // Default to true for 1v1s, etc.

	const lobby = PERMANENT_LOBBIES.find((l) => l.id === lobbyId);
	if (!lobby) return true; // Not a permanent lobby (e.g. party, temporary groups) -> always allowed

	// It IS a permanent lobby! Apply default fallbacks:
	if (ruleKey === 'allowSingleplayer') {
		// Singleplayer is disabled by default in permanent lobbies.
		// Only allowed if explicitly set to true (like on the Casino lobby).
		return lobby.allowSingleplayer === true;
	}

	if (ruleKey === 'allowMultiplayer') {
		// Multiplayer is enabled by default in permanent lobbies,
		// unless explicitly set to false (like on the Casino lobby).
		return lobby.allowMultiplayer !== false;
	}

	return true;
}

/** Which list a lobby belongs in: general (lounges), regions or topics; 18+ lobbies are 'nsfw'. */
export function lobbyCategory(lobby) {
	if (lobby.type === 'nsfw') return 'nsfw';
	if (lobby.custom || /global_|_jail/.test(lobby.id)) return 'general';
	if (/_(asia|europe|namerica|india|usa|germany|italy|indonesia|turkey|saudi|philippines)/.test(lobby.id)) return 'regions';
	return 'topics';
}
