# Federation

Users of one PureTalk instance can **visit** another: match with its people,
join its lounges and play its games, while keeping their own account at home.

The protocol itself is specified in [PROTOCOL.md](PROTOCOL.md), so that other
software can join the network too; there are small example servers in
[JavaScript](../examples/federation/tiny-server.mjs) and
[Python](../examples/federation/tiny_server.py).

```
 your browser / Telegram ──► HOME instance ══ outbound WebSocket ══► HOST instance
 (unchanged apps)            (e.g. Docker on a laptop)               (e.g. puretalk.chat)
```

## How it works

1. The home server asks the host for a guest account for the user
   (`POST /api/federation/v1/visit`, signed with the home server's Ed25519 key).
2. The host creates (or reuses) a guest account and returns a token. To the
   host, that guest is an ordinary web user, so matching, lounges, games, bots
   and moderation need nothing special there. Its messages show the user's
   home server (`Name 🌐home.example`).
3. The home server connects to the host's `/api/ws` with that token, the same
   protocol as the web app, and relays:
   - host → user: messages, edits, deletes, buttons, reply keyboards, state.
     These appear in the user's normal chat, web or Telegram, with message ids
     mapped (`fed_msg_map`) so edits, replies and buttons keep working.
   - user → host: messages, replies, button presses, web shell actions. Room
     and matching REST calls are proxied too.
4. `/home` (or the button) ends the visit; the host takes the guest out of
   its chat or room.

The host never connects back to the home server, so a home instance can run
behind NAT. If the user's last web tab closes, the link drops, and the host
handles it like any web user leaving; visits resume after a restart.

## 1-on-1 across servers

Visiting is for another server's rooms and games. 1-on-1 matching needs no
visit: when nobody on your server fits, it asks the servers it federates
with, and you can be matched with someone there while both of you stay home.

1. Your server offers you to its peers (`POST /api/federation/v1/match/offer`)
   with what matching needs (age, gender, NSFW, language, filters of a
   targeted search). Your name, bio and country only travel once a match is
   confirmed. People still waiting are offered again every minute.
2. A peer with someone fitting reserves them for 30 seconds and answers with
   their profile. Your server takes you out of its queue only if you're still
   searching, and confirms (`/match/confirm`); otherwise the reservation lapses.
   Nobody is matched twice.
3. Each side now has a *stand-in*: a local account for the person on the other
   server, in an ordinary 1-on-1 with its own user, so the match card, /stop,
   /next, ratings, translation and safety checks work as usual. Nothing is
   sent to a stand-in itself; what you write goes to your partner's server
   (`/chat/send`), which shows it to them as coming from you (`Name 🌐yourserver`).
   Media is handed over as a file (see [Media](#media)).
   Commands are never run on the other server.
4. When either side leaves, however it happens, the other server is told
   (`/chat/end`) and your partner gets the usual "left" message.

Replies thread on both sides: each message keeps the id its author's server
gave it. When you start searching, up to 15 servers are asked, five at a time: first
those that offered someone in the last 3 minutes (they probably still have them
waiting), then those heard from lately. Servers that didn't answer are left out for 2
minutes. The first fitting answer wins at once, and the others are released.

A message the other server doesn't take (no answer, overloaded) is kept in
`fed_outbox` and sent again after 2, 5 and 15 seconds and then every minute, in order,
for 10 minutes. After that it's deleted and you're told. The other server shows each
message once, however often it arrives.

Blocks and "next" skips count across servers: someone you blocked or skipped
keeps the same stand-in, so you aren't matched again, whichever side searches.
A report about someone on another server is recorded here and also sent to
their server (`POST /api/federation/v1/report`), which handles it with its own
rules and staff, as a report from your stand-in there; it's only accepted about
someone you actually chatted with.

Edits and reactions aren't relayed yet (not within one server either).

Works on Node and Cloudflare alike (plain signed HTTPS requests).

## For server owners

- **Your own brand** (*Setup → Brand*): name, logo, colour, one-line description,
  welcome text, topic and languages, on the web, in your Telegram bot, in emails
  and in the server list. A small link says the server is part of the network.
- **Who your people are matched with** (*Setup → Network*): your own members first
  and then the network right away (the default), your own only for the first 20
  seconds, or only your own. You can also limit it to people from other servers
  who speak certain languages.
- **Numbers** (*Admin → Federation*): people online and searching across the
  network, and this week's chats and visits between servers. Only counts are kept.
- **The public list**: every open server has a page at `/servers` with the open
  servers it knows, for people choosing one (JSON: `/api/network/directory`).
  You're listed unless you turn it off, and you can unlist servers on yours.
- **Shared blocklists**: publish which servers you block, and follow the blocks of
  admins you trust. A list never overrides a server you added, approved or blocked
  yourself, and its blocks go away when you stop following it.

- **Check connection** (*Setup → Network*, *Admin → Federation*): tries your address and a
  whole test chat with another server, and says in words what's wrong.

## Test chats and programs

A test chat is between two programs. It has its own endpoint, table and test partner
(`src/platform/federation/testchat.js`) and never looks at the queue, so it can't reach
someone who is searching, and isn't counted. Programs carry `bot: true` and no age, and
are never matched with people.

## Relay: servers without an address

A server with `RELAY_DOMAIN` set gives small servers an address like
`pt-k7f3….net.example.com`, passed on over a WebSocket they open
(`src/platform/federation/relay.js`; [setting it up](DEPLOY.md)). The name is made from the server's key,
which every server checks. It's for software that only speaks the protocol, like
`examples/federation`: a full PureTalk has web pages and files, and needs its own address.
On Node it works too, with a wildcard DNS record and certificate in front.

What passes through can be read by the relay's owner, like messages by any home server.

## Friends across servers

After a 1-on-1 with someone on another server, *Add friend* works as usual. Both
have to agree. Friends show up in the normal list as on, busy or away (never which
room they're in), and one tap asks them for a chat; both stay on their own
servers. Removing or blocking someone ends it on both. The code is
`src/platform/federation/friends.js`.

## Finding and trusting servers

A server is named after its address: the host (and port) of its
`PUBLIC_BASE_URL`, e.g. `chat.example.com` or `203.0.113.5:8787`. An IP
address works as well as a domain; a plain-`http` address works too, but its
traffic isn't encrypted. Each server has an Ed25519 key pair created on first
start (`kv_store.federation_key`) and signs every server-to-server request. A
signature is good for one server, once, within 5 minutes.

A signature alone doesn't prove a name, so before a server is trusted its
address must serve the same name and key (`GET /api/federation/v1/server`).
That's checked when a server introduces itself (`POST /api/federation/v1/hello`)
and for every server learned from someone else, at its own address. A trusted
server's key is pinned; a different key later is only accepted when the server's own
`https` address serves it. A server without a checked address (behind NAT) that lost its
key has to be removed by the admin before it can introduce itself again.

The admin chooses the mode (admin panel → Federation):

- **Open** (default): the server introduces itself to the seed servers
  (`puretalk.chat`) and accepts servers that introduce themselves with a
  checked address. Every 30 minutes it asks its peers for theirs (`GET
  /api/federation/v1/peers`) and introduces itself to the new ones, so if A
  knows B and B knows C, A and C get to know each other. Any server can be
  blocked.
- **Private**: only servers the admin adds by address, or approves when they
  ask (a Telegram message to the admin and the Federation tab). Nothing is
  learned from others, the server's peers aren't shared, and other servers
  don't pass it on.

Visitors trust their home server's word on age, gender and NSFW settings, so
block servers you don't trust to verify them.

## Configuration

Everything can be done in the admin panel; these are the optional defaults.

| Variable | Meaning |
|---|---|
| `FEDERATION_MODE` | `open` (default) or `private`, until the admin changes it in the panel |
| `FEDERATION_SEEDS` | Where an open server starts, comma-separated (default `https://puretalk.chat`; empty for none) |
| `FEDERATION_HOSTS` | Servers to always connect to, comma-separated, in either mode |
| `FEDERATION_AUTO_APPROVE` | Server names accepted without approval, or `*` (testing) |
| `FEDERATION_NAME` | Only if the name must differ from the address host; others check that they match, so normally leave it unset |
| `FEDERATION=off` | Turn federation off |

Visiting works from Node servers and Cloudflare alike (there, the visitor's own
`UserHub` Durable Object holds the link).

The server you visit isn't trusted by yours: its links are checked, and its buttons only
ever act there, also after the visit.

## Media

Photos, videos, GIFs, stickers (animated ones too), voice messages, audio, round
videos and documents work in 1-on-1s across servers and while visiting, from Telegram
and the web. Your server sends the file itself to the other one (`POST
/api/federation/v1/media/<ext>`, signed, 20 MB at most, 60 a minute per server), which
keeps its own copy, deletes it with its other uploads (48 hours by default) and shows it
like any file sent there. So a server without a public address can send media too.
GIPHY and RedGIFs links go as links.

A server that takes no files (it doesn't list `media`) gets a link instead in 1-on-1s;
when visiting one, you're told that it can't receive files.

## Not yet

- The guest has its own coin wallet on the host.
