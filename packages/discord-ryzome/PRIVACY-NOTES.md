# What the Discord bot reads, keeps, sends and logs

These are facts about the code in this package, written for whoever drafts the privacy policy and answers a newsroom's questions. They describe the bot only. What Discord, Ryzome and the hosting provider do with what they receive is described by their own terms and policies, and nothing here is a statement about them.

When the code changes what is read, kept, sent or logged, this file changes in the same pull request.

## What the bot can see

The bot holds no open connection to Discord. It does not read messages, channels, member lists, profiles or who is online. It sees only the commands people run on purpose: `/story new` and `/save`, `/ryzome` when the bot signs in to Ryzome, and `/ask` when that command is switched on.

`/ask` is off unless the bot is started with `DISCORD_ASK_ROLE_ID` set to the ID of the one role that may use it. What changes with it is said in each section below, under "With `/ask` on".

Discord sends each command as one signed request. From that request the bot reads:

- the command's own ID and its reply token
- the server ID and the ID of the post the command was used in
- the role IDs of the member who ran it, to check the editors role and, with `/ask` on, the role that may use `/ask`
- the member's permissions in that channel, used only by `/ryzome`, to check for Manage Server
- the Discord user ID of that member, to count their uses against the limits, for `/ryzome connect` to record who connected, and with `/ask` on to hold them to one question at a time
- what the member typed or attached: the slug and the section, or the link, or the file's name, size, type and Discord address, or the question

Everything else in the request is dropped when it is parsed and is never used: the member's user name, display name, avatar and language.

Once an hour the bot asks Discord which servers it is in and which application its token belongs to. From the answers it reads the server IDs and the application's ID, and nothing else.

With sign-in the bot also reads:

- one request from the browser of the person who signs in, to `/oauth/callback`. The bot reads the one-time code, the value that names the sign-in link, and whether the person declined. It sets and reads no cookie.
- Ryzome's answers when a sign-in is made or refreshed: the tokens, how long the access token works, and the permissions granted. Everything else in the answer is dropped.
- on a new sign-in for a server that already has stories: whether the account owns the newest story bundle. Ryzome's answer holds the bundle, and the bot uses that one field of it and keeps none of it.

The sign-in asks for three identity permissions, because Ryzome requires them of every API client. The bot does not use them. It never asks Ryzome who the account is, and it never reads or stores the account's name or email.

With `/ask` on the bot also reads Ryzome's answers to the calls a question makes:

- for the question it added: which documents Ryzome attached to it, to check that the story's bundle is among them
- for the run: its ID, whether it is still going, how it ended, and the ID of the message that holds the answer
- for the conversation: its messages. The bot uses the text of the AI's answer and drops everything else.

## What the bot keeps

**On disk,** in one SQLite file on the host:

- One row per story, holding the server ID, the forum post ID, the Ryzome bundle ID and the time the story was opened.
- With sign-in, one row for the server's sign-in: the server ID, Ryzome's refresh token, the permissions granted, the Discord user ID of the member who ran `/ryzome connect`, the times the sign-in was made and last refreshed, and whether it still works. The refresh token is sealed with AES-256-GCM under a key from the bot's environment before it is written. A sealed token opens only under that key and only for the server it was sealed for.
- After the bot is found to be gone from its server: the server ID and the time it was first found gone. The row goes when the server is seen again or its rows are deleted.

Nothing else is written to disk. A saved file is never written to disk, and neither is an access token, a sign-in link, a question or an answer.

**In memory only,** gone on every restart:

| What | Why | How long |
| --- | --- | --- |
| The IDs of commands received | To refuse the same signed request a second time | 10 minutes from when each arrived |
| The times of a member's recent uses, kept under their Discord user ID | The per-member limits | Until an hour after the member's last counted `/story new`, and 10 minutes after their last counted `/save` or `/ask` |
| The times of the server's recent uses | The per-server limits | Until 24 hours after the server's last counted use of the command |
| A file on its way to Ryzome | To upload it | Until the upload ends |
| The reply token of a command under way | To replace the "working" reply with the result | Until the command ends |
| With sign-in: Ryzome's access token | To call Ryzome | Until a newer one replaces it or the sign-in ends. Ryzome sets how long it works. |
| With sign-in: an open sign-in link, as its two one-time values and the Discord user ID of the member who asked for it | To finish the sign-in and record who connected | The link works once, for 10 minutes. Its entry goes when the sign-in finishes, or at the server's next `/ryzome connect` or `/ryzome disconnect`. |
| With sign-in: the times of the server's recent `/ryzome connect` uses | The limit on sign-in links | Dropped at the server's next `/ryzome connect` once they are an hour old |
| With `/ask` on: a question, and then its answer | To put the question to Ryzome and post the answer | Until the reply is posted. The bot waits at most 10 minutes for an answer. |
| With `/ask` on: the Discord user ID of each member with a question under way | One question at a time per member, three per server | Until that question ends |

A timer ends each of the first three, so they end on time even when no further command arrives. The three sign-in rows have no timer. The two `/ask` rows end with the question they belong to.

The bot keeps no names, no slugs, no links, no file names, no message text and no record of who saved or asked what. With sign-in it keeps one Discord user ID on disk: that of the member who connected Ryzome.

## What the bot sends, and where

**To Ryzome,** through the API, as the one Ryzome account whose key the bot was given or, with sign-in, the account that approved the sign-in:

- `/story new`: the slug as the new bundle's title, and the section as its description.
- `/save` with a link: the link, and a title made from the link's own site and path. For a YouTube link, the video's ID, and a title made of the words "YouTube video" and that ID.
- `/save` with a file: the file's contents, its name as the title, and its type. The file is uploaded to the storage address that Ryzome's API returns, under the SHA-256 hash of its contents.

With `/ask` on, each question sends Ryzome:

- a new conversation, titled "Asked from Discord", under an ID the bot makes up at random
- the question as that conversation's one message, with the ID of the story's bundle attached
- a request to start one run of Ryzome's AI on that message, in Chat mode
- a request every 2 seconds for the state of that run, for up to 10 minutes
- a request for the conversation's messages, to read the answer
- a request to delete the conversation, once no run can be going in it: the bot saw the run end, or it started none. Ryzome's answer to it is all the bot knows about the delete. When a run may still be going, the bot sends no delete.

**What a run does is not the bot's to decide.** The bot attaches one bundle to the question. The run itself acts with every permission of the sign-in: it can read and edit everything in the connected Ryzome account, and it can use the web. The bot cannot narrow a run to one story, and it cannot cancel one. A run the bot has stopped waiting for can go on in Ryzome. The bot then leaves the conversation in the account, so that the run is not hidden from whoever holds the account.

Text inside a saved file or link can steer the AI. A run that reads such text may follow it, and neither the bot nor the role limit prevents that, because it comes from the saved material and not from the person who asks. So the account behind a server with `/ask` on should hold nothing a run must not reach: no confidential sources, no interview notes, nothing private.

With sign-in the bot also sends Ryzome's sign-in service:

- in the sign-in link, which the member's browser opens: the bot's client ID, its callback address, the permissions it asks for and two one-time values. With `/ask` on the permissions also cover reading conversations, writing conversations and running Ryzome's AI.
- when a sign-in finishes: the one-time code from the callback and the value that proves the link came from this bot.
- at each refresh: the refresh token.
- when a sign-in ends or is refused: the token to cancel. That is at `/ryzome disconnect`, when the bot is found to be gone from its server, when a new sign-in replaces an earlier one, when a sign-in is refused after Ryzome has issued its tokens, and when `/ask` was switched on or off since the sign-in was approved.
- on a new sign-in for a server that already has stories: one request for the newest story bundle.

The bot does not send Ryzome any Discord ID, and nothing that says which member ran a command. A question is sent as the member typed it, so whatever they put in it reaches Ryzome.

**To Discord:**

- The forum post for a new story: the slug as its name, a link to the bundle, and the "Pitched" tag when the forum has one. Everyone who can see the forum sees the post.
- Private replies. Only the member who ran the command sees them. They can hold the bundle's link and, for `/ryzome connect`, the sign-in link.
- With `/ask` on: the answer, as private replies to the member who asked, over up to four messages with link previews off.
- The command definitions, at every start: two, three with sign-in, or four with sign-in and `/ask` on.
- At every start and once an hour, a request for the application the bot's token belongs to. Once an hour, a request for the list of servers the bot is in.
- A request to Discord's file hosts for the file a member attached. The bot fetches files from those hosts only, and it never opens a saved link.

**To the browser that finishes a sign-in:** one of a few fixed pages that say whether the sign-in worked. A page holds no detail of the account or the server and loads nothing from anywhere.

**To nobody else.** The bot calls no analytics service, and it sends no email or direct message. It calls no AI model itself. With `/ask` on it asks Ryzome to run Ryzome's AI, once for each question, as described above. What a run sends on while it works, and to whom, is outside the bot: the bot neither sees it nor limits it. With `/ask` off it starts no AI run.

## What the bot logs

One JSON line per event, written to standard output, where the host collects it. A line can hold only these fields: the time, the event's name, the command's name, the outcome, the failing step, an HTTP status, Discord's own error code, the name of an error's type, a duration, a byte count, the number of a retried attempt, the server ID, the post ID, the command's ID, Ryzome's ID for a run of its AI, at startup the port and the operating-system user ID the bot runs as, and, while the bot waits to be set up, the names of the variables that are not set.

The lines also record the outcome of each hourly check and, with sign-in, of each sign-in, refresh and disconnect, with the server ID. With `/ask` on they record the outcome of each question: answered or not, Ryzome's ID for the run, the failing step, an HTTP status, the duration, the server and post IDs, and whether its conversation was left in the account. A request to the callback address that names no sign-in link the bot knows is not logged at all.

The list is closed in the code (`src/log.ts`). There is no field for a slug, a link, a title, a file name, a question, an answer, a Discord user ID, a token, a key or an error message.

How long log lines are kept is the host's setting.

## Secrets

The bot reads the Discord bot token from its environment, and either the Ryzome key or, with sign-in, the key that seals the refresh token. The bot token and the Ryzome key are sent only to the service each belongs to. The sealing key is sent nowhere. None of the three is stored or logged.

With sign-in, Ryzome's refresh token is stored only sealed, and its access token is kept in memory only. Each is sent only to Ryzome, and neither is logged.

## Removing things

- The bot has no command that deletes a story, a link or a file, and it never deletes anything in Discord. In Ryzome it asks for one kind of delete only, and only with `/ask` on: the conversation a question made, once no run can be going in it.
- With `/ask` on, a run of Ryzome's AI can itself edit what is in the connected account. The bot does not limit that. See "What a run does is not the bot's to decide" above.
- The conversation of a question stays in the account in two cases, and the reply says so in both. One is a run that may still be going: the bot stopped waiting after 10 minutes or at a restart, Ryzome refused a look at the run, or the bot cannot tell whether the run was started. The other is a delete that failed. The conversation, titled "Asked from Discord", then holds the question and whatever the run writes, until whoever holds the account removes it there.
- With sign-in, `/ryzome disconnect` ends the sign-in: the bot asks Ryzome to cancel it, and deletes its own rows for the server, which are the sign-in and the story rows. The forum posts and the bundles stay, and `/save` no longer works in the older posts. To end a sign-in, run `/ryzome disconnect`.
- A link or file saved to a bundle is removed in Ryzome, by whoever holds the Ryzome account.
- After a file is saved there are two copies, one in Discord and one in Ryzome. Deleting one does not delete the other.
- Deleting a story's forum post does not change its bundle, and deleting a bundle does not change the post.
- The bot's own rows can also be removed by deleting them, or the SQLite file, on the host. Only whoever runs the host can do that.
- Discord does not tell this kind of bot when it is removed from a server, so the bot asks once an hour. After two answers in a row that do not list its server, it asks Ryzome to cancel the sign-in. Once the server has been missing for 24 hours, it deletes that server's rows. An error or a missing answer counts as no answer. The bot never leaves a server by itself.

## Limits that bound all of the above

- One running copy serves one Discord server. Commands from any other server are refused.
- Only members with the configured editors role can use `/story new` and `/save`. Only members with the one role configured for it can use `/ask`, and the editors role is not enough.
- With sign-in, only members with the Manage Server or Administrator permission can use `/ryzome connect` and `/ryzome disconnect`. They and the editors can use `/ryzome status`.
- Sign-in links: 5 per server in an hour. Each works once, for 10 minutes, and a new one ends the one before it.
- `/story new`: 5 per member in an hour, 30 per server in 24 hours. `/save`: 20 per member in 10 minutes, 200 per server in 24 hours.
- `/ask`, when it is on: 5 per member in 10 minutes, 60 per server in 24 hours, a question of at most 1,000 characters, one question under way per member and three per server. It needs the sign-in and is not registered with an API key.
- Files: PDF, Word, Excel, PowerPoint and four image types, up to 20 MB. Audio and video are refused.
