# Your Telegram group, with a server of its own

You run a Telegram group and want games, bots and anonymous chats for its members,
under your own name. There are two ways, and you can start with the first.

## In five minutes: use puretalk.chat's bot

1. Add [@PureTalkChatBot](https://t.me/PureTalkChatBot) to your group and make it an
   admin, so it can see messages.
2. In the group, send `/puretalk` and press *Connect*.
3. `/puretalk` → *This group's bots*: switch on the games you want.

The group's room is private at first: only the group and its bots. `/meet` finds a
member someone for a 1-on-1.

## Under your own name: your own server

What you get on top: your bot's name and picture, your logo and colours, your rules
about 18+ content and who your members are matched with. Members can still meet people
from the whole network, so it isn't empty on the first day.

1. Put a server up: [INSTALL.md](INSTALL.md) (any small Linux server, about half an
   hour) or [DEPLOY.md](DEPLOY.md) (Cloudflare). Both need a domain.
2. In the setup wizard, choose your brand, keep *Join the network* on, and press
   **Check connection**: it runs a whole test chat with another server.
3. Make a bot with [@BotFather](https://t.me/BotFather) (`/newbot`), paste its token in
   the wizard's *Telegram* step, and press **Use @yourbot as me**.
4. Add your bot to the group as an admin, send `/puretalk` there and press *Connect*.
   If puretalk.chat's bot was in the group, remove it first, or both answer.
5. As the server's admin, send your bot `/botgroups` to choose which bots groups can use.
   `/newbot` makes one of your own ([BOTS.md](BOTS.md)).

Accounts, coins and friends made on puretalk.chat stay there; on your server people
start fresh.
