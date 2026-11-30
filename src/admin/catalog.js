// src/admin/catalog.js
//
// Every staff command, in one place. The Telegram help menus (/admin, /mod) and
// the web admin's Tools tab are built from this list, so they always match.
//
//   cmd      the subcommand (/admin <cmd> …, or /mod <cmd> … for source 'mod')
//   group    where it's listed
//   role     'mod' (moderators and admins) or 'admin'
//   args     what it takes, in order: user (any id, alias or nickname), room,
//            number, text (the rest of the line), choice
//   confirm  a warning shown before running it (changes data or messages people)
//   legacy   one-off migrations and campaigns: still runnable on Telegram, not
//            listed and not on the web

export const GROUPS = [
	{ id: 'users', label: 'Users' },
	{ id: 'moderation', label: 'Moderation' },
	{ id: 'radar', label: 'Live radar' },
	{ id: 'stats', label: 'Stats & reports' },
	{ id: 'rooms', label: 'Rooms, parties & clubs' },
	{ id: 'comms', label: 'Messages & rewards' },
	{ id: 'system', label: 'Maintenance' },
];

const user = (label = 'User') => ({ name: 'user', label, kind: 'user' });
const room = (label = 'Room id') => ({ name: 'room', label, kind: 'room' });
const num = (name, label, optional = false) => ({ name, label, kind: 'number', optional });
const text = (name, label, optional = false) => ({ name, label, kind: 'text', optional });

export const COMMANDS = [
	// --- Users ---
	{ cmd: 'user', group: 'users', role: 'mod', args: [user()], desc: 'Everything about one account: ids, profile, economy, stats, friends, state.' },
	{ cmd: 'search', group: 'users', role: 'mod', args: [text('query', 'Name, id or alias')], desc: 'Find accounts by nickname, temporary name or id.' },
	{ cmd: 'users', group: 'users', role: 'admin', args: [num('page', 'Page', true)], desc: 'All accounts, newest first.' },
	{ cmd: 'active', group: 'users', role: 'admin', args: [], desc: 'The 15 most recently active accounts, with ghost mode.' },
	{ cmd: 'locate', group: 'users', role: 'mod', args: [user()], desc: 'Where someone is right now: state, room, partner.' },
	{ cmd: 'ledger', group: 'users', role: 'admin', args: [user()], desc: 'Their coin transactions.' },
	{ cmd: 'blocks', group: 'users', role: 'mod', args: [user()], desc: 'Who they blocked, and who blocked them.' },
	{ cmd: 'blockcheck', group: 'users', role: 'mod', args: [user('First user'), { ...user('Second user'), name: 'user2' }], desc: 'Whether two people block each other.' },
	{ cmd: 'forensic', group: 'users', role: 'admin', args: [user()], desc: 'How their karma and trust score are made up.' },
	{ cmd: 'badges', group: 'users', role: 'admin', args: [{ ...user(), optional: true }], desc: "A user's titles, or every title that exists." },
	{ cmd: 'givebadge', group: 'users', role: 'admin', args: [user(), text('badge', 'Title key, e.g. title_welcomer')], desc: 'Give a title and equip it.', confirm: 'Gives the title to this user.' },
	{ cmd: 'rembadge', group: 'users', role: 'admin', args: [user(), text('badge', 'Title key')], desc: 'Take a title away.', confirm: 'Removes the title.' },
	{ cmd: 'resetname', group: 'users', role: 'mod', args: [user()], desc: 'Reset a nickname that breaks the rules (they are told).', confirm: 'Resets their nickname and notifies them.' },
	{ cmd: 'grant', group: 'users', role: 'admin', args: [user(), num('amount', 'Coins (negative to take)')], desc: 'Give or take coins.', confirm: "Changes this user's coins." },
	{ cmd: 'makemod', group: 'users', role: 'admin', args: [user()], desc: 'Make someone a moderator.', confirm: 'Gives this user moderator powers.' },
	{ cmd: 'removemod', group: 'users', role: 'admin', args: [user()], desc: 'Remove moderator powers.', confirm: 'Removes moderator powers.' },
	{ cmd: 'mods', group: 'users', role: 'admin', args: [], desc: 'All moderators and admins.' },
	{ cmd: 'linkref', group: 'users', role: 'admin', args: [user('Inviter or recruit'), { ...user('The other one'), name: 'user2' }], desc: 'Credit a referral by hand (the older account is the inviter).', confirm: 'Credits the referral and pays the reward.' },
	{ cmd: 'rewardpendingrefs', group: 'users', role: 'admin', args: [], desc: 'Pay out referrals that finished signing up but were never rewarded.', confirm: 'Pays every pending referral reward.' },
	{ cmd: 'checkblocked', group: 'users', role: 'admin', args: [], desc: 'Accounts that blocked the Telegram bot (deactivated).' },
	{ cmd: 'repair', group: 'users', role: 'admin', args: [user()], desc: 'Unstick an account: clears a broken chat, room or queue state.', confirm: "Resets this user's chat state." },

	// --- Moderation ---
	{ cmd: 'reports', group: 'moderation', role: 'mod', source: 'mod', args: [], desc: 'People with open reports, most reported first.' },
	{ cmd: 'shoutouts', group: 'moderation', role: 'mod', source: 'mod', args: [], desc: 'Shoutouts waiting for review.' },
	{ cmd: 'bans', group: 'moderation', role: 'mod', args: [], desc: 'Banned accounts and why.' },
	{ cmd: 'jailed', group: 'moderation', role: 'mod', args: [], desc: "Who's in jail and until when." },
	{ cmd: 'ban', group: 'moderation', role: 'mod', args: [user(), text('reason', 'Reason', true)], desc: 'Ban and kick an account.', confirm: 'Bans this account. They can be unbanned later.' },
	{ cmd: 'unban', group: 'moderation', role: 'mod', args: [user()], desc: 'Lift a ban (they are told).' },
	{ cmd: 'jail', group: 'moderation', role: 'mod', args: [user()], desc: 'Jail until released.', confirm: 'Sends this user to jail until someone releases them.' },
	{ cmd: 'unjail', group: 'moderation', role: 'mod', args: [user()], desc: 'Release from jail early.' },
	{ cmd: 'forgive', group: 'moderation', role: 'mod', args: [user()], desc: 'Clear the reports against someone.', confirm: 'Deletes all reports against this user.' },
	{ cmd: 'summon', group: 'moderation', role: 'mod', args: [user()], desc: 'Start a private 1-on-1 with them (ends what they are doing).', confirm: 'Ends their current chat and connects them with you.', web: 'native' },

	// --- Live radar ---
	{ cmd: 'queue', group: 'radar', role: 'mod', args: [], desc: 'Who is waiting for a 1-on-1 right now, and for how long.' },
	{ cmd: 'chats', group: 'radar', role: 'admin', args: [], desc: 'The 1-on-1s happening right now.' },
	{ cmd: 'lobbies', group: 'radar', role: 'mod', args: [], desc: 'Search queues by gender, and how full every lobby is.' },
	{ cmd: 'waits', group: 'radar', role: 'admin', args: [num('days', 'Days (default 7)', true)], desc: 'How waiting for a 1-on-1 goes: matched, via "Say hi", median wait, gave up.' },

	// --- Stats & reports ---
	{ cmd: 'stats', group: 'stats', role: 'admin', args: [], desc: 'The overall numbers: accounts, activity, growth.' },
	{ cmd: 'activity', group: 'stats', role: 'admin', args: [], desc: 'When people are active, by hour and day.' },
	{ cmd: 'velocity', group: 'stats', role: 'admin', args: [], desc: 'Sign-ups and retention over time.' },
	{ cmd: 'behavior', group: 'stats', role: 'admin', args: [], desc: 'What people do in their first sessions.' },
	{ cmd: 'geo', group: 'stats', role: 'admin', args: [], desc: 'Where people are from.' },
	{ cmd: 'gender', group: 'stats', role: 'admin', args: [], desc: 'Gender and age mix, and who searches for whom.' },
	{ cmd: 'interests', group: 'stats', role: 'admin', args: [], desc: 'The most common interests.' },
	{ cmd: 'social', group: 'stats', role: 'admin', args: [], desc: 'Friends, ratings and gifts across the community.' },
	{ cmd: 'reputation', group: 'stats', role: 'admin', args: [], desc: 'Karma tiers, the best and worst rated.' },
	{ cmd: 'badgestats', group: 'stats', role: 'admin', args: [], desc: 'Which titles people own and wear.' },
	{ cmd: 'economy', group: 'stats', role: 'admin', args: [], desc: 'Coins in and out, arcade profit, wealth distribution.' },
	{ cmd: 'liquidity', group: 'stats', role: 'admin', args: [], desc: 'How many coins are in circulation and where.' },
	{ cmd: 'leaderboard', group: 'stats', role: 'admin', args: [], desc: 'The richest accounts.' },
	{ cmd: 'referrals', group: 'stats', role: 'admin', args: [], desc: 'Who brings in new people.' },
	{ cmd: 'alerts', group: 'stats', role: 'admin', args: [], desc: 'Recent match-alert campaigns and how they did.' },

	// --- Rooms, parties & clubs ---
	{ cmd: 'groups', group: 'rooms', role: 'mod', args: [num('page', 'Page', true)], desc: 'All rooms and how many are in each.' },
	{ cmd: 'group', group: 'rooms', role: 'mod', args: [room()], desc: "One room's members and settings." },
	{ cmd: 'groupkick', group: 'rooms', role: 'mod', args: [room(), user()], desc: 'Remove someone from a room.', confirm: 'Removes this user from the room.' },
	{ cmd: 'groupdel', group: 'rooms', role: 'admin', args: [room()], desc: 'Close a room (everyone is moved out).', confirm: 'Closes the room for everyone in it.' },
	{ cmd: 'groupsize', group: 'rooms', role: 'admin', args: [room(), num('size', 'Max members')], desc: 'Change how many people a room allows.' },
	{ cmd: 'pull', group: 'rooms', role: 'admin', args: [user(), room()], desc: 'Move someone into a room.', confirm: 'Moves this user into the room.' },
	{ cmd: 'blastparty', group: 'rooms', role: 'admin', args: [room('Party id')], desc: 'Invite everyone to a party.', confirm: 'Messages every user about this party.' },
	{ cmd: 'formgroup', group: 'rooms', role: 'admin', args: [], desc: 'Group the people waiting for a match into a room.', confirm: 'Moves waiting people into a new room.' },
	{ cmd: 'summonall', group: 'rooms', role: 'admin', args: [], desc: 'Bring idle people into the Lounge.', confirm: 'Moves idle users into the Lounge.' },
	{ cmd: 'restrictgroups', group: 'rooms', role: 'admin', args: [], desc: 'Move everyone out of small groups into the lobbies.', confirm: 'Moves everyone in groups into lobbies.' },
	{ cmd: 'fixrosters', group: 'rooms', role: 'admin', args: [], desc: "Rebuild room member lists from people's states." },
	{ cmd: 'tggroups', group: 'rooms', role: 'mod', args: [], desc: 'Telegram groups connected to PureTalk: visibility, audience, activity.' },
	{ cmd: 'tgdisconnect', group: 'rooms', role: 'mod', args: [room('Group room id (tg_…)')], desc: "Disconnect a Telegram group from PureTalk (its admins can reconnect).", confirm: 'Disconnects the group and moves PureTalk people out of its room.' },
	{ cmd: 'clubs', group: 'rooms', role: 'admin', args: [num('page', 'Page', true)], desc: 'Clubs and businesses.' },
	{ cmd: 'clubinfo', group: 'rooms', role: 'admin', args: [room('Club id')], desc: "One club's details and staff." },
	{ cmd: 'delclub', group: 'rooms', role: 'admin', args: [room('Club id')], desc: 'Delete a club.', confirm: 'Deletes the club.' },

	// --- Messages & rewards ---
	{ cmd: 'broadcast', group: 'comms', role: 'admin', args: [text('message', 'Message (HTML allowed)')], desc: 'Send a message to every active account.', confirm: 'Messages every user. This cannot be undone.' },
	{ cmd: 'airdrop', group: 'comms', role: 'admin', args: [num('amount', 'Coins each'), text('message', 'Message', true)], desc: 'Give every active account coins, with a message.', confirm: 'Gives coins to every user and messages them.' },
	{ cmd: 'startcontest', group: 'comms', role: 'admin', args: [], desc: 'Start a 5-day referral contest on the leaderboard.', confirm: 'Starts a referral contest and resets its standings.' },

	// --- Maintenance ---
	{ cmd: 'sick', group: 'system', role: 'admin', args: [], desc: 'Health check: rooms and states that look broken.' },
	{ cmd: 'audit', group: 'system', role: 'admin', args: [], desc: 'Deep check of rosters and user states.' },
	{ cmd: 'clean', group: 'system', role: 'admin', args: [], desc: 'Remove empty rooms.', confirm: 'Deletes empty rooms.' },
	{ cmd: 'fixrooms', group: 'system', role: 'admin', args: [], desc: 'Restore room member lists from the database.', confirm: 'Rewrites room member lists.' },
	{ cmd: 'recalc', group: 'system', role: 'admin', args: [], desc: 'Recalculate derived numbers (counts, stats).', confirm: 'Recalculates stored counters.' },
	{ cmd: 'vacuum', group: 'system', role: 'admin', args: [], desc: 'Delete expired temporary data.', confirm: 'Deletes expired temporary rows.' },

	// --- Legacy: one-off migrations and campaigns (Telegram only, not listed) ---
	...['migrateuuids', 'detox', 'recover', 'migratelocations', 'idmap', 'clean_economy', 'cleanup', 'testheartbeat', 'promptlocations', 'pulse', 'refcampaign', 'roomactivity'].map((cmd) => ({
		cmd,
		group: 'system',
		role: 'admin',
		args: [],
		legacy: true,
		desc: 'One-off migration or campaign.',
	})),
];

// /mod understands these (some with its own wording); everything else is /admin.
// ("queue" is the 1-on-1 waiting queue everywhere; shoutout review is "shoutouts".)
export const MOD_COMMANDS = new Set(['user', 'search', 'find', 'reports', 'shoutouts', 'bans', 'ban', 'unban', 'jail', 'unjail', 'release', 'forgive', 'summon']);

export function commandsFor(role, { includeLegacy = false } = {}) {
	return COMMANDS.filter((c) => (includeLegacy || !c.legacy) && (role === 'admin' || c.role === 'mod'));
}

export function findCommand(cmd) {
	const aliases = { find: 'search', release: 'unjail', clearreports: 'forgive', promote: 'makemod', lobby: 'lobbies', '1v1s': 'chats', deleteclub: 'delclub', ghosts: 'active', monitoring: 'active' };
	const name = aliases[cmd] || cmd;
	return COMMANDS.find((c) => c.cmd === name) || null;
}

/** How to type a command on Telegram for this role. */
export function usage(c, role) {
	const prefix = role === 'admin' && c.source !== 'mod' ? '/admin' : '/mod';
	const args = c.args.map((a) => (a.optional ? `[${a.label.toLowerCase()}]` : `&lt;${a.label.toLowerCase()}&gt;`)).join(' ');
	return `${prefix} ${c.cmd}${args ? ' ' + args : ''}`;
}

/**
 * The Telegram help for a role, grouped, built from the catalog. Several
 * messages (Telegram allows 4096 characters each), or one group's if `groupId`.
 */
export function helpText(role, groupId = null) {
	const list = commandsFor(role);
	const head = role === 'admin' ? '🛠 <b>Admin tools</b>' : '🛡️ <b>Moderator tools</b>';
	const intro = `${head}\n<i>A user can be a uuid, a u_ alias, a Telegram id or a nickname. All of this is in the web admin too (Tools).</i>\n`;
	const parts = [];
	let txt = intro;
	for (const g of GROUPS) {
		if (groupId && g.id !== groupId) continue;
		const cmds = list.filter((c) => c.group === g.id);
		if (!cmds.length) continue;
		let block = `\n<b>${g.label}</b>\n`;
		for (const c of cmds) block += `• <code>${usage(c, role)}</code>: ${c.desc}\n`;
		if (txt.length + block.length > 3800) {
			parts.push(txt);
			txt = '';
		}
		txt += block;
	}
	if (txt) parts.push(txt);
	return parts;
}
