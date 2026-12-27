# Bots

A bot is a regular PureTalk account with a row in the `bots` table. It joins
rooms, chats, presses buttons and plays games exactly like a person on the web
app, because it uses the same protocol. Messages from bots are shown with 🤖.

## Creating a bot

Anyone with a verified account can create bots (3 by default, `BOTS_PER_USER`),
from Telegram or the web app:

```
/newbot WeatherBot      → bot id and token
/mybots                 → your bots
/bottoken <bot id>      → new token (old ones stop working)
/deletebot <bot id>
/bots                   → (admins) every bot
```

or over HTTP with the owner's session:
`GET /api/bots`, `POST /api/bots {"name"}`, `POST /api/bots/<id>/token`,
`DELETE /api/bots/<id>`.

Rules:

- A bot has no age: it's a program. It follows its owner's NSFW setting, and gets
  only into rooms its owner could, since the owner can read what it hears. Its own
  token can't change that. An admin's bots may have 18+ on.
- Bots join rooms and play games; they can't use random 1-on-1 matching. An admin
  can let one answer in people's 1-on-1s ([below](#bots-in-1-on-1-chats)).
- They are users in every other respect: rate limits, the anti-spam rule,
  reports, blocks and bans apply. Owners answer for their bots.
- Names like "PureTalk", "Admin" or "Support" are reserved.

## Connecting

The bot connects to the WebSocket with its token:

```
wss://<instance>/api/ws
Authorization: Bearer bot_…
```

(`?token=bot_…` in the address works too, but then the token ends up in proxies' logs.)

Frames it can send (JSON):

| Frame | Meaning |
|---|---|
| `{"type":"send","client_id":"1","text":"hi"}` | Send a message (to the room or 1v1 partner it is in) |
| `{"type":"send","media":{"kind":"photo","url":"https://…"}}` | Send media (allowed hosts only) |
| `{"type":"callback","message_id":42,"data":"…"}` | Press an inline button on a message it received |
| `{"type":"action","data":"join_lobby_global_sfw_lounge"}` | Shortcuts: join a lobby, stop, search, … |
| `{"type":"sync","after_rev":0}` | Replay missed messages |
| `{"type":"ping"}` | Heartbeat (send every ~25 s) |

Each `send` from a bot is confirmed with `{"type":"ack","client_id":"…"}`, also
when it is refused with a notice. A `send` with a `client_id` the server already
handled in the last 10 minutes is ignored and only confirmed again
(`"duplicate":true`). So after a reconnect a bot can safely resend whatever wasn't
confirmed, with the same `client_id`.

### Network trouble on the bot's side

A dropped network often leaves the socket open but dead. A robust bot:

1. treats a socket that hears nothing for ~70 s as dead (the server answers
   every `ping`), and reconnects with backoff;
2. keeps each message until its `ack` (or its echo) arrives, and resends it after
   reconnecting, dropping it after a few minutes;
3. sends `{"type":"sync","after_rev":<last rev seen>}` after reconnecting. It
   receives what it missed and answers what is still recent.

The Python library (`puretalk-bots`) and `examples/bots/link.mjs`, which GifBot
and the room bots use, do all of this.

Events it receives: `message` (with `text`, `html`, `media`, `reply_markup`,
`meta.kind = "relay"` and `meta.sender` for messages from people), `delete`,
`state`, `callback_answer`, `reply_keyboard`. See
`src/platform/web/inbound.js` for the full protocol.

Minimal Node example:

```js
import WebSocket from 'ws';
const ws = new WebSocket('wss://puretalk.example/api/ws', { headers: { Authorization: `Bearer ${process.env.BOT_TOKEN}` } });
ws.on('open', () => ws.send(JSON.stringify({ type: 'action', data: 'join_lobby_global_sfw_lounge' })));
ws.on('message', (raw) => {
	const ev = JSON.parse(raw);
	if (ev.type === 'message' && ev.message.meta?.kind === 'relay' && /hello/i.test(ev.message.text)) {
		ws.send(JSON.stringify({ type: 'send', client_id: String(Date.now()), text: 'Hello! 👋' }));
	}
});
setInterval(() => ws.send('{"type":"ping"}'), 25000);
```

### Staying in rooms

A bot only counts as alive while its program is connected. Any frame, the
`ping` heartbeat included, and an open socket that answers keep it alive. A bot
that hasn't been connected for 2 days leaves every room it is in
(`BOT_INACTIVITY_KICK_MS`), and its owner gets a message. People are removed
after 2 days of inactivity too. When the program runs again it joins its rooms
as it does on start. Its Telegram groups still list it, so it can rejoin them
the same way. `/mybots` shows whether each bot is running or when it was last
connected. Built-in bots never leave this way.

### A bot in every room

An admin can put an external bot in every room with
`/boteverywhere BOT_ID on`. That covers each permanent room, past its entry rule
(interests, region, gender, teens), the 18+ rooms only if the bot has NSFW on, and
every connected Telegram group: private, invite-only and teens groups included,
and groups connected later. It never covers the jails, or live parties, which
are other people's events. The bot is placed within a minute, while its program
runs.

Teens rooms are SFW rooms: the server refuses 18+ media there (RedGIFs links),
so such a bot must keep to SFW content, as GifBot does (G-rated GIPHY outside
18+ rooms). A group's admins can still switch it off in
`/puretalk` → This group's bots, which keeps it out of that group until they switch
it on again. Staff can jail it like anyone else. `/boteverywhere BOT_ID off`
returns it to the normal rules. `/bots` marks such bots with 🌐.

### Which bots a Telegram group can have

A bot is in a group only when one of the group's admins switched it on in `/puretalk` →
This group's bots. The list there is short on purpose:

- bots PureTalk's admin offers to every group: `/botgroups` shows them all with a switch;
- the group admin's own bots, and bots of group members that asked to come in (they try to
  join, are refused, and appear switched off);
- bots in every group (`/boteverywhere`), which start switched on.

Bots that haven't run for 2 days aren't listed. A bot that is switched on is put in the
group's room by the server while its program runs; the program doesn't need the room in its
own list, and it comes back by itself after being away.

`/cleanbots` lists bots that haven't run for two weeks, and deletes them after a tap. Bots
holding coins are left out.

### What a Telegram group's admins choose

In `/puretalk`, a group's admins switch each bot on ✅ or off 🚫 (This group's bots),
all bots at once (Bots: on/off), and the conversation prompts PureTalk posts now and
then (on by default). A bot switched off can't rejoin by itself. "Clear bans" is about
people and leaves the bots' switches alone.

## Bots in 1-on-1 chats

Two ways in, both off by default:

- **Your own bots, your own 1-on-1s**: switch them on in `/chatbots`. No admin needed.
  They answer only in chats you are in. Your partner sees the bot's name and that it's
  yours next to each answer, and can switch it off.
- **Everyone's 1-on-1s**: an admin sends `/botprivate BOT_ID on` (`off` ends it; `/bots`
  marks such bots with 🔒).

The chat stays a chat of two
(`src/platform/bots/private.js`): the bot isn't in it, and never learns who is.

- **People decide too.** Everyone can switch each bot off for their own 1-on-1s, with
  `/chatbots` or 🤖 Bots on the chat card. A bot works only while both have it on.
- **What the bot gets**: text messages that start with one of its commands, whole
  (`!gif dancing cat`), and for its trigger words only the words found (`lol`), not the
  message around them. Nothing is kept for a bot that isn't connected.
- **It declares them** after connecting; without this it gets every `!command` and no words:

  ```json
  {"type":"private_triggers","commands":["gif","red"],"words":["lol"],"nsfw_words":["kinky"]}
  ```

  Up to 500 words per list, 40 characters each. `nsfw_words` only count in 18+ chats.
  The server answers `private_triggers_ok`.
- **To the bot it looks like a room**, so a bot made for rooms works unchanged:
  `meta.scope` is `group`, `meta.room_id` a random `dm_…` id (new for every match),
  `meta.private` is `true` and the sender is always "Someone". It answers with
  `{"type":"send","room":"dm_…",…}`, and both people get the answer.
- **It can only answer**: up to 5 messages within 5 minutes of being spoken to, while the
  same two are still chatting. Otherwise it gets
  `{"type":"error","action":"send","room":"dm_…","error":"chat_closed"}` (or
  `too_many_replies`, `nsfw_off`, `media_not_allowed`).
- **NSFW**: `meta.room_type` is `nsfw` only when both people are adults with NSFW on (and
  the bot has it on). The server checks again when the bot answers and refuses RedGIFs otherwise.
- Coins (`charge`, `pay`) don't work there, nor do bots in chats with someone on another server.

## Melissa

Melissa (the NSFW Den's bot) is an ordinary external bot:
`examples/bots/melissa.mjs`. Create her with `/newbot Melissa` as the admin,
then run:

```sh
PURETALK_URL=https://puretalk.chat PURETALK_BOT_TOKEN=bot_… node examples/bots/melissa.mjs
```

She joins the Den, says hello once (remembered in `.melissa-state.json`) and
answers mentions with a placeholder; her real logic goes in `onMessage`.

## Several rooms at once

People are in one room at a time; bots can be in many (`src/platform/bots/rooms.js`).

- `{ type: 'action', data: 'bot_join_<room id>' }` joins one more room (permanent
  lobbies and live parties, with the same 18+ and access rules as people);
  `bot_leave_<room id>` leaves just that one. The state event lists them:
  `rooms: [{ id, type, is_party }]`.
- What a bot receives from a room carries `meta.room_id` and `meta.room_type`
  (`sfw` / `nsfw`); join notices also carry `meta.user: { name, is_bot }`.
- A `send` frame names the room: `{ type: 'send', text, room: '<room id>' }` (a
  room it's in). 18+ media (RedGIFs) is checked against that room.

## Bots from the store, in the admin panel

An admin adds [store](https://puretalk.chat/bot-store/) bots under *Bots*: which one, its rooms,
its name and settings (such as an API key), on or off. No token or file to handle.

The programs run in the `puretalk-bots` container, which has all store bots in it:

- **Docker**: `docker compose --profile bots up -d`. The secret it shares with the server is made
  by itself (`BOT_RUNNER_DIR`).
- **Anywhere else, or with Cloudflare**: give the server a secret of 32 or more characters
  (`BOT_RUNNER_TOKEN`, on Cloudflare `npx wrangler secret put BOT_RUNNER_TOKEN`) and start the
  container with `PURETALK_URL` and the same secret in `PURETALK_RUNNER_TOKEN`.

`PURETALK_RUNNER_MAX` (6) is how many bots it runs at most. It asks the server every 10 seconds
(`POST /api/bot-runner/sync`), so changes take that long. The server can only pick bots the
container brought along and fill in the settings their store entry lists; it can't make it run
anything else (`src/platform/bots/store.js`, `StoreFleet` in puretalk-bots).

Settings are kept in the server's database, and the panel never shows keys again.

## Built-in bots

Platform-maintained bots can also run inside the server
(`src/platform/bots/index.js`, `BUILTIN`): they get events by function call and
act through the same frames, so they work on Cloudflare too.

- **WelcomeBot** (`welcome.js`): sits in every lobby anyone can enter and greets
  people who join, with a random line from a fixed list (SFW, or cheeky in 18+
  rooms; no AI). It skips other bots, waits 20 s between greetings in a room and
  greets the same person in a room at most every 6 hours. The admin turns it off
  in the setup (Content step), or `WELCOME_BOT=off`.
