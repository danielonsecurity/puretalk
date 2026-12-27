"""A complete server for the PureTalk network in one file, in Python.

Written from docs/PROTOCOL.md alone: it shares no code with PureTalk, or with
the JavaScript example next to it. It has one user, "Pyecho", who waits for a
1-on-1 and says back what they're told, in capitals. To make it yours, subclass
TinyServer and write your own on_message(); chat.py next to it does that.

    pip install cryptography
    python tiny_server.py https://my.example.com 8080 https://puretalk.chat
                          (our public address)   (port) (a server to join)

It listens on 127.0.0.1: put a reverse proxy with https (Caddy, nginx) in front.
State is in memory and the key is new on every start; a real server keeps its key.
"""

import base64
import hashlib
import json
import re
import secrets
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

API = "/api/federation/v1"
MAX_BODY = 16 * 1024
SKEW_MS = 5 * 60 * 1000


def b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def now_ms() -> int:
    return int(time.time() * 1000)


def host_of(url: str) -> str:
    return urlsplit(url).netloc.lower()


def signed_text(sender, receiver, method, path, time_ms, nonce, body: bytes) -> bytes:
    """What both sides sign (PROTOCOL.md, "Signing")."""
    body_hash = b64(hashlib.sha256(body).digest())
    return "\n".join(["puretalk-fed-2", sender, receiver, method, path, time_ms, nonce, body_hash]).encode()


class Refused(Exception):
    def __init__(self, status, error):
        super().__init__(error)
        self.status, self.error = status, error


class NoRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None  # an address must answer for itself


http_client = urllib.request.build_opener(NoRedirects)
# Say who we are: Cloudflare, among others, refuses Python's default ("Python-urllib").
http_client.addheaders = [("User-Agent", "tiny-server-python")]


class TinyServer:
    def __init__(self, url, **user):
        self.url = url
        self.name = host_of(url)
        self.private_key = Ed25519PrivateKey.generate()
        self.key = b64(self.private_key.public_key().public_bytes_raw())
        self.user = {
            "id": "pyecho", "nickname": "Pyecho", "bio": "I'm a program.", "country": "",
            "age": "30", "gender": "a", "nsfwEnabled": False, "botLang": "en", "verified": True, "filters": None,
            **user,
        }
        self.peers = {}  # name -> {"url", "key"}
        self.seen = {}  # nonces and message refs -> when to forget them
        self.held = None  # reserved for someone, not confirmed yet
        self.chat = None  # {"id", "peer", "them"}
        self.lock = threading.RLock()

    # --- asking others ---

    def server_info(self, url):
        """A server is what its own address says it is."""
        with http_client.open(f"{url}{API}/server", timeout=8) as res:
            info = json.loads(res.read(MAX_BODY))
        if info.get("network") != "puretalk" or str(info.get("name")).lower() != host_of(url):
            raise Refused(400, "name_mismatch")
        return {"url": url, "key": info["key"]}

    def call(self, url, path, payload):
        body = json.dumps(payload).encode()
        receiver, time_ms, nonce = host_of(url), str(now_ms()), secrets.token_urlsafe(18)
        signature = self.private_key.sign(signed_text(self.name, receiver, "POST", API + path, time_ms, nonce, body))
        request = urllib.request.Request(url + API + path, data=body, method="POST", headers={
            "Content-Type": "application/json",
            "X-PT-Server": self.name,
            "X-PT-Key": self.key,
            "X-PT-To": receiver,
            "X-PT-Time": time_ms,
            "X-PT-Nonce": nonce,
            "X-PT-Signature-2": b64(signature),
        })
        try:
            with http_client.open(request, timeout=8) as res:
                return res.status, json.loads(res.read(MAX_BODY))
        except urllib.error.HTTPError as e:
            return e.code, {}

    def join(self, url):
        self.peers[host_of(url)] = self.server_info(url)
        return self.call(url, "/hello", {"url": self.url})

    # --- your side: change these ---

    def on_match(self, them):
        """A chat started. them: nickname, age, gender, bio, country, server."""

    def on_message(self, text):
        self.say(text.upper())

    def on_left(self):
        """They left the chat."""

    # --- talking to people ---

    def look_for_someone(self):
        """Asks every server we know for someone who's waiting. True when a chat started."""
        lean = {k: v for k, v in self.user.items() if k not in ("nickname", "bio", "country")}
        for peer, server in list(self.peers.items()):
            ticket = secrets.token_urlsafe(18)
            try:
                status, answer = self.call(server["url"], "/match/offer", {"ticket": ticket, "user": lean})
                them = answer.get("candidate") if status == 200 else None
                if not them:
                    continue
                # Both servers check this, whatever the other one decided.
                adult = re.fullmatch(r"1[89]|[2-9][0-9]", str(them.get("age")))
                with self.lock:
                    accept = bool(adult) and not self.chat
                    if accept:
                        self.chat = {"id": ticket, "peer": peer, "them": str(them["id"])}
                status, answer = self.call(server["url"], "/match/confirm", {"ticket": ticket, "accept": accept, "user": self.user if accept else None})
            except OSError:
                status, accept = 0, self.chat is not None and self.chat["id"] == ticket
            if not accept:
                continue
            if status == 200:
                self.on_match({**(answer.get("user") or {}), "server": peer})
                return True
            self.chat = None
        return False

    def say(self, text):
        """Sends a message to whoever we're chatting with. True when it arrived."""
        chat = self.chat
        if not chat:
            return False
        message = {"chat": chat["id"], "from": self.user["id"], "to": chat["them"], "ref": secrets.token_hex(8), "text": text}
        for wait in (1, 3, 0):  # the same ref each time, so it's shown once
            try:
                status, _ = self.call(self.peers[chat["peer"]]["url"], "/chat/send", message)
            except OSError:
                status = 0
            if status == 409:  # they no longer have this chat
                with self.lock:
                    if self.chat is chat:
                        self.chat = None
                        self.on_left()
                return False
            if status == 200:
                return True
            if wait:
                time.sleep(wait)
        return False

    def leave(self):
        chat, self.chat = self.chat, None
        if chat:
            self.call(self.peers[chat["peer"]]["url"], "/chat/end", {"chat": chat["id"], "from": self.user["id"], "to": chat["them"]})

    # --- answering other servers ---

    def once(self, key):
        with self.lock:
            now = now_ms()
            self.seen = {k: until for k, until in self.seen.items() if until > now}
            if key in self.seen:
                return False
            self.seen[key] = now + 60 * 60 * 1000
            return True

    def authenticate(self, headers, method, path, body):
        def header(name):
            return headers.get(name) or ""

        sender, receiver = header("X-PT-Server").lower(), header("X-PT-To").lower()
        time_ms, nonce, key = header("X-PT-Time"), header("X-PT-Nonce"), header("X-PT-Key")
        if receiver != self.name:
            raise Refused(401, "wrong_destination")
        if not re.fullmatch(r"[0-9]{1,16}", time_ms) or abs(now_ms() - int(time_ms)) > SKEW_MS:
            raise Refused(401, "clock_skew")
        if not re.fullmatch(r"[A-Za-z0-9_-]{16,64}", nonce):
            raise Refused(401, "bad_nonce")
        try:
            text = signed_text(sender, receiver, method, path, time_ms, nonce, body)
            Ed25519PublicKey.from_public_bytes(unb64(key)).verify(unb64(header("X-PT-Signature-2")), text)
        except (InvalidSignature, ValueError):
            raise Refused(401, "bad_signature") from None
        return sender, key, nonce

    def handle(self, headers, method, path, body):
        if (method, path) == ("GET", f"{API}/server"):
            return {
                "network": "puretalk", "software": "tiny-server-python", "name": self.name, "url": self.url,
                "key": self.key, "protocol": 2, "min_protocol": 2, "mode": "open",
                "capabilities": [],
                "online": 1, "rooms": 0, "nsfw": False,
            }
        sender, key, nonce = self.authenticate(headers, method, path, body)
        data = json.loads(body or b"{}")
        if not isinstance(data, dict):
            raise Refused(400, "bad_json")

        if (method, path) == ("POST", f"{API}/hello"):
            url = str(data.get("url", "")).rstrip("/")
            if not re.match(r"https?://", url) or host_of(url) != sender:
                raise Refused(400, "name_mismatch")
            info = self.server_info(url)
            if info["key"] != key:
                raise Refused(403, "key_mismatch")
            self.peers[sender] = info
            return {"status": "approved", "name": self.name}

        if sender not in self.peers:
            raise Refused(403, "pending_approval")
        if self.peers[sender]["key"] != key:
            raise Refused(403, "key_mismatch")
        if not self.once(f"req:{sender}:{nonce}"):
            raise Refused(401, "replayed")

        routes = {
            ("GET", "/peers"): lambda peer, _: {"peers": [{"name": n, **p} for n, p in self.peers.items()]},
            ("POST", "/match/offer"): self.offer,
            ("POST", "/match/confirm"): self.confirm,
            ("POST", "/chat/send"): self.message,
            ("POST", "/chat/end"): self.end,
        }
        route = routes.get((method, path.removeprefix(API)))
        if not route:
            raise Refused(404, "not_found")
        with self.lock:
            return route(sender, data)

    def offer(self, peer, data):
        them = data.get("user") or {}
        busy = self.chat or (self.held and self.held["until"] > now_ms())
        # Only adults: the one user here is one.
        if busy or not re.fullmatch(r"1[89]|[2-9][0-9]", str(them.get("age"))):
            return {"candidate": None}
        self.held = {"ticket": data.get("ticket"), "peer": peer, "them": str(them.get("id")), "until": now_ms() + 30_000}
        # Who they are only comes with the confirmation.
        return {"candidate": {k: v for k, v in self.user.items() if k not in ("nickname", "bio", "country")}}

    def confirm(self, peer, data):
        held = self.held
        if not held or (held["ticket"], held["peer"]) != (data.get("ticket"), peer):
            raise Refused(404, "unknown_ticket")
        self.held = None
        if data.get("accept") is not True:
            return {"ok": True}
        if held["until"] < now_ms():
            raise Refused(409, "gone")
        self.chat = {"id": held["ticket"], "peer": peer, "them": held["them"]}
        self.on_match({**(data.get("user") or {}), "server": peer})
        return {"ok": True, "user": self.user}

    def is_current(self, peer, data):
        return self.chat and self.chat["peer"] == peer and self.chat["them"] == data.get("from") and data.get("chat") == self.chat["id"]

    def message(self, peer, data):
        if not self.is_current(peer, data) or data.get("to") != self.user["id"]:
            raise Refused(409, "no_chat")
        if data.get("ref") and not self.once(f"msg:{peer}:{data['ref']}"):
            return {"ok": True}  # sent again because our answer got lost
        text = str(data.get("text") or f"a {(data.get('media') or {}).get('kind', 'message')}")
        threading.Thread(target=self.on_message, args=(text,), daemon=True).start()
        return {"ok": True}

    def end(self, peer, data):
        if self.is_current(peer, data):
            self.chat = None
            self.on_left()
        return {"ok": True}


def serve(tiny, port, host="127.0.0.1"):
    class Handler(BaseHTTPRequestHandler):
        timeout = 15

        def answer(self):
            try:
                length = int(self.headers.get("Content-Length") or 0)
                if not 0 <= length <= MAX_BODY:
                    raise Refused(413, "too_large")
                status, data = 200, tiny.handle(self.headers, self.command, self.path, self.rfile.read(length))
            except Refused as e:
                status, data = e.status, {"error": e.error}
            except (ValueError, KeyError, TypeError, AttributeError, OSError):
                status, data = 400, {"error": "bad_request"}
            body = json.dumps(data).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        do_GET = do_POST = answer

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer((host, port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit("usage: python tiny_server.py <our public url> <port> <server to join>")
    tiny = TinyServer(sys.argv[1].rstrip("/"))
    serve(tiny, int(sys.argv[2]))
    print("joined:", *tiny.join(sys.argv[3].rstrip("/")), flush=True)
    threading.Event().wait()
