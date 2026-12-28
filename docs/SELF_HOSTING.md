# Self-hosting PureTalk

New here? [INSTALL.md](INSTALL.md) is a step-by-step VPS guide. This page is the
reference for each option.

PureTalk runs on Cloudflare Workers (step by step: [DEPLOY.md](DEPLOY.md)) or
as a plain Node process on any VPS (step by step: [INSTALL.md](INSTALL.md)). Both run the same code; only the adapters differ (see
[ARCHITECTURE.md](ARCHITECTURE.md)).

## Quick start (Docker)

```sh
cp .env.example .env      # set DOMAIN, PUBLIC_BASE_URL (Telegram can be set up in the browser)
docker compose --profile https up -d      # the published image + Caddy for HTTPS
```

The image is `ghcr.io/danielonsecurity/puretalk` (amd64, arm64). To build it
yourself: `docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build`.

## Quick start (Node 22.12+)

```sh
npm ci --omit=dev
cp .env.example .env
npm run start:node
```

On first start the server creates `data/puretalk.db` from `schema.sql` and
applies every migration. Later starts apply only new migrations. They are
tracked in `d1_migrations`, the same table Wrangler uses.

## Telegram

- **Long polling** (`TELEGRAM_MODE=polling`, the default): needs no public HTTPS
  and works behind NAT. A bot can only have one receiver, so if the bot still
  has a webhook (for example from a Cloudflare deployment), the server tells you
  and does not take over.
- **Webhook** (`TELEGRAM_MODE=webhook`): put the server behind HTTPS, then:
  ```sh
  curl "https://api.telegram.org/bot$BOT_TOKEN/setWebhook" \
       -d url="$PUBLIC_BASE_URL/api/telegram" -d secret_token="$WEBHOOK_SECRET"
  ```
- Leave `BOT_TOKEN` empty for a web-only instance. Set `MEDIA_SIGNING_KEY` in
  that case.

## Web app

Build `puretalk-webapp` with `VITE_API_URL` pointing at this server, then either
host `dist/` anywhere (add its origin to `ALLOWED_ORIGINS`) or serve it from the
same origin with `WEBAPP_DIR=/path/to/dist`.

People can also reach this server from the web app of another PureTalk server (its server menu)
and from the [Android app](https://github.com/danielonsecurity/puretalk-webapp/tree/main/android).
To keep other web apps out, list only yours in `ALLOWED_ORIGINS`; the Android app still works.

Behind nginx/Caddy, set `TRUST_PROXY=1` (the number of proxies: 2 if Cloudflare's proxy
is in front of it too) so rate limits see real client IPs, and
proxy WebSockets on `/api/ws`:

```nginx
location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    client_max_body_size 55m;
}
```

## Media

By default, uploads are stored in `MEDIA_DIR` and served at
`/api/media/files/`. To use an S3-compatible store instead (R2, S3, MinIO,
Backblaze B2), set the `S3_*` variables and `MEDIA_PUBLIC_URL`. The bucket must
allow CORS `PUT` from the web app's origin.

Telegram files are never exposed directly: browsers get signed
`/api/media/tg/...` URLs and the server streams them from Telegram.

## Optional services

| Feature | Cloudflare | Self-hosted |
|---|---|---|
| Message translation | Workers AI (m2m100) | `DEEPL_API_KEY` (better; free 500k chars/mo) or `TRANSLATE_URL` (LibreTranslate) |
| Location parsing | Workers AI | not available; free-text location is stored as typed |
| Verification email | Resend | Resend, or any SMTP server (`EMAIL_PROVIDER=smtp`, `SMTP_*`) |

## Accounts and email

New web accounts verify their email before they can send media, links or
create bots. Choose how mail goes out:

- **Resend**: `RESEND_API_KEY`, and `EMAIL_FROM` on a domain verified there.
- **SMTP**: `EMAIL_PROVIDER=smtp`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`,
  `SMTP_PASS` (a mailbox at your provider works).
- **No verification**: `EMAIL_VERIFICATION=off` verifies new accounts at once.
  Fine for private instances; on a public one it lets anyone in unchecked.

The verification link points at `PUBLIC_BASE_URL`, so that must be reachable
by your users. Admins can also verify accounts by hand in the admin panel.

**Forgotten passwords:** with email, people get a link from *Forgot password?* on the sign-in
page. Without it, an admin makes one (admin panel, the user, *Password reset link*) and sends
it to them; for an admin's own account: `puretalk-admin reset-link you@example.com`.

Strangers can make your server send mail to any address, so it is limited: 5 a day to each
address, 10 an hour from each IP, and `EMAIL_DAILY_LIMIT` in all. Use a domain or subdomain
kept for this, and with Resend a key that can only send from it.

## Backups

Everything lives in `data/`. For a consistent online copy of the database:

```sh
sqlite3 data/puretalk.db ".backup data/backup-$(date +%F).db"
```

To move from Cloudflare D1, run
`wrangler d1 export puretalk-db --remote --output dump.sql`. Load the dump into
a new database with `sqlite3 data/puretalk.db < dump.sql`, then start the
server to apply any newer migrations.

## Is SQLite enough?

Yes, for a single server. PureTalk's load is many small reads and writes, and
SQLite in WAL mode on an SSD handles thousands of those per second. That is far
beyond what a chat instance with tens of thousands of users generates. D1 on
Cloudflare is SQLite too, so production already runs on it.

Postgres becomes worth it when you need more than one app process. The realtime
hub (who is connected where) is in-process today, so a second process would need
a shared hub (Redis pub/sub or Postgres `LISTEN/NOTIFY`) as well as a shared
database. The SQL goes through a D1-style interface (`prepare/bind/first/all/run/batch`),
so a Postgres adapter is possible, but some SQLite-specific statements
(`INSERT OR REPLACE`, `ON CONFLICT ... DO UPDATE`, `RETURNING`) would need
checking. Federation does not change this: each instance keeps its own database.

## Hosting a server for someone else

Three settings make a server safe to hand over:

| Setting | |
|---|---|
| `SETUP_LINK=required` | Nobody can sign up until the owner opens their setup link, which makes them admin. Without it the first to sign up becomes admin, and new addresses are easy to find (HTTPS certificates are listed publicly). |
| `SIGNUPS=invite` | Sign-ups start invite-only. The owner gets an invite link, and can open sign-ups, in the setup wizard (*Content*). |
| `OUTGOING_PUBLIC_ONLY=1` | The server never connects to private addresses, so its admin can't reach your network by typing one in (Node only). |

Start it, then make the link and send it privately. It works once, for 7 days; running the
command again replaces it:

```sh
docker compose exec puretalk puretalk-admin setup-link
```

An idle server needs about 45 MB of memory of its own (115 MB with shared files). Set limits
in its compose file (`mem_limit`, `cpus`, `pids_limit`) and keep an eye on `./data`: Docker
doesn't limit disk space. To move out, its owner takes the `data` folder along.

**Other people's bots** are programs: read their code, and run them in a container whose
network can't reach your own. The bots from the store (puretalk-bots) need no reading.
