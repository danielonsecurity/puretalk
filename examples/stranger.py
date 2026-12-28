#!/usr/bin/env python3
"""Talk to a random stranger on PureTalk — standard library only, no pip install.

    python3 stranger.py                    # puretalk.chat
    python3 stranger.py chat.neagaru.com   # any other instance

Logs in as an anonymous 18+ guest, joins the global matchmaking queue, and waits.
When someone is found, type a line to reply; Ctrl-C to leave. This is a demo of the
public PureTalk API: it needs no account, no key, no libraries, no open port.
"""
import base64, json, os, socket, ssl, struct, sys, threading, time, urllib.request

HOST = (sys.argv[1] if len(sys.argv) > 1 else "puretalk.chat").removeprefix("https://").strip("/")

# 1. Create an anonymous guest (18+, adult content on) and get a session token.
#    A User-Agent is required: the default "Python-urllib" is turned away by the CDN.
req = urllib.request.Request(
    f"https://{HOST}/api/auth/guest",
    data=json.dumps({"age": 18, "nsfwEnabled": True}).encode(),
    headers={"Content-Type": "application/json", "User-Agent": "puretalk-stranger/1.0"},
)
session = json.load(urllib.request.urlopen(req))["session_id"]

# 2. Open a WebSocket to /api/ws by hand: a TLS socket plus the HTTP Upgrade handshake.
#    The session token rides in a subprotocol, never in the URL (proxies log URLs).
sock = ssl.create_default_context().wrap_socket(socket.create_connection((HOST, 443)), server_hostname=HOST)
sock.sendall(
    f"GET /api/ws HTTP/1.1\r\nHost: {HOST}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
    f"Sec-WebSocket-Key: {base64.b64encode(os.urandom(16)).decode()}\r\nSec-WebSocket-Version: 13\r\n"
    f"Sec-WebSocket-Protocol: puretalk, token.{session}\r\n\r\n".encode()
)
handshake = b""
while b"\r\n\r\n" not in handshake:
    handshake += sock.recv(1)
assert b" 101 " in handshake, handshake


def send(frame):
    """Send one JSON frame. Client -> server frames must be masked (the WebSocket spec)."""
    body = json.dumps(frame).encode()
    header = struct.pack("!BB", 0x81, 0x80 | min(len(body), 126))
    if len(body) >= 126:
        header += struct.pack("!H", len(body))
    mask = os.urandom(4)
    sock.sendall(header + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(body)))


def frames():
    """Yield each server message as parsed JSON (server -> client frames are never masked)."""
    data = bytearray()

    def need(n):
        while len(data) < n:
            chunk = sock.recv(65536)
            if not chunk:
                raise ConnectionError("closed")
            data.extend(chunk)

    while True:
        need(2)
        opcode, length, head = data[0] & 0x0F, data[1] & 0x7F, 2
        if length == 126:
            need(4); length, head = struct.unpack("!H", data[2:4])[0], 4
        elif length == 127:
            need(10); length, head = struct.unpack("!Q", data[2:10])[0], 10
        need(head + length)
        payload = bytes(data[head:head + length]); del data[:head + length]
        if opcode == 0x8:          # the server closed the socket
            return
        if opcode == 0x1:          # a text frame: our JSON
            yield json.loads(payload)


# 3. Say hello to the server, then ask to be matched with a random person, for free.
send({"type": "sync", "after_rev": 0})
send({"type": "action", "data": "search_global"})
threading.Thread(target=lambda: [time.sleep(25) or send({"type": "ping"}) for _ in iter(int, 1)], daemon=True).start()
print(f"* Anonymous guest on {HOST}. Looking for a stranger (this can take a while).")
print("* Type a line to reply once matched; Ctrl-C to leave.")


def listen():
    for ev in frames():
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
        send({"type": "send", "client_id": str(client_id), "text": line})
