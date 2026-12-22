---
"@ryzome-ai/discord-ryzome": minor
---

Add `/ask` to the Discord bot, off by default behind `DISCORD_ASK_ROLE_ID`. With the setting naming a role and the bot signed in to Ryzome, a member with that role can put a question to Ryzome's AI from a story post, with that story's bundle attached, and gets the answer privately. With the setting unset the command is not registered and the bot behaves as before. A run that `/ask` starts is not held to the story's bundle, and the README says what it can reach.
