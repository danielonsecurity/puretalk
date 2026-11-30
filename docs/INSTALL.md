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

## 1. What you need

- **A Linux server** with a public IP: 1 vCPU and 1 GB RAM are plenty for a
  small community (Debian 12 / Ubuntu 24.04 used below).
- **A domain or subdomain** you can point at it, e.g. `chat.example.com`.
- **Docker Engine with the Compose and Buildx plugins.** Docker's own packages
  include both; the build uses named build contexts, so the old builder alone is
  not enough (`docker buildx version` must work).
  ```sh
  curl -fsSL https://get.docker.com | sh
  sudo usermod -aG docker $USER      # log out and in again
  ```
- **Optional:** a Telegram bot token (step 9) and an email provider for account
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

## 3. Get the code

The server and the web app are two repositories, cloned next to each other
(the build expects `../puretalk-webapp`):

```sh
sudo mkdir -p /srv/puretalk && sudo chown $USER /srv/puretalk && cd /srv/puretalk
git clone https://github.com/danielonsecurity/puretalk
git clone https://github.com/danielonsecurity/puretalk-webapp
cd puretalk
```

## 4. Configure

```sh
cp .env.example .env
```

Edit `.env`. For a public instance with email verification, these are the lines
that matter (everything else can stay as it is):

```ini
PUBLIC_BASE_URL=https://chat.example.com
WEBAPP_URL=https://chat.example.com
TRUST_PROXY=1

# Signs upload and media links. Generate once and keep it:  openssl rand -hex 32
MEDIA_SIGNING_KEY=<random hex>

# Email: Resend ...
EMAIL_PROVIDER=resend
RESEND_API_KEY=re_...
EMAIL_FROM=PureTalk <noreply@example.com>
# ... or SMTP: EMAIL_PROVIDER=smtp, SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS
# ... or none (private instances only): EMAIL_VERIFICATION=off
```

The database and media paths are set in `docker-compose.yml` (`./data`); leave
`DATABASE_PATH` and `MEDIA_DIR` out of `.env`. Rooms, SFW/18+ and Telegram are
set up in the browser later (step 8).

Keep `.env` private (`chmod 600 .env`): it holds your keys.

## 5. Data folder

Everything the instance stores lives in `./data`: the SQLite database, uploaded
media and the server's federation key (keep it: other servers know yours by it).
Nothing to do here: the container creates the folder if needed and gives it to
the app's unprivileged user (uid 1000) when it starts.

## 6. Build and start

```sh
docker compose up -d --build
docker compose logs -f          # Ctrl+C to stop watching
```

The first build takes a few minutes. On first start the server creates the
database and applies all migrations; you should see
`[PURETALK] listening on port 8787`. Check it from the server:

```sh
curl http://127.0.0.1:8787/api/health      # {"ok":true}
```

The port is only open on `127.0.0.1`; the next step puts HTTPS in front.

## 7. HTTPS with Caddy

Caddy gets and renews Let's Encrypt certificates by itself and passes
WebSockets through without extra configuration.

```sh
sudo apt install -y caddy
sudo tee /etc/caddy/Caddyfile >/dev/null <<'EOF'
chat.example.com {
	reverse_proxy 127.0.0.1:8787
	request_body {
		max_size 55MB
	}
}
EOF
sudo systemctl reload caddy
```

Open ports 80 and 443 in your firewall (e.g. `sudo ufw allow 80,443/tcp`).
Then visit `https://chat.example.com`: the web app should load.

Using nginx or another proxy instead? See the nginx block in
[SELF_HOSTING.md](SELF_HOSTING.md); it must forward the `Upgrade` header for
`/api/ws` and send `X-Forwarded-For` (that is what `TRUST_PROXY=1` reads).

## 8. Your admin account and the setup wizard

Open `https://chat.example.com` and **sign up**. The first account on a new
server becomes its admin automatically, so do this before you share the link.
(If you connect Telegram first instead, the first person to start the bot
becomes admin.)

After your profile, the **setup wizard** opens (it's also under *Setup* at
`/admin` later):

1. **Content:** *SFW only* (nobody can turn NSFW on, no 18+ rooms) or *SFW and
   18+* (adults can opt in; minors never can). Here you can also paste a free
   [Giphy](https://developers.giphy.com/dashboard/) key so people can send GIFs
   from the web chat (or set `GIPHY_API_KEY` in `.env`).
2. **Rooms:** pick which built-in rooms your server offers and add your own.
   A handful of busy rooms beats thirty empty ones; you can add more later.
3. **Network:** join the PureTalk network (recommended): your people can be
   matched with people on puretalk.chat and other servers and visit their
   rooms, and theirs can visit yours. It needs the public `https://` address
   from step 7. The step shows whether puretalk.chat sees your server, and what
   to do if not.
4. **Telegram** (optional): paste a bot token and the server sets everything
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

## 9. Telegram bot (optional)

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

This needs the public `https://` address from step 7. Prefer configuration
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

## 10. Federation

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

## 11. Updating

```sh
cd /srv/puretalk/puretalk-webapp && git pull
cd /srv/puretalk/puretalk && git pull
docker compose up -d --build
```

New database migrations are applied on start. Take a backup first (next step).

## 12. Backups

Back up `./data`. For a consistent copy of the database while it runs:

```sh
sudo apt install -y sqlite3
sqlite3 data/puretalk.db ".backup data/backup-$(date +%F).db"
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
| `unknown flag: --build-context` | Docker without Buildx: install Docker's packages (step 1) or `docker-buildx-plugin` |
| Browser shows a certificate error, Cloudflare shows 526 | No certificate yet: check `journalctl -u caddy`, that DNS points here and ports 80/443 are open |
| The web app loads but never connects | The proxy doesn't pass WebSockets on `/api/ws` (Caddy does by default) |
| Telegram bot doesn't answer | Connected in the wizard: press Connect again (it resets the webhook). Set in `.env`: `getWebhookInfo` shows the reason; the URL must be `PUBLIC_BASE_URL/` and `secret_token` must equal `WEBHOOK_SECRET` |
| "Log in with Telegram" says the bot domain is invalid | Send `/setdomain` to @BotFather with your domain (step 9) |
| Someone else became admin | They signed up first. Fix it from the command line: `puretalk-admin admin you@…` and `puretalk-admin remove them@…` |
| Verification emails don't arrive | Check `docker compose logs` for the provider's answer; with Resend, `EMAIL_FROM` must be on a verified domain |
| Federation tab shows an error for a server | It's unreachable, not a PureTalk server, or its `FEDERATION_NAME` doesn't match its address |
| Rate limits hit everyone at once | `TRUST_PROXY=1` is missing, so every request seems to come from the proxy |
