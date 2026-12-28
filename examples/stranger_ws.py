#!/usr/bin/env python3
"""Talk to a random stranger on PureTalk — the short version, with the `websockets` library.

    pip install websockets
    python3 stranger_ws.py                    # puretalk.chat
    python3 stranger_ws.py chat.neagaru.com   # any other instance

Same demo as stranger.py (anonymous 18+ guest, global matchmaking), but the library
does the WebSocket plumbing, so it's about half the code. stranger.py needs nothing
but the Python standard library; this one trades that for brevity.
"""
import json, sys, threading, urllib.request
from websockets.sync.client import connect

HOST = (sys.argv[1] if len(sys.argv) > 1 else "puretalk.chat").removeprefix("https://").strip("/")
UA = "puretalk-stranger/1.0"  # the default "Python-urllib" is turned away by the CDN

# 1. Create an anonymous guest (18+, adult content on) and get a session token.
req = urllib.request.Request(
    f"https://{HOST}/api/auth/guest",
    data=json.dumps({"age": 18, "nsfwEnabled": True}).encode(),
    headers={"Content-Type": "application/json", "User-Agent": UA},
)
session = json.load(urllib.request.urlopen(req))["session_id"]

# 2. Connect the WebSocket. The token rides in a subprotocol, never in the URL.
ws = connect(f"wss://{HOST}/api/ws", subprotocols=["puretalk", f"token.{session}"], user_agent_header=UA)

# 3. Say hello, then ask to be matched with a random person, for free.
ws.send(json.dumps({"type": "sync", "after_rev": 0}))
ws.send(json.dumps({"type": "action", "data": "search_global"}))
print(f"* Anonymous guest on {HOST}. Looking for a stranger (this can take a while).")
print("* Type a line to reply once matched; Ctrl-C to leave.")


def listen():
    for raw in ws:
        ev = json.loads(raw)
        if ev.get("type") == "message":
            m = ev["message"]
            if m.get("direction") == "out" and m.get("text"):   # "out" = it came from the other person
                clean = "".join(c if c.isprintable() else " " for c in m["text"])  # they wrote it: no control chars
                print("stranger> " + clean, flush=True)


threading.Thread(target=listen, daemon=True).start()

client_id = 0
for line in sys.stdin:                      # each line you type is sent to whoever you're matched with
    line = line.rstrip("\n")
    if line:
        client_id += 1
        ws.send(json.dumps({"type": "send", "client_id": str(client_id), "text": line}))
