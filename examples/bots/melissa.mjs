#!/usr/bin/env node
// examples/bots/melissa.mjs: runs only Melissa (same as `node run-bots.mjs melissa`).
// She now lives in personas.mjs, and the bot itself in room-bot.mjs.
//
//   PURETALK_URL=https://puretalk.chat PURETALK_BOT_TOKEN=bot_... GROQ_API_KEY=gsk_... node examples/bots/melissa.mjs

import { PERSONAS } from './personas.mjs';
import { startRoomBot } from './room-bot.mjs';

startRoomBot(PERSONAS.melissa, process.env, { onFatal: () => process.exit(2) });
