// src/platform/bots/welcome.js
//
// WelcomeBot: built into the server (no token, no LLM). It sits in every lobby
// at once (bots can be in several rooms) and greets people who join, with a
// random line from a fixed list: friendly in SFW rooms, cheeky in 18+ ones.
// Off with WELCOME_BOT=off, or in the admin setup (instance setting welcomeBot).

import { instanceSettings } from '../../config/instance.js';

const SFW = [
	'Welcome, {name}! 👋 Grab a seat and say hi.',
	"Hey {name}, glad you're here! What's on your mind today?",
	'{name} just walked in 🎉 Say hello, everyone!',
	'Welcome to {room}, {name}! Jump in whenever you like.',
	'Look who\'s here: {name}! Make yourself at home 🛋️',
	"{name}, welcome aboard ✨ Tell us one thing you're into.",
	'A warm welcome to {name}! 🌟',
	'Hi {name}! 😊 The best chats start with a simple hello.',
	'Welcome, {name}! 🍵 Tea, coffee or chaos?',
	"{name} has arrived! 👋 What's the best thing that happened to you this week?",
	'Hey {name}! Pull up a chair, the conversation is just getting good.',
	'Welcome {name}! 🎈 Fun fact: everyone here was new once too.',
	'Good to see you, {name}! 😄 Where are you chatting from?',
	"{name} is here! 🙌 Don't be shy, nobody bites.",
];

const NSFW = [
	'Well hello, {name} 😏 The Den just got hotter.',
	'{name} has entered the Den 🔥 Behave… or don\'t.',
	'Welcome, {name} 😈 Leave your shyness at the door.',
	"Look who's come to play: {name} 😏 Grab a drink and get comfy.",
	'{name}, welcome in 💋 Flirting is encouraged, consent is mandatory.',
	'Fresh face alert: {name} 👀 Someone show them around.',
	'Hey {name} 😘 We were just talking about you. Kidding. Mostly.',
	'Welcome, {name}! 🍷 What brings you to the naughty side tonight?',
	'{name} just slid into {room} 🔥 Don\'t be a stranger.',
	'Mmm, {name} is here 😏 Things are about to get interesting.',
	"{name} walked in and the temperature went up 🌶️ Welcome!",
	'Welcome, {name} 😉 Tell us: sweet talk or trouble?',
];

const ROOM_COOLDOWN_MS = 20_000; // a busy room isn't flooded with greetings
const PERSON_COOLDOWN_MS = 6 * 60 * 60 * 1000; // nobody is greeted twice in a row
const recent = new Map(); // `${room}|${name}` -> time
const roomLast = new Map();

const pick = (list) => list[Math.floor(Math.random() * list.length)];

async function wantedRooms() {
	const { PERMANENT_LOBBIES } = await import('../../config/lobbies.js');
	// Every lobby anyone can enter (gated ones, like interest rooms, follow their own rules).
	return PERMANENT_LOBBIES.filter((l) => !l.id.endsWith('_jail') && !l.canAccess);
}

export default {
	name: 'WelcomeBot',
	profile: { age: '25', gender: 'a', nsfwEnabled: true, ageMin: 18, bio: '🤖 Says hi to everyone who joins a lobby.' },

	enabled(env) {
		return env.WELCOME_BOT !== 'off' && instanceSettings().welcomeBot !== false;
	},

	/** Switched off: out of every room. */
	async disable(ctx) {
		const { botRooms, botLeave } = await import('./rooms.js');
		for (const id of await botRooms(ctx.env, ctx.userId)) await botLeave(ctx.env, ctx.userId, id).catch(() => {});
	},

	/** Cron: be in every lobby, and only there. */
	async tick(ctx) {
		const { botRooms, botJoin, botLeave } = await import('./rooms.js');
		const want = await wantedRooms();
		const have = new Set(await botRooms(ctx.env, ctx.userId));
		for (const l of want) if (!have.has(l.id)) await botJoin(ctx.env, ctx.userId, l.id).catch(() => {});
		const wantIds = new Set(want.map((l) => l.id));
		for (const id of have) if (!wantIds.has(id) && !id.startsWith('party_')) await botLeave(ctx.env, ctx.userId, id).catch(() => {});
	},

	async onEvents(ctx, events) {
		for (const ev of events) {
			const m = ev?.type === 'message' ? ev.message : null;
			const meta = m?.meta;
			if (meta?.kind !== 'system' || meta.room_event !== 'join' || !meta.room_id || meta.user?.is_bot) continue;
			const room = meta.room_id;
			const name = meta.user?.name || 'there';
			const now = Date.now();
			if (now - (roomLast.get(room) || 0) < ROOM_COOLDOWN_MS) continue;
			if (now - (recent.get(`${room}|${name}`) || 0) < PERSON_COOLDOWN_MS) continue;
			roomLast.set(room, now);
			recent.set(`${room}|${name}`, now);
			if (recent.size > 5000) recent.clear();

			const { PERMANENT_LOBBIES } = await import('../../config/lobbies.js');
			const { t } = await import('../../config/locales.js');
			const lobby = PERMANENT_LOBBIES.find((l) => l.id === room);
			const roomName = lobby ? (lobby.custom ? lobby.name_key : t('en', lobby.name_key)) : 'the room';
			const line = pick(meta.room_type === 'nsfw' ? NSFW : SFW)
				.replace(/\{name\}/g, name)
				.replace(/\{room\}/g, roomName);
			await ctx.say(line, { room });
		}
	},
};
