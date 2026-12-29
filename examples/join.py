#!/usr/bin/env python3
"""Join any PureTalk room from a link (or a server + room name) and chat in it.

    python3 join.py https://app.puretalk.chat/start/party_1735...   # an invite link
    python3 join.py global_sfw_lounge                                # a lobby on puretalk.chat
    python3 join.py global_nsfw_den chat.neagaru.com                 # a room on another instance

Works for anything you can reach: a party someone shared, a permanent lobby, a group.
Logs in as an anonymous 18+ guest and joins as a guest — no account needed — then carries
the conversation on your terminal. Type a line to talk; Ctrl-C to leave.

If the room turns you away (full, banned, or 18+ while you're set to SFW), it says so.
A demo of the public PureTalk API: no account, no key, no libraries, no open port.
"""
import os, sys, urllib.error, urllib.parse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # find puretalk_live beside us
from puretalk_live import guest, api, chat

if len(sys.argv) < 2:
    sys.exit("usage: python3 join.py <invite-link | room-id> [host]")

first = sys.argv[1]
if "://" in first or "/start/" in first:
    # An invite link: pull the host and the room id out of https://<host>/start/<id>.
    url = urllib.parse.urlparse(first if "://" in first else "https://" + first)
    host = url.netloc
    room = urllib.parse.unquote(url.path.rstrip("/").split("/")[-1])
else:
    room = first
    host = (sys.argv[2] if len(sys.argv) > 2 else "puretalk.chat").removeprefix("https://").strip("/")

room = room.split("__ref_")[0]  # a referral tag may be stuck on the end of a shared link

# 1. Become an anonymous 18+ guest (so 18+ rooms let us in too) and join the room.
token = guest(host, age=18, nsfw=True)
try:
    api(host, "/api/rooms/join", {"roomId": room}, token)
except urllib.error.HTTPError as e:
    detail = ""
    try:
        detail = ": " + (__import__("json").load(e).get("message") or "")
    except Exception:
        pass
    sys.exit(f"Could not join {room} on {host} (HTTP {e.code}){detail}")

print(f"\n  Joined {room} on {host} as a guest. Type a line to talk; Ctrl-C to leave.\n")

# 2. Carry the live conversation on this terminal.
chat(host, token)
