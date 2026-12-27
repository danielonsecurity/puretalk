"""Chat with people on the PureTalk network from a terminal.

    pipx run --spec "git+https://github.com/danielonsecurity/puretalk.git#subdirectory=examples/federation" puretalk-chat

or, in this folder:

    pip install cryptography websockets
    python chat.py            chat with people
    python chat.py --test     talk to the test partner, a program, to see that it works

It's a server with one user: you. It needs no account, domain or open port.
/next finds someone else, /quit leaves. See tiny_server.py for how it works.
"""

import sys
import threading
import time
from pathlib import Path

from tiny_server import TinyServer, load_key, options, start


class Terminal(TinyServer):
    def on_match(self, them):
        who = "a program" if them.get("bot") else them.get("age")
        print(f"* You're talking to {them.get('nickname')}, {who}, on {them['server']}", flush=True)

    def on_message(self, text):
        # Someone else wrote this: no control characters into the terminal.
        print("> " + "".join(c if c.isprintable() else " " for c in text), flush=True)

    def on_left(self):
        print("* They left. /next finds someone else.", flush=True)


def about_you(args):
    """The person who'll be chatting. The server itself has no age: you do."""
    if args.test:
        return {"nickname": "Tester", "bio": "", "bot": True}
    name = args.name or input("Your name in chats: ").strip() or "Anon"
    if not args.age:
        print("Your age: people under 18 are never matched with people who have 18+ content on.")
    age = str(args.age or input("Your age: ")).strip()
    if not age.isdigit() or not 18 <= int(age) <= 99:
        sys.exit("This small program is for adults: it has no rules for keeping minors apart from them.")
    return {"nickname": name, "bio": "", "age": age, "gender": args.gender, "bot": False}


def main():
    p = options("Chat with people on the PureTalk network from a terminal.")
    p.add_argument("--test", action="store_true", help="talk to the test partner, not to people")
    p.add_argument("--name", help="your name in chats")
    p.add_argument("--age", help="your age")
    p.add_argument("--gender", choices=list("mwda"), default="a", help="man, woman, diverse, or a: rather not say (default)")
    folder = Path.home() / ".config" / "puretalk"
    p.set_defaults(key=str(folder / "chat.key"))
    args = p.parse_args()
    if args.key == str(folder / "chat.key"):
        folder.mkdir(parents=True, exist_ok=True)

    you = about_you(args)
    me = Terminal(args.url and args.url.rstrip("/"), load_key(args.key), id="me", **you)
    start(me, args)

    def look():
        print("* Looking for the test partner..." if args.test else "* Looking for someone... (this can take a while)", flush=True)
        while not me.chat and not me.look_for_someone(test=args.test):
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


if __name__ == "__main__":
    main()
