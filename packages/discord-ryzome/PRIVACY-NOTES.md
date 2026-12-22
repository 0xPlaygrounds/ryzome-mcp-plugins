# What the Discord bot reads, keeps, sends and logs

These are facts about the code in this package, written for whoever drafts the privacy policy and answers a newsroom's questions. They describe the bot only. What Discord, Ryzome and the hosting provider do with what they receive is described by their own terms and policies, and nothing here is a statement about them.

When the code changes what is read, kept, sent or logged, this file changes in the same pull request.

## What the bot can see

The bot holds no open connection to Discord. It does not read messages, channels, member lists, profiles or who is online. It sees only the commands people run on purpose: `/story new` and `/save`.

Discord sends each command as one signed request. From that request the bot reads:

- the command's own ID and its reply token
- the server ID and the ID of the post the command was used in
- the role IDs of the member who ran it, to check the editors role
- the Discord user ID of that member, to count their uses against the limits
- what the member typed or attached: the slug and the section, or the link, or the file's name, size, type and Discord address

Everything else in the request is dropped when it is parsed and is never used: the member's user name, display name, avatar, language and permissions.

## What the bot keeps

**On disk,** in one SQLite file on the host: one row per story, holding the server ID, the forum post ID, the Ryzome bundle ID and the time the story was opened. Nothing else is written to disk. A saved file is never written to disk.

**In memory only,** gone on every restart:

| What | Why | How long |
| --- | --- | --- |
| The IDs of commands received | To refuse the same signed request a second time | 10 minutes from when each arrived |
| The times of a member's recent uses, kept under their Discord user ID | The per-member limits | Until an hour after the member's last counted `/story new`, and 10 minutes after their last counted `/save` |
| The times of the server's recent uses | The per-server limits | Until 24 hours after the server's last counted use of the command |
| A file on its way to Ryzome | To upload it | Until the upload ends |
| The reply token of a command under way | To replace the "working" reply with the result | Until the command ends |

A timer ends each of the first three, so they end on time even when no further command arrives.

The bot keeps no names, no slugs, no links, no file names, no message text and no record of who saved what.

## What the bot sends, and where

**To Ryzome,** through the API, as the one Ryzome account whose key the bot was given:

- `/story new`: the slug as the new bundle's title, and the section as its description.
- `/save` with a link: the link, and a title made from the link's own site and path. For a YouTube link, the video's ID, and a title made of the words "YouTube video" and that ID.
- `/save` with a file: the file's contents, its name as the title, and its type. The file is uploaded to the storage address that Ryzome's API returns, under the SHA-256 hash of its contents.

The bot does not send Ryzome any Discord ID, and nothing that says which member ran a command.

**To Discord:**

- The forum post for a new story: the slug as its name, a link to the bundle, and the "Pitched" tag when the forum has one. Everyone who can see the forum sees the post.
- Private replies. Only the member who ran the command sees them. They can hold the bundle's link.
- The two command definitions, at every start.
- A request to Discord's file hosts for the file a member attached. The bot fetches files from those hosts only, and it never opens a saved link.

**To nobody else.** The bot calls no analytics service and no AI model, and it sends no email or direct message.

## What the bot logs

One JSON line per event, written to standard output, where the host collects it. A line can hold only these fields: the time, the event's name, the command's name, the outcome, the failing step, an HTTP status, Discord's own error code, the name of an error's type, a duration, a byte count, the number of a retried attempt, the server ID, the post ID, the command's ID, and at startup the port and the operating-system user ID the bot runs as.

The list is closed in the code (`src/log.ts`). There is no field for a slug, a link, a title, a file name, a Discord user ID, a token, a key or an error message.

How long log lines are kept is the host's setting.

## Secrets

The bot reads the Discord bot token and the Ryzome key from its environment. It sends each only to the service it belongs to. Neither is stored or logged.

## Removing things

- The bot has no delete command and never deletes anything in Discord or in Ryzome.
- A link or file saved to a bundle is removed in Ryzome, by whoever holds the Ryzome account.
- After a file is saved there are two copies, one in Discord and one in Ryzome. Deleting one does not delete the other.
- Deleting a story's forum post does not change its bundle, and deleting a bundle does not change the post.
- The bot's own rows are removed by deleting them, or the SQLite file, on the host. Only whoever runs the host can do that.
- Discord does not tell this kind of bot when it is removed from a server. Until someone removes them on the host, that server's rows stay in the SQLite file.

## Limits that bound all of the above

- One running copy serves one Discord server. Commands from any other server are refused.
- Only members with the configured editors role can use the commands.
- `/story new`: 5 per member in an hour, 30 per server in 24 hours. `/save`: 20 per member in 10 minutes, 200 per server in 24 hours.
- Files: PDF, Word, Excel, PowerPoint and four image types, up to 20 MB. Audio and video are refused.
