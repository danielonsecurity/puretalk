#!/usr/bin/env python3
"""Open a temporary PureTalk party, print a link to share, and chat in it from your terminal.

    python3 party.py                      # a 10-person room on puretalk.chat
    python3 party.py 25                    # room for up to 25 people
    python3 party.py 2                     # a one-on-one room
    python3 party.py 25 chat.neagaru.com   # on any other instance

Logs in as an anonymous 18+ guest, opens a private (link-only) 18+ party, prints its
invite link, and drops you into it. Share the link with whoever you like: each person
opens it, sets an age (under 18 can't get in), and — because this room is 18+ — turns
on adult content; then they chat as guests, no account needed. Type to talk; Ctrl-C to
leave. The party exists only while people are in it: when the last person leaves, it's
gone. (That's you too — so keep this running while the party is on.)

A demo of the public PureTalk API: no account, no key, no libraries, no open port.
Want an SFW room instead? Set TYPE = "sfw" and nsfw=False in the guest() call below.
"""
import os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # find puretalk_live beside us
from puretalk_live import guest, api, chat

# Capacity (2–100) and host come off the command line; a bare number is the size.
size, host = 10, "puretalk.chat"
for arg in sys.argv[1:]:
    if arg.isdigit():
        size = max(2, min(100, int(arg)))
    else:
        host = arg.removeprefix("https://").strip("/")

TYPE = "nsfw"  # "nsfw" (18+, adult content on) or "sfw" (keep it clean)

# 1. Become an anonymous guest who may host an 18+ room, then open the party.
token = guest(host, age=18, nsfw=TYPE == "nsfw")
party = api(
    host,
    "/api/parties",
    {"topic": f"Pop-up chat ({size} max)", "type": TYPE, "private": True, "startIn": 0, "capacity": size},
    token,
)["party"]

gate = "18+ (adult content must be on to join)" if TYPE == "nsfw" else "all ages"
print(f"\n  Your party is live on {host} — up to {size} people, {gate}.")
print(f"  Share this link (it closes when everyone leaves):\n\n    {party['link']}\n")
print("  You're in. Type a line to talk; Ctrl-C to leave.\n")

# 2. Carry the live conversation on this terminal.
chat(host, token)
