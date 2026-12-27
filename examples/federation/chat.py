"""Chat with people on the PureTalk network from a terminal.

    pip install cryptography
    python chat.py https://my.example.com 8080 https://puretalk.chat Ada 30 w
                   (our public address)   (port) (a server to join) (name, age, gender: m w d a)

/next finds someone else, /quit leaves. See tiny_server.py for how it works.
"""

import sys
import time
import threading

from tiny_server import TinyServer, serve


class Terminal(TinyServer):
    def on_match(self, them):
        print(f"* You're talking to {them.get('nickname')}, {them.get('age')}, on {them['server']}", flush=True)

    def on_message(self, text):
        print(f"> {text}", flush=True)

    def on_left(self):
        print("* They left. /next finds someone else.", flush=True)


url, port, join, name, age, gender = sys.argv[1:]
me = Terminal(url.rstrip("/"), id="me", nickname=name, age=age, gender=gender, bio="")
serve(me, int(port))
status, answer = me.join(join.rstrip("/"))
if status != 200:
    sys.exit(f"{join} said {status}. Does {url} reach this program from outside?")


def look():
    print("* Looking for someone...", flush=True)
    while not me.chat and not me.look_for_someone():
        time.sleep(20)


threading.Thread(target=look, daemon=True).start()
for line in sys.stdin:
    line = line.strip()
    if line == "/quit":
        break
    if line == "/next":
        me.leave()
        threading.Thread(target=look, daemon=True).start()
    elif line and not me.say(line):
        print("* Not sent: you're not talking to anyone.", flush=True)
me.leave()
