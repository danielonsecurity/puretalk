# Installing PureTalk on a VPS

A step-by-step guide to running your own PureTalk instance with Docker Compose
(on Cloudflare instead? See [DEPLOY.md](DEPLOY.md)):
the server, the web app and (optionally) a Telegram bot, behind HTTPS, on your
own domain. It takes about half an hour. For what each setting does and other
ways to run PureTalk (plain Node, S3 media, SMTP), see
[SELF_HOSTING.md](SELF_HOSTING.md).

You end up with:

```
 browser ── https://chat.example.com ──► Caddy (HTTPS) ──► puretalk container :8787
 Telegram ── webhook ───────────────────┘                    ├─ web app (same origin)
                                                             └─ ./data (SQLite, uploads)
```

PureTalk is published as a ready image, `ghcr.io/danielonsecurity/puretalk`
(amd64 and arm64: also a Raspberry Pi or an ARM VPS), so nothing is built on
your server.

## 1. What you need

- **A Linux server** with a public IP: 1 vCPU and 1 GB RAM are plenty for a
  small community (Debian 12 / Ubuntu 24.04 used below).
- **A domain or subdomain** you can point at it, e.g. `chat.example.com`.
- **Docker with Compose**:
  ```sh
  curl -fsSL https://get.docker.com | sh
  sudo usermod -aG docker $USER      # log out and in again
  ```
- **Optional:** a Telegram bot token (step 8) and an email provider for account
  verification: [Resend](https://resend.com) (an API key and a verified domain)
  or any SMTP mailbox.

## 2. DNS

Create an `A` record (and `AAAA` if the server has IPv6) for your domain
pointing at the server. Check it before going on:

```sh
dig +short chat.example.com
```

If the domain is on Cloudflare with the orange-cloud proxy, set the SSL/TLS
mode to **Full (strict)**: Caddy gets a real certificate, and Cloudflare shows
error 526 until it has one (usually a minute after the first start).

## 3. Get the configuration

Two files are all you need:

```sh
mkdir -p ~/puretalk && cd ~/puretalk
curl -fsSLO https://raw.githubusercontent.com/danielonsecurity/puretalk/main/docker-compose.yml
curl -fsSL  https://raw.githubusercontent.com/danielonsecurity/puretalk/main/.env.example -o .env
chmod 600 .env
```

(Or `git clone https://github.com/danielonsecurity/puretalk` and use the files
in it.)

## 4. Configure

Edit `.env`. For a public server with email verification, these are the lines
that matter (everything else can stay as it is):

```ini
DOMAIN=chat.example.com
PUBLIC_BASE_URL=https://chat.example.com
WEBAPP_URL=https://chat.example.com

# Signs upload and media links. Generate once and keep it:  openssl rand -hex 32
MEDIA_SIGNING_KEY=<random hex>

# Email: Resend ...
EMAIL_PROVIDER=resend
RESEND_API_KEY=re_...
EMAIL_FROM=PureTalk <noreply@example.com>
# ... or SMTP: EMAIL_PROVIDER=smtp, SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS
# ... or none (private servers only): EMAIL_VERIFICATION=off
```

Rooms, SFW/18+, GIFs, the network and Telegram are set up in the browser
later (step 7). Keep `.env` private: it holds your keys.

Everything the server stores lives in `./data` next to these files: the SQLite
database, uploaded media and the server's federation key (keep it: other
servers know yours by it). The container creates the folder and gives it to its
unprivileged user (uid 1000) by itself.

## 5. Start, with HTTPS

```sh
docker compose --profile https up -d
docker compose logs -f          # Ctrl+C to stop watching
```

This starts PureTalk and [Caddy](https://caddyserver.com), which gets and
renews a Let's Encrypt certificate for `DOMAIN` by itself. Open ports 80 and
443 in your firewall (e.g. `sudo ufw allow 80,443/tcp`). On first start the
server creates the database; you should see `[PURETALK] listening on port 8787`.
Then visit `https://chat.example.com`: the web app should load.

**Already running a proxy** (nginx, Caddy, Traefik) on this machine? Leave out
`--profile https` (`docker compose up -d`): PureTalk listens on
`127.0.0.1:8787` only, and your proxy points there. It must pass WebSockets on
`/api/ws` and send `X-Forwarded-For`; see the nginx block in
[SELF_HOSTING.md](SELF_HOSTING.md). A Caddyfile entry is just:

```
chat.example.com {
	reverse_proxy 127.0.0.1:8787
}
```

## 6. Check

```sh
curl http://127.0.0.1:8787/api/health      # {"ok":true}
```

## 7. Your admin account and the setup wizard

Open `https://chat.example.com` and **sign up**. The first account on a new
server becomes its admin automatically, so do this before you share the link.
(If you connect Telegram first instead, the first person to start the bot
becomes admin.)

After your profile, the **setup wizard** opens (it's also under *Setup* at
`/admin` later):

1. **Brand:** your server's name, logo, colour and welcome text (optional).
2. **Content:** *SFW only* (nobody can turn NSFW on, no 18+ rooms) or *SFW and
   18+* (adults can opt in; minors never can). Here you can also paste a free
   [Giphy](https://developers.giphy.com/dashboard/) key so people can send GIFs
   from the web chat (or set `GIPHY_API_KEY` in `.env`).
3. **Rooms:** pick which built-in rooms your server offers and add your own.
   A handful of busy rooms beats thirty empty ones; you can add more later.
4. **Network:** join the PureTalk network (recommended): your people can be
   matched with people on puretalk.chat and other servers and visit their
   rooms, and theirs can visit yours. It needs the public `https://` address
   from step 5. The step shows whether puretalk.chat sees your server, and what
   to do if not.
5. **Telegram** (optional): paste a bot token and the server sets everything
   up (next step).

Changes in the wizard apply within seconds; no restart is needed.

More admins and moderators can be added from the admin panel, or from the
command line (safe while the server runs):

```sh
docker compose exec puretalk puretalk-admin list
docker compose exec puretalk puretalk-admin admin someone@example.com   # by email, account id or Telegram id
docker compose exec puretalk puretalk-admin mod someone@example.com
docker compose exec puretalk puretalk-admin remove someone@example.com
```

## 8. Telegram bot (optional)

A Telegram bot lets people use your server from Telegram as well as the web.
A bot can only deliver its messages to one server, so create one for yours:

1. In Telegram, talk to [@BotFather](https://t.me/BotFather): `/newbot`, pick
   a name and a username ending in `bot`, copy the token.
2. In the setup wizard (*Telegram* step), paste the token and press
   **Connect**. The server checks it, points the bot's webhook at
   `PUBLIC_BASE_URL` with a fresh secret, and sets its command menu and
   description. The token is stored in the database, not shown again.
3. Press **Use @yourbot as me** in the wizard and tap Start in the bot: your
   Telegram account becomes your admin account (one account on both).
   "Log in with Telegram" on the web works through the bot too, so there's
   nothing to set in BotFather (no `/setdomain`).

This needs the public `https://` address from step 5. Prefer configuration
files? Set the bot in `.env` instead (it then can't be changed from the web):

```ini
BOT_TOKEN=123456:ABC...
BOT_USERNAME=yourbot
TELEGRAM_MODE=webhook                # or polling, e.g. at home behind NAT
WEBHOOK_SECRET=<random hex>          # openssl rand -hex 32
ADMIN_ID=<your numeric Telegram id>  # optional: this Telegram account is always admin
```

and register the webhook once:

```sh
docker compose up -d
. ./.env
curl -s "https://api.telegram.org/bot$BOT_TOKEN/setWebhook" \
     -d url="$PUBLIC_BASE_URL/api/telegram" -d secret_token="$WEBHOOK_SECRET" -d drop_pending_updates=true
```

## 9. Federation

Servers connect to each other so people can visit other servers' rooms (and,
soon, be matched 1-on-1 across servers). Out of the box your server is in the
**open network**: it introduces itself to puretalk.chat and gets to know the
servers it knows. Nothing to configure.

In the admin panel under *Federation* you can:

- switch to a **private network**: only servers you add yourself (or approve
  when they ask), not connected to the rest;
- **add a server** by domain or IP address (`chat.example.org`,
  `203.0.113.5:8787`);
- approve, block or remove servers.

Your server's name is its address (`chat.example.com`), and other servers
check that it really is. Details: [FEDERATION.md](FEDERATION.md).

## 10. Updating

```sh
cd ~/puretalk
docker compose pull && docker compose --profile https up -d
```

New database migrations are applied on start; take a backup first (next step).
To stay on one release, set `PURETALK_VERSION=1.0` (for example) in `.env`; `latest`
follows every release, `edge` follows the newest code.

**Building it yourself** (to run your own changes): clone `puretalk` and
`puretalk-webapp` next to each other, then in `puretalk`:

```sh
docker compose -f docker-compose.yml -f docker-compose.build.yml --profile https up -d --build
```

## 11. Backups

Back up `./data`. For a consistent copy of the database while it runs:

```sh
sudo apt install -y sqlite3
sudo sqlite3 data/puretalk.db ".backup data/backup-$(date +%F).db"   # sudo: data/ belongs to the container's user (uid 1000)
```

The database holds everything, including a Telegram bot token connected in the
wizard, so keep backups as private as `.env`. Copy the backup and `data/media/` off the server (restic, rsync, your
provider's snapshots). Keep `.env` too: without `MEDIA_SIGNING_KEY` old media
links stop working.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Container restarts, log says `isn't writable` | the container fixes `./data` itself when it starts as root; if you run it with `--user` or on a read-only mount, `sudo chown -R 1000:1000 data` |
| Federation says the other server remembers a different key | your server got a new key (a fresh database): press **Retry** in *Setup → Network*; it's accepted once your https address serves it |
| `unknown flag: --build-context` (building yourself) | Docker without Buildx: install Docker's packages (step 1) or `docker-buildx-plugin` |
| Browser shows a certificate error, Cloudflare shows 526 | No certificate yet: check `docker compose logs caddy`, that DNS points here, `DOMAIN` is right and ports 80/443 are open |
| The web app loads but never connects | The proxy doesn't pass WebSockets on `/api/ws` (Caddy does by default) |
| Telegram bot doesn't answer | Connected in the wizard: press Connect again (it resets the webhook). Set in `.env`: `getWebhookInfo` shows the reason; the URL must be `PUBLIC_BASE_URL/api/telegram` and `secret_token` must equal `WEBHOOK_SECRET` |
| Someone else became admin | They signed up first. Fix it from the command line: `puretalk-admin admin you@…` and `puretalk-admin remove them@…` |
| Verification emails don't arrive | Check `docker compose logs` for the provider's answer; with Resend, `EMAIL_FROM` must be on a verified domain |
| Federation tab shows an error for a server | It's unreachable, not a PureTalk server, or its `FEDERATION_NAME` doesn't match its address |
| Rate limits hit everyone at once | `TRUST_PROXY` is missing or too low, so every request seems to come from the proxy: 1 behind nginx/Caddy, 2 if Cloudflare's proxy is in front of that |
