#!/usr/bin/env python3
"""A tiny live PureTalk client — standard library only, no pip install, no open port.

Shared by the sibling examples (party.py, join.py). Three things, and nothing else:

    guest(host)           -> a session token for a fresh anonymous guest
    api(host, path, body) -> one authenticated JSON POST (create a party, join a room)
    chat(host, token)     -> open the realtime socket and talk from your terminal

Import it, or just read it: this is the whole public PureTalk realtime API. No account,
no key, no libraries. A User-Agent is required — the default "Python-urllib" is turned
away by the CDN — so every request here sends an honest one.
"""
import base64, json, os, socket, ssl, struct, sys, threading, time, urllib.request

UA = "puretalk-example/1.0"


def guest(host, *, age=18, nsfw=True):
    """Create an anonymous guest (18+ with adult content on by default) and return its token."""
    return api(host, "/api/auth/guest", {"age": age, "nsfwEnabled": nsfw})["session_id"]


def api(host, path, payload, token=None):
    """POST JSON and return the parsed reply."""
    headers = {"Content-Type": "application/json", "User-Agent": UA}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(f"https://{host}{path}", data=json.dumps(payload).encode(), headers=headers)
    return json.load(urllib.request.urlopen(req))


def chat(host, token):
    """Open a WebSocket to /api/ws and relay the room to and from your terminal.

    You should already be in a room (you created or joined it over the REST API above);
    this just carries the live conversation. Type a line to send it; Ctrl-C to leave.
    """
    # A TLS socket plus the HTTP Upgrade handshake. The token rides in a subprotocol,
    # never in the URL (proxies log URLs).
    sock = ssl.create_default_context().wrap_socket(socket.create_connection((host, 443)), server_hostname=host)
    sock.sendall(
        f"GET /api/ws HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
        f"Sec-WebSocket-Key: {base64.b64encode(os.urandom(16)).decode()}\r\nSec-WebSocket-Version: 13\r\n"
        f"Sec-WebSocket-Protocol: puretalk, token.{token}\r\n\r\n".encode()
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

    # Say hello, then keep the socket warm with a ping every 25 seconds.
    send({"type": "sync", "after_rev": 0})
    threading.Thread(target=lambda: [time.sleep(25) or send({"type": "ping"}) for _ in iter(int, 1)], daemon=True).start()

    def listen():
        for ev in frames():
            if ev.get("type") != "message":
                continue
            m = ev["message"]
            if m.get("direction") != "out":   # "out" = it arrived for us, i.e. from someone else
                continue
            meta = m.get("meta") or {}
            body = meta.get("text") or m.get("text") or ""
            body = "".join(c if c.isprintable() else " " for c in body)  # others wrote it: no control chars
            who = (meta.get("sender") or {}).get("name")
            print((f"{who}> " if who else "") + body, flush=True)

    threading.Thread(target=listen, daemon=True).start()

    client_id = 0
    for line in sys.stdin:                      # each line you type goes to everyone in the room
        line = line.rstrip("\n")
        if line:
            client_id += 1
            send({"type": "send", "client_id": str(client_id), "text": line})
