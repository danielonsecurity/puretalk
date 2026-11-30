# PureTalk architecture

PureTalk is a chat bot first: every feature (matching, lounges, games, shop,
moderation) is implemented as handlers that receive Telegram-shaped updates and
answer through Bot API calls. Telegram and the web app are two **transports**
for the same bot.

```
Telegram ──webhook──► processUpdate ─┐
                                      ├─► handlers (message / callback / commands / games ...)
Web app ──WebSocket──► UserHub DO ────┘            │
          (frames → Telegram-shaped updates)         ▼
                                                tg(method, body)
                                                     │  resolveRecipient(chat_id)
                                     ┌───────────────┴───────────────┐
                                     ▼                               ▼
                             Telegram Bot API              Web Bot API emulator
                                                         (web_messages + realtime)
```

## Outbound: `tg()` is the only way out

`src/lib/telegram.js` → `tg(method, body)` routes every call by recipient
(`src/platform/recipients.js`):

- Numeric / Telegram-linked ids go to the Telegram Bot API.
- Web users go to `src/platform/web/botapi.js`, which implements the subset of
  the Bot API the bot uses (send*, edit*, deleteMessage, copyMessage, sendDice,
  answerCallbackQuery, ...) on top of a per-user message store, with real
  message ids. Edits, deletes, replies and callbacks therefore behave exactly
  as on Telegram.
- Accounts linked to both (Telegram login on the web) get messages on the
  transport they used last (`users.active_transport`).

Always address users by their PureTalk user id; never branch on "is this a
Telegram user". Keys starting with `_` in a Bot API body (e.g. `_meta`) are hints
for the web client and are stripped before calling Telegram.

## Inbound: web frames become Telegram updates

`src/platform/web/inbound.js` turns client frames into Telegram `message` /
`callback_query` objects and runs them through `handleMessage` /
`handleCallback`, the same entry points Telegram uses. Web media is passed as
URLs in the usual `photo` / `video` / `animation` / `sticker` fields; Telegram
accepts URLs there too.

Client → server frames: `sync`, `get_state`, `send`, `callback` (a button the
bot sent) and `action` (allow-listed shortcuts used by the web shell's own
controls). Server → client events: `message` (new or edited), `delete`,
`callback_answer`, `chat_action`, `reply_keyboard`, `state`,
`session_terminated`.

## Realtime and storage

- `web_messages` / `web_chats` (migration 0019) hold each web user's chat.
  Every insert, edit or delete bumps a per-user `rev`, and clients resync with
  `{type:'sync', after_rev}` after reconnecting.
- `src/platform/realtime.js` pushes events. On Cloudflare, each web user has a
  `UserHub` Durable Object holding their sockets (hibernation API; deployed
  under the original class name `LoungeRoom` so rollbacks stay possible). Other
  runtimes register an in-process hub with `setRealtimeDriver()`.
- Telegram files are served to browsers by a signed proxy
  (`/api/media/tg/<file_id>?s=…`, `src/platform/web/media.js`), so the bot token
  never leaves the server.

## Portability (VPS hosting)

Cloudflare-specific pieces sit behind small seams:

| Concern     | Cloudflare            | Elsewhere                                        |
|-------------|-----------------------|--------------------------------------------------|
| SQL         | D1 (`env.DB`)         | `src/platform/node/d1-sqlite.js` (node:sqlite)   |
| Migrations  | `wrangler d1 migrations` | `src/platform/node/migrate.js` (same `d1_migrations` table) |
| Realtime    | `UserHub` DO          | `createMemoryHub()` + `setRealtimeDriver()`      |
| Translation | Workers AI (`env.AI`) | LibreTranslate (`TRANSLATE_URL`)                 |
| Media       | R2 / any S3 API       | any S3 API, or a folder (`src/platform/storage.js`) |
| Telegram    | webhook               | long polling or webhook                          |
| Cron        | `scheduled()`         | 60 s timer                                       |

`src/platform/node/server.js` is the Node entrypoint (`npm run start:node`,
`Dockerfile`); see [SELF_HOSTING.md](SELF_HOSTING.md). It serves the same Worker
`fetch` handler over `node:http`, plus WebSockets via `ws`.

Dead connections: browsers ping every 25 s. The `UserHub` answers pings without
waking (auto-response) and an alarm closes sockets that go quiet; the Node
server uses WebSocket ping/pong. Either way the user's last socket closing starts
a 15 s grace period before they're taken out of matching or their 1v1 ends.

## Tests

`npm test` runs the bot in Node against the real schema (SQLite), a fake
Telegram Bot API, and in-memory web clients. See `test/parity.test.js` and
`test/games.test.js`.
