#!/usr/bin/env node
// examples/bots/run-bots.mjs
//
// Runs the room bots (personas.mjs) in one process. Each starts when its token
// and Groq key are set; pass names to run only some.
//
//   PURETALK_URL=https://puretalk.chat \
//   MELISSA_BOT_TOKEN=bot_... MELISSA_GROQ_KEY=gsk_... \
//   CHRIS_BOT_TOKEN=bot_...   CHRIS_GROQ_KEY=gsk_... \
//   node examples/bots/run-bots.mjs [melissa chris mia bob]
//
// Node 22+ (built-in WebSocket & fetch); no dependencies.

import { PERSONAS } from './personas.mjs';
import { startRoomBot } from './room-bot.mjs';

const wanted = process.argv.slice(2).map((s) => s.toLowerCase());
const names = wanted.length ? wanted : Object.keys(PERSONAS);
const unknown = names.filter((n) => !PERSONAS[n]);
if (unknown.length) {
	console.error(`Unknown bot(s): ${unknown.join(', ')}. Known: ${Object.keys(PERSONAS).join(', ')}`);
	process.exit(1);
}

const running = names.map((n) => startRoomBot(PERSONAS[n], process.env, { onFatal: (why) => console.error(`[${n}] stopped: ${why}`) }));
process.on('SIGINT', () => {
	running.forEach((b) => b.stop());
	process.exit(0);
});
