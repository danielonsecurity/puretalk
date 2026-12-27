# The PureTalk federation protocol

Version 2. This is what servers on the PureTalk network say to each other. It
is all you need to write your own: no PureTalk code or account is involved. Two
small servers, written from this document alone and tested against PureTalk and
each other, show it working in one file each:
[JavaScript](../examples/federation/tiny-server.mjs) and
[Python](../examples/federation/tiny_server.py). How PureTalk itself uses it is described in
[FEDERATION.md](FEDERATION.md).

The protocol is JSON over HTTPS, server to server. A person always belongs to
one *home server*, which speaks for them. "Client" software joins the network by
being a small server for its own user.

MUST, SHOULD and MAY have their usual meaning (RFC 2119).

## Rules for growing it

- Ignore fields, capabilities and error codes you don't know. Never fail on them.
- New features get a **capability** name and, usually, an endpoint of their own.
  Use one only with servers that list it. An unknown endpoint answers `404`.
- Name capabilities outside this document after a domain you own, e.g.
  `example.com/drawing`.
- `protocol` only goes up when something existing changes meaning. A server
  refuses another whose `min_protocol` is above its own `protocol`.

## Servers and names

A server's **name** is the host, and port if it isn't the default, of its public
URL, in lower case: `chat.example.com`, `203.0.113.5:8787`. It has one Ed25519
key pair, which it keeps. Public keys are written as the 32 raw bytes in
unpadded base64url.

All paths below start with `/api/federation/v1`.

### `GET /server` (not signed)

```json
{
  "network": "puretalk",
  "software": "my-server",
  "name": "chat.example.com",
  "url": "https://chat.example.com",
  "key": "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo",
  "protocol": 2,
  "min_protocol": 1,
  "capabilities": ["sig2", "dedupe", "chat-id", "lean-offer"],
  "mode": "open",
  "description": "Optional, shown to people",
  "online": 12, "rooms": 3, "nsfw": false
}
```

`network`, `name`, `key`, `protocol` and `capabilities` are required. `name`
MUST be the host this was fetched from. Only a server's own address says what
its key is: never take it from a third server. Don't follow redirects to
another host. (Servers before protocol 2 have no `network`; they say
`"software": "puretalk"`, and only accept others that do too.)

| Capability | Meaning |
|---|---|
| `sig2` | Signs and checks requests as below. Required in protocol 2 |
| `dedupe` | Shows a message once however often its `ref` arrives, so sending can be retried |
| `chat-id` | Understands `chat` in `/chat/send` and `/chat/end` |
| `lean-offer` | Matching works without a name until it's confirmed |
| `media` | Takes files at `/media/<ext>` |

## Signing

Every request except `GET /server` carries:

| Header | |
|---|---|
| `X-PT-Server` | the sender's name |
| `X-PT-Key` | the sender's public key |
| `X-PT-To` | the receiver's name |
| `X-PT-Time` | milliseconds since 1970, decimal |
| `X-PT-Nonce` | 16 to 64 random characters from `A-Z a-z 0-9 _ -`, new for every attempt |
| `X-PT-Signature-2` | the Ed25519 signature, unpadded base64url |

The signed text is these lines, joined with `\n`, nothing after the last:

```
puretalk-fed-2
<X-PT-Server, lower case>
<X-PT-To, lower case>
<METHOD>
<path, without the query>
<X-PT-Time>
<X-PT-Nonce>
<SHA-256 of the body's bytes, unpadded base64url>
```

The receiver MUST check, and refuse with the given error otherwise:

1. `X-PT-To` is its own configured name, not the request's `Host` (`401 wrong_destination`).
2. The time is within 5 minutes of its clock (`401 clock_skew`).
3. The signature (`401 bad_signature`).
4. The sender is a known, approved server and the key is the one on record
   (`403 pending_approval`, `blocked`, `key_mismatch`).
5. The nonce is new for that sender; remember it for at least 10 minutes (`401 replayed`).

`/hello` has no record to check against yet; it proves the key as described there.

**Test vector.** Private key seed (hex)
`9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60`, public key
`11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo`; `POST
/api/federation/v1/chat/end` from `a.example` to `b.example`, time
`1767225600000`, nonce `0123456789abcdef`, body `{"from":"1","to":"2"}`:

```
o_v2kgd5rHarF41m5Tm9IJ7XF5c0R4TcVztHcqVAFF8WBMpJeQnTkoEAAzVllkWFObzzD_8ISliTjiWJsOZJBw
```

### Protocol 1

Older servers send `X-PT-Signature` instead, over `METHOD\npath\ntime\nbody
hash`. It doesn't say who the request is for, so whoever receives one can pass
it on to someone else. New software SHOULD NOT accept it, and SHOULD set
`min_protocol` to 2. A server that does MUST refuse it from any server known to
support `sig2`.

## Joining

### `POST /hello` `{ "url": "https://chat.example.com" }`

Introduces the sender. The receiver fetches `GET <url>/server` and MUST check
that the host of `url` is `X-PT-Server` *before* changing anything, and that the
key there is the one that signed. Answers `200 { "status": "approved", "name" }`
or `403 { "error": "pending_approval" }` when a person has to decide. A key on
record is only replaced when the server's own `https` address serves the new one.

### `GET /peers`

`{ "peers": [{ "name", "url", "key" }] }`: other servers to introduce yourself
to. Check each at its own address. Servers in `private` mode return none, and
are not to be listed.

## People

```json
{ "id": "opaque", "age": "27", "gender": "w", "nsfwEnabled": false,
  "botLang": "en", "verified": true, "filters": null,
  "nickname": "Ada", "bio": "", "country": "Romania" }
```

`id` is 1 to 100 of `A-Z a-z 0-9 _ . : -`, and stays the same for a person, so
that blocks last. It SHOULD NOT be usable for anything else. `age` is 13 to 99 and
required. `gender` is `m`, `w`, `d` or `a`. `filters` is null or
`{ "genderPref": ["w"], "ageMin": 20, "ageMax": 40 }`. The names, `bio` and
`country` are plain text: escape them when showing them.

A server MUST NOT match anyone under 18 with a person whose `nsfwEnabled` is
true, and both servers check this for themselves.

## 1-on-1

```
A (someone is searching)                 B (someone may be waiting)
  POST /match/offer  { ticket, user } ──►  reserves someone for 30 s
                                     ◄──  { candidate }  or  { candidate: null }
  POST /match/confirm { ticket, accept, user } ──►  the chat starts
                                     ◄──  { ok: true, user }
  POST /chat/send  ◄──►   POST /chat/send
  POST /chat/end   ◄──►   POST /chat/end
```

### `POST /match/offer` `{ ticket, user }`

`ticket` is a new random id (16 to 64 characters). `user` and `candidate` leave
out `nickname`, `bio` and `country`; those only travel in the confirmation. An
offer also tells B that A has someone waiting, so B SHOULD ask A first when
someone starts searching there.

### `POST /match/confirm` `{ ticket, accept: true, user }`

`user` is complete now, and so is the one in the answer. `accept: false` lets
the person go; do it for every candidate you don't take. `404 unknown_ticket` or
`409 gone` mean it's too late. The ticket is the chat's id from here on.

### `POST /chat/send`

```json
{ "chat": "<ticket>", "from": "<sender's id>", "to": "<receiver's id>",
  "ref": "m1", "reply_ref": "m0", "text": "hi",
  "media": { "kind": "photo", "url": "…", "emoji": "…", "name": "…" } }
```

`text` (plain, at most 4096 characters) or `media` is required. `ref` names the
message on both servers, `reply_ref` one it answers: up to 80 of
`A-Z a-z 0-9 _ . : -`. `200` means it has arrived. `409` means there is no such
chat: end it on your side too. On no answer, `429` or `5xx`, send it again with
the same `ref` and a new nonce, keeping the order, and give up after a few
minutes; don't do that with a server without `dedupe`. Text is never a command.

`kind` is `photo`, `video`, `animation`, `sticker`, `voice`, `audio`, `document`
or `video_note`. Show an unknown one as text. Opening a link reveals the
reader's address to its host, so only show links to your own copy, to the
sending server, or to GIF services you trust.

### `POST /chat/end` `{ chat, from, to }`

The person left. Ignore it when `chat` isn't the current one.

### `POST /report` `{ from, target, reason }`

`from` reports your user `target`. Only accept it about people who really chatted.

### `POST /media/<ext>` (capability `media`)

The body is the file, 20 MB at most. Answers `{ "url" }`, to be used in
`media.url`. The type follows from the extension; never store anything a browser
would run. Extensions PureTalk takes: jpg jpeg png webp gif mp4 webm mov tgs ogg
mp3 m4a pdf bin.

## Visiting

A server MAY let people from others use it as themselves: `POST /visit { user }`
answers `{ host, user_id, token }`, and `POST /leave { remote_user_id }` ends it.
The home server then connects to `wss://<host>/api/ws?token=…` and speaks the
same frames as PureTalk's web app (docs/ARCHITECTURE.md). This part follows
PureTalk's own interface and isn't needed to be on the network; answer `404`.

If you do: a host is not trusted by its visitors' home. Treat its text and links
as untrusted, and never let one of its buttons act on the home server.

## Limits and errors

Bodies are at most 16 KB (media 20 MB). Errors are
`{ "error": "code", "message": "optional, for people" }`. `429` means slow down;
PureTalk takes 1200 requests, 300 offers and 60 files a minute from one server.
Don't put message content or tokens in logs.

## What this protects, and what it doesn't

- Nobody can speak for another server, reuse a request, or send it elsewhere.
- Messages are **not end-to-end encrypted**: both home servers can read them.
- Over plain `http`, traffic can be read and a first contact can be faked. Use
  `https` for anything but a private network.
- A server's word about its people (age, gender, verified) is only as good as the
  server. Block the ones that lie.
- `GET <url>/server` is a request to an address someone else chose. Limit how
  often you do it, and what your server can reach on its internal network.
