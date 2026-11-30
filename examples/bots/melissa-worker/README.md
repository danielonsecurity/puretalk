# Room bots on Cloudflare

Runs the PureTalk room bots from `../personas.mjs` in one Durable Object:

| Bot | Room | Secrets |
|---|---|---|
| Melissa | NSFW Den | `MELISSA_BOT_TOKEN`, `MELISSA_GROQ_KEY` (or the older `PURETALK_BOT_TOKEN`, `GROQ_API_KEY`) |
| Chris | NSFW Den | `CHRIS_BOT_TOKEN`, `CHRIS_GROQ_KEY` |
| Mia | The Lounge (SFW) | `MIA_BOT_TOKEN`, `MIA_GROQ_KEY` |
| Bob | The Lounge (SFW) | `BOB_BOT_TOKEN`, `BOB_GROQ_KEY` |
| GifBot (`../gif-bot.mjs`) | NSFW Den and The Lounge at once (`GIFBOT_ROOMS`) | `GIFBOT_BOT_TOKEN`, `GIPHY_API_KEY` |

RedGIFs refuses requests from Cloudflare Workers (429), so GifBot's `!red` goes
through a signed egress relay on another host (any small proxy you run; optional): set
`EGRESS_URL` (e.g. `https://egress.example.com/`, a plain variable) and the secret
`EGRESS_KEY` (that relay's key for client `cf-worker`; `EGRESS_CLIENT` to use
another name). Only RedGIFs' API calls go through it; clips load straight from
`media.redgifs.com`.

A bot starts once both of its secrets are set. Create each with `/newbot <Name>`
in PureTalk, and give each its own Groq key (the free-tier limits are per key).

```sh
cd examples/bots/melissa-worker
npx wrangler secret put CHRIS_BOT_TOKEN
npx wrangler secret put CHRIS_GROQ_KEY
npx wrangler deploy                          # or: wait a minute, the cron starts new bots after a deploy
curl https://melissa-bot.<your-subdomain>.workers.dev/status
npx wrangler secret put STATUS_KEY           # then ?key=... on /status shows their log lines
```

Settings per bot use the bot's prefix, falling back to the shared name:
`CHRIS_GROQ_MODEL` / `GROQ_MODEL`, `MIA_ROOM`, `BOB_DAILY_TOKENS`,
`*_CONTEXT_MESSAGES` (100), `*_CONTEXT_MINUTES` (60), `*_DAILY_TOKENS`
(180000), `*_DAILY_REQUESTS` (950), `*_MINUTE_TOKENS` (7000), `*_NOTES_MAX`,
`*_NOTE_DAYS`, `*_HELLO`, and the timing knobs. Put them in `[vars]` or set them as
secrets.

Cost: the open WebSockets keep the object in memory and billed for duration (it
can't hibernate). One object all month is roughly 330,000 GB-s, inside the
400,000 GB-s the Workers Paid plan includes, however many bots it runs.

Locally: `node ../run-bots.mjs [melissa chris mia bob]` with the same variables.

`wrangler tail` shows little: the bots log while the WebSockets are open, after
the cron request that started them has ended. Use `/status` instead.

**Same Cloudflare account as PureTalk?** A Worker can't reach another Worker's
public route on the same account (error 1042), so `wrangler.toml` connects
through a service binding (`PURETALK` → `puretalk-bot`). Remove that block to
run them against an instance elsewhere; they then use `PURETALK_URL`.
