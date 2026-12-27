# Working on PureTalk (guide for contributors and AI assistants)

PureTalk is one codebase that runs on two platforms: Cloudflare Workers
(`src/index.js`, D1, R2, Durable Objects) and Node (`src/platform/node/server.js`,
SQLite, a media folder). Keep features platform-neutral: talk to the database
through `env.DB` (the D1 API; Node has an adapter), to media through
`env.MEDIA_BUCKET`, and to users through `lib/telegram.js` (`tg()` delivers to
Telegram or the web alike). See docs/ARCHITECTURE.md.

- **Telegram and the web are equal.** A feature is a callback (`handlers/callbacks`)
  plus, where the web has its own page, an API in `handlers/api` using the same
  core module (`src/core/*`). The web app also renders bot menus in its chat.
- **Accounts are uuids** (`users.id`). Telegram ids only appear in `identities`;
  never compare or store them as account ids.
- **Coins** only move through `src/core/wallet.js` (one guarded update); never
  create coins outside the documented rewards. Amounts of rewards and prices are
  rules an admin can change (`src/core/coin-rules.js`): use `coinRule('daily')`,
  and `{coin_daily}` in texts.
- **Strings** live in `src/config/locales/<lang>/*.json` (English first; other
  languages fall back to English).
- **Migrations** go in `migrations/NNNN_name.sql`, additive only (old code must
  run on the new schema), and apply on both platforms.
- **Tests**: `npm test` runs everything in Node against an in-memory database
  and a fake Telegram (`test/harness.js`). Add a test with every change.
- **Privacy**: logs and code must not contain message content, tokens or
  personal data; nothing private belongs in the repository.

Cloudflare's APIs change: check https://developers.cloudflare.com/workers/ when
touching Workers, D1, R2 or Durable Object code.
