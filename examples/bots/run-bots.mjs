#!/usr/bin/env node
// examples/bots/run-bots.mjs
//
// Runs the room bots (personas.mjs) in one process. Each starts when its token
// is set (plus a Groq key for Groq-backed personas); pass names to run only some.
//
// Groq-backed (SFW) personas:
//   PURETALK_URL=https://puretalk.chat \
//   MIA_BOT_TOKEN=bot_... MIA_GROQ_KEY=gsk_... \
//   node examples/bots/run-bots.mjs mia
//
// Horde-backed (free, NSFW-capable) personas need no Groq key, just a shared
// HORDE_KEY (anonymous works but a registered key gets better queue priority):
//   PURETALK_URL=https://puretalk.chat HORDE_KEY=... \
//   MELISSA_BOT_TOKEN=bot_... CHRIS_BOT_TOKEN=bot_... \
//   node examples/bots/run-bots.mjs melissa chris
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
