---
"@ryzome-ai/discord-ryzome": minor
---

Add "sign in with Ryzome" to the Discord bot. With `RYZOME_OAUTH_CLIENT_ID` set, a member with Manage Server runs `/ryzome connect` and approves the bot in the browser, and the bot then acts through that sign-in instead of an API key. The refresh token is stored sealed, `/ryzome disconnect` and `/ryzome status` end and show the sign-in, and an hourly check ends it when the bot has been removed from its server. A copy that is missing a variable now starts in a setup mode that serves no commands.
