# Running PureTalk on Cloudflare

PureTalk runs on Cloudflare's developer platform: the server is a **Worker**,
the database is **D1**, uploaded media is in **R2**, realtime connections live
in **Durable Objects**, and the web app is on **Pages**. Most of it fits in the
free plans for a small community. Prefer your own server? See
[INSTALL.md](INSTALL.md) (Docker on a VPS); the code is the same.

You end up with:

```
 browser ── https://chat.example.com ──► Pages (web app)
                     └── /api/* ─────────► Worker ── D1 (database)
 Telegram ── https://chat.example.com/api/telegram ┘ ├─ R2 (media, kept 48 h)
                                                     └─ Durable Objects (one per user: sockets, visits)
```

## 1. What you need

- A Cloudflare account, with your domain (e.g. `example.com`) on it.
- Node 22.12+ and the two repositories, next to each other:
  ```sh
  git clone https://github.com/danielonsecurity/puretalk
  git clone https://github.com/danielonsecurity/puretalk-webapp
  cd puretalk && npm ci
  npx wrangler login
  ```
- Optional: a Telegram bot token (from [@BotFather](https://t.me/BotFather)),
  and email for account verification: [Resend](https://resend.com) or
  Cloudflare Email Routing.

## 2. Create the resources

```sh
npx wrangler d1 create puretalk-db            # note the database_id
npx wrangler kv namespace create KV           # note the id
npx wrangler r2 bucket create puretalk-media
```

For media links, give the bucket a public domain: R2 → *puretalk-media* →
Settings → *Custom domains* → e.g. `media.example.com`.

## 3. Configure

```sh
cp wrangler.example.toml wrangler.toml       # git-ignored: it holds your ids
```

In `wrangler.toml`, fill in every `<...>`: your address (`PUBLIC_BASE_URL`,
`WEBAPP_URL`), the media domain (`MEDIA_PUBLIC_URL`), the D1 and KV ids, and
the `/api/*` route on your domain.

Secrets go to Cloudflare, never into the file:

```sh
openssl rand -hex 32 | npx wrangler secret put MEDIA_SIGNING_KEY   # signs upload links
npx wrangler secret put RESEND_API_KEY        # optional: email verification
npx wrangler secret put GIPHY_API_KEY         # optional: GIF search (or paste it in the setup wizard)
```

Telegram is set up later in the browser (step 6). No R2 access keys are
needed: the Worker writes to the bucket through its binding.

## 4. Database and deploy

```sh
npx wrangler d1 execute puretalk-db --remote --file schema.sql               # the base schema (once)
npx wrangler d1 execute puretalk-db --remote --file scripts/d1-baseline.sql  # ...which already has 0001-0017
npx wrangler d1 migrations apply puretalk-db --remote                        # everything since
npx wrangler deploy
```

Later updates: `git pull`, then `npm run deploy`, which applies new migrations first.

## 5. The web app on Pages

```sh
cd ../puretalk-webapp && npm ci
VITE_API_URL= npm run build                  # same origin: the API is chat.example.com/api
npx wrangler pages project create puretalk-webapp
npx wrangler pages deploy dist --project-name puretalk-webapp --branch main
```

In the Pages project, add the custom domain `chat.example.com`. The Worker's
`/api/*` route on the same domain takes the API, Pages serves everything else.
(Or connect the repository in the Pages dashboard: build command
`npm run build`, output `dist`.)

## 6. Your admin account and the setup wizard

Open `https://chat.example.com` and sign up: the first account is the admin.
The setup wizard then asks for your brand, content (SFW only, or SFW and 18+), rooms,
the PureTalk network and Telegram. For Telegram, paste your bot token: the
server sets its webhook (`/api/telegram`), menu and description. Then press
**Use @yourbot as me** to make your Telegram account the same admin account.

## 7. Check

```sh
npx wrangler tail                            # live logs
```

- The web app loads, you can sign up and join a room.
- Telegram: `/start` in your bot.
- *Setup → Network* says "Connected to puretalk.chat".

## Optional: give other servers an address (relay)

With a relay, people can put a small server on the network without a domain, tunnel or
open port: it connects to yours and becomes `pt-….example.com`. Only signed federation
JSON passes through, never a web page. Skip this unless you want to run one.

1. **DNS.** In the dashboard, your domain → *DNS* → *Add record*: type `A`, name `*`,
   IPv4 `192.0.2.1` (a placeholder: nothing is ever sent there), *Proxied* (orange cloud).
   Names that have their own record keep working as they are.
2. **`wrangler.toml`.** Uncomment the four relay parts in `wrangler.example.toml` and copy
   them to yours. `RELAY_DOMAIN` is the domain of the record, without `*.`.
   The route also catches `/api/federation/` on your other subdomains. If a *separate*
   PureTalk runs on one of them, give it a route of its own.
3. **Deploy**, then try it from any computer: `python examples/federation/chat.py --test
   --join https://chat.example.com`, and, while it runs, `curl
   https://pt-….example.com/api/federation/v1/server` with the address it shows.

Choose the domain once: servers are known by their address, so changing it makes every
relayed server a new one. A second domain just for this keeps other people's servers apart
from yours. A deeper name such as `*.net.example.com` works too, but Cloudflare's free
certificate covers one level only: it needs the paid Advanced Certificate Manager.

To stop: remove `RELAY_DOMAIN` and deploy. To shut out one server, block it in the admin
panel; its address stops working too. Limits: 5 new addresses an hour from one network,
500 active ones, 600 requests a minute each.

## Notes

- **Costs.** Workers, D1, KV and R2 have free tiers; a busy server may need the
  Workers Paid plan (5 USD/month) for its CPU time and Durable Object usage.
  The cron runs every minute.
- **Media** that web users send is deleted after 48 hours
  (`MEDIA_RETENTION_HOURS`), so R2 stays near empty.
- **Rolling back.** `npx wrangler deployments list`, then
  `npx wrangler rollback <version id>`. Migrations only ever add tables and
  columns, so older code runs on a newer database. D1 Time Travel
  (`npx wrangler d1 time-travel info puretalk-db`) can restore data.
- **The Durable Object class** is called `LoungeRoom` for historical reasons;
  keep the name (renaming a class is a migration Cloudflare can't roll back).
