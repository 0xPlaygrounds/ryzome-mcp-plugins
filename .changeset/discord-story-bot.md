---
"@ryzome-ai/discord-ryzome": minor
---

Add the Discord bot as a private package: an interactions service for one Discord server, where `/story new` opens a forum post with a Ryzome bundle for a story and `/save` adds a link or a file to it. It reaches Ryzome with an API key or through "sign in with Ryzome" (`/ryzome connect`), which stores the refresh token sealed and ends the sign-in when the bot is removed from its server. It is deployed as a service and never published to npm.
