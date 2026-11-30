# Contributing

Thanks for helping! PureTalk is a small project, so:

1. **Open an issue first** for anything bigger than a fix, so we can agree on
   the approach.
2. **Run the tests**: `npm ci && npm test` (Node 22.12+). Add a test for what
   you change; `test/harness.js` gives you Telegram users, web users and bots.
3. **Both platforms**: the same code runs on Cloudflare and on Node; don't use
   APIs only one of them has outside `src/platform/node` and `src/objects`.
4. **Telegram and the web** should both get a feature where it makes sense.
5. **Keep commits focused**, with a message that says why.

By contributing you agree that your contribution is licensed under the
AGPL-3.0-or-later, like the rest of the project.

Writing bots? They live in their own repository:
[puretalk-bots](https://github.com/danielonsecurity/puretalk-bots).
