# PureTalk

Anonymous chat for communities, on **Telegram and the web**, with **federation**:
anyone can run a PureTalk server, and servers join one network so people can
visit each other's rooms and meet across servers.

- **1-on-1 matching** with filters (age, gender, language, region), and rooms:
  lounges, topics, regions, an optional 18+ section, parties and clubs.
- **The same account on Telegram and the web**: log in with Telegram (through
  your bot, no extra setup), email or Google.
- **Events and a schedule**: plan a party or game night at a real time, RSVPs
  and reminders.
- **Room games**: Werewolf, Poker, Masquerade, Truth or Dare, an arcade, polls
  and a betting vault.
- **An in-app coin economy**: shop, tips, event prizes and clubs that earn.
- **Telegram groups as PureTalk rooms**: add the bot to a group and it becomes
  a room.
- **Bots**: anyone can write one in a few lines of Python
  ([puretalk-bots](https://github.com/danielonsecurity/puretalk-bots)).
- **Moderation**: reports, jail, bans, a review queue, and a web admin panel
  with every staff tool.
- **24 languages**.

The main server is **[puretalk.chat](https://puretalk.chat)**
(Telegram: [@PureTalkChatBot](https://t.me/PureTalkChatBot)).

## Run your own server

The same code runs two ways. Pick one:

| | **VPS (Docker or Node)** | **Cloudflare** |
|---|---|---|
| What you need | Any Linux server (1 vCPU, 1 GB RAM), a domain | A Cloudflare account and a domain on it |
| Database | SQLite file (`./data`) | D1 |
| Media | A folder, or any S3 store | R2 |
| Realtime | In the Node process | Durable Objects |
| Telegram | Webhook or long polling (works behind NAT) | Webhook |
| Guide | **[docs/INSTALL.md](docs/INSTALL.md)** (step by step, ~30 min) | **[docs/DEPLOY.md](docs/DEPLOY.md)** |

On a VPS it's two files and one command, with the published image
(`ghcr.io/danielonsecurity/puretalk`, amd64 and arm64):

```sh
curl -fsSLO https://raw.githubusercontent.com/danielonsecurity/puretalk/main/docker-compose.yml
curl -fsSL  https://raw.githubusercontent.com/danielonsecurity/puretalk/main/.env.example -o .env
nano .env                                  # DOMAIN, PUBLIC_BASE_URL, ...
docker compose --profile https up -d       # PureTalk + HTTPS (Caddy)
```

Either way you get the **setup wizard** in the browser: content (SFW only or
SFW and 18+), rooms, joining the network, and Telegram. Reference for every
setting: [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md).

### Why run one

- **It's yours**: your name, logo, colours, rooms and rules, on the web and in your
  own Telegram bot. Coin sales in Telegram Stars go to your bot.
- **It isn't empty on day one**: when nobody on your server fits, people are matched
  across the network. You choose when, or not at all.
- **Your Telegram group can be a room** on it: [from group to server](docs/TELEGRAM_GROUP.md).
- **People find it**: open servers are listed on every server's `/servers` page.
- **You decide who you're connected to**: block servers, or follow the blocklist of
  an admin you trust.
- **No lock-in**: the [protocol](docs/PROTOCOL.md) is open, with
  [small example servers](examples/federation) in JavaScript and Python.

### Try the network first

No server, domain or account needed. This puts a tiny server on the network from your
own computer, with one user, you ([how it works](examples/federation)):

```sh
pipx run --spec "git+https://github.com/danielonsecurity/puretalk.git#subdirectory=examples/federation" puretalk-chat --test
```

`--test` talks to a test partner, a program. Leave it out to meet people.

## Repositories

- **puretalk** (this one): the server (API, Telegram bot, federation, games).
- **[puretalk-webapp](https://github.com/danielonsecurity/puretalk-webapp)**:
  the web app (React). The Docker image builds it in; on Cloudflare it runs
  on Pages.
- **[puretalk-bots](https://github.com/danielonsecurity/puretalk-bots)**: the
  Python library for writing bots.

## Federation

Servers find each other through [puretalk.chat](https://puretalk.chat) (or any
server you add), and people visit other servers as themselves; see
[docs/FEDERATION.md](docs/FEDERATION.md). A server can also stay private.

## Development

Node 22.12 or newer.

```sh
npm ci
npm test                 # the whole server against an in-memory database and a fake Telegram
npm run start:node       # a local server on :8787 (data in ./data)
```

How the code is organised: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
Writing bots: [docs/BOTS.md](docs/BOTS.md). Contributions:
[CONTRIBUTING.md](CONTRIBUTING.md). Security issues:
[SECURITY.md](SECURITY.md).

## License

[AGPL-3.0-or-later](LICENSE). If you run a modified PureTalk server for other
people, share your changes with them.
