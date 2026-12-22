# @ryzome-ai/discord-ryzome

A small Discord bot that files a newsroom's story material into Ryzome bundles. It adds two slash commands to one Discord server:

- `/story new slug [section]` opens a post in the server's story forum and creates a Ryzome bundle for that story.
- `/save link` or `/save file`, used inside a story post, adds one web link or one uploaded file to that story's bundle.

The bot reaches Ryzome in one of two ways. With an API key it acts as the key's account. With "sign in with Ryzome" it holds no key: someone who may manage the server runs `/ryzome connect`, approves the bot in the browser, and the bot acts through that approval until it is ended. The second way adds a third command, `/ryzome`, and is the one meant for a newsroom's own server.

This is a demo. The package is private and is not published to npm. One running copy serves one Discord server.

## How it works

Discord sends each command to the bot as a signed HTTPS request (`POST /interactions`). The bot holds no open connection to Discord and reads no messages.

1. A request body over 64 KiB is refused with a 413 before anything else is looked at. Discord's requests are a few kilobytes. A request that does not finish is closed: after about 6 seconds when its headers are incomplete, and after about 11 seconds when its body is.
2. The bot checks Discord's Ed25519 signature over the timestamp and the raw request body, using the application's public key. A request that fails the check, or whose timestamp is more than five minutes from the bot's clock, gets a 401 and goes no further.
3. A command the bot has already received is refused with a 409. The bot remembers each command's ID for ten minutes, which is as long as its signature could still pass the check.
4. A command from any server other than the configured one is refused.
5. A command from a member without the configured editors role is refused.
6. A command that passes its own checks is counted against the limits below. At a limit it is refused with a private message that says when to try again.
7. The bot answers within Discord's three-second limit with a private "working" reply, does the work, and then edits that reply with the result.

Every reply from the bot is visible only to the person who ran the command. The forum post that `/story new` opens is visible to everyone who can see the forum.

With sign-in there is one more address, `GET /oauth/callback`. Ryzome sends the browser there after someone approves the bot. It answers with one of a few fixed pages, sets no cookie, and never repeats anything from the request.

## Commands

### `/story new`

| Option | Required | Limit |
| --- | --- | --- |
| `slug` | Yes | 80 characters |
| `section` | No | 40 characters |

The bot creates a Ryzome bundle titled with the slug, opens a forum post with the same name that links to the bundle, and records which post belongs to which bundle. If the forum has a tag named "Pitched" that anyone may apply, the post gets it. The bundle is created before the post, so a failure can leave an empty bundle but never a post without a bundle.

### `/save`

Give exactly one of `link` or `file`. The command works only inside a post that `/story new` opened. The bundle is found from the server and the post named in Discord's signed request, so nothing a person types can point the save at another bundle.

| Kind | Accepted | Refused |
| --- | --- | --- |
| Link | `http` and `https` addresses up to 2,000 characters. YouTube links are saved as videos, everything else as a website. The bot never opens a link, so a saved website is titled with its site and path, and a YouTube video with "YouTube video" and its ID. | Other schemes, addresses that carry a user name or password, and addresses whose host is an IP address or a single name without a dot, such as `localhost`. |
| File | PDF, Word (`.docx`), Excel (`.xlsx`), PowerPoint (`.pptx`), PNG, JPEG, GIF and WebP, up to 20 MB. | Audio and video, text, Markdown and CSV files, every other type, files over 20 MB, and files whose first bytes don't match their type. |

A file is downloaded only from Discord's own file hosts, held in memory, uploaded to Ryzome, and not written to disk. Three file saves run at a time. A fourth is told to try again in a minute.

After a file is saved there are two copies, one in Discord and one in Ryzome. Deleting one does not delete the other. The bot has no delete command: the copy in Ryzome is removed in Ryzome by whoever holds the Ryzome account.

A saved website is titled with its site and path, and the bundle stores the whole link. So don't save a link that carries a password or an access token, such as a password-reset link or a private share link. It would show in the bundle to everyone who can open it.

### Limits

Every use spends the document and storage allowance of the one Ryzome account behind the server, so each command has a limit per member and a limit for the whole server.

| Command | Per member | Per server |
| --- | --- | --- |
| `/story new` | 5 in an hour | 30 in 24 hours |
| `/save` | 20 in 10 minutes | 200 in 24 hours |

- A use is counted when a command passes its checks and starts work. A refused link, a refused file or a `/save` outside a story post is not counted. A file save that is told to try again is counted.
- The windows are rolling: "24 hours" is the last 24 hours, not a calendar day.
- The counts are kept in memory. A restart clears them.

### `/ryzome connect`, `disconnect` and `status`

These exist only when the bot signs in to Ryzome. `connect` and `disconnect` need the Manage Server permission (or Administrator), which the bot reads from Discord's signed request. The editors role is not enough, and is not needed. `status` is open to editors as well.

- **`connect`** answers privately with a sign-in link. The link works once, for 10 minutes, and a newer link cancels an older one. A server gets at most five links an hour. Whoever opens the link decides which Ryzome account is connected, so the person who ran the command should use it themselves. The bot asks for access to documents and files and for nothing else Ryzome offers. It keeps a sign-in only with exactly the permissions it asked for: if any is switched off on the approval page, or Ryzome grants more, nothing is connected and what was granted is cancelled.
- **`disconnect`** cancels the sign-in at Ryzome, then deletes the sign-in and this server's story records from the bot. The records go even when Ryzome cannot be reached, and the reply says when Ryzome did not confirm. A sign-in link that is still open stops working. A sign-in that is already being finished in the browser is finished first and then disconnected, so the reply always matches what the bot holds. Bundles already in Ryzome are not touched.
- **`status`** shows whether Ryzome is connected, since when, and with which permissions. It never shows an account name. The bot does not read one.

While the server has no working sign-in, `/story new` and `/save` answer "Ryzome is disconnected. Someone with Manage Server needs to run /ryzome connect."

A story that `/story new` is still opening when Ryzome is disconnected or connected again is not recorded, so no story stays on record for a sign-in that is gone. The reply says so, and the member runs `/story new` again.

Signing in again with the same Ryzome account keeps every story post working. A sign-in by an account that does not own the server's newest story bundle is refused, because every older post would stop working. Being able to read the bundle is not enough: an account it is only shared with is refused too. The working sign-in is left alone until the new one has passed this check. To move to another account, run `/ryzome disconnect` first.

## Configuration

All settings come from environment variables. `.env.example` lists the names. The bot does not read a `.env` file by itself.

| Variable | Required | What it is |
| --- | --- | --- |
| `DISCORD_APPLICATION_ID` | Yes | The Discord application's ID. |
| `DISCORD_PUBLIC_KEY` | Yes | The application's public key, used to check request signatures. |
| `DISCORD_BOT_TOKEN` | Yes | The bot's token. A secret. |
| `DISCORD_GUILD_ID` | Yes | The one server this copy serves. |
| `DISCORD_STORY_FORUM_CHANNEL_ID` | Yes | The forum channel where story posts are opened. |
| `DISCORD_EDITORS_ROLE_ID` | Yes | The role a member needs to use the commands. |
| `DISCORD_RYZOME_DB_PATH` | Yes | The path of the SQLite file that holds the bot's records. |
| `RYZOME_API_KEY` | One way | The API key of the Ryzome account that owns the story bundles. A secret. |
| `RYZOME_OAUTH_CLIENT_ID` | The other way | The client ID of the sign-in app registered in Ryzome for this bot. Not a secret. Setting it switches the bot to sign-in. |
| `DISCORD_RYZOME_PUBLIC_URL` | With sign-in | The bot's own public `https` address, with nothing after the host. The sign-in app's redirect address must be this address followed by `/oauth/callback`, character for character. |
| `DISCORD_RYZOME_TOKEN_KEY` | With sign-in | The key that seals the stored sign-in: 32 random bytes in base64, as `openssl rand -base64 32` prints them. A secret. |
| `PORT` | No | The port to listen on. Defaults to 3000. |
| `RYZOME_API_URL` | No | Ryzome's API address, when it isn't the default. Must be `https`. |
| `RYZOME_APP_URL` | No | Ryzome's app address, used in bundle links. Must be `https`. |
| `RYZOME_OAUTH_ISSUER` | No | The address of Ryzome's sign-in service, when it isn't the default. Must be `https`, and must belong to the same Ryzome environment as the two addresses above. |

Set `RYZOME_API_KEY` or `RYZOME_OAUTH_CLIENT_ID`, never both. With both set the bot refuses to start, so a leftover key cannot quietly stay in use.

**A malformed value stops the start.** The message names the variable and never includes a value.

**A missing value does not stop the start.** While any variable without a default is unset, the bot runs in setup mode, so it can be deployed before every ID and the sign-in app exist:

- `GET /healthz` answers 200, and the log names the variables that are missing.
- Discord's PING is answered once `DISCORD_PUBLIC_KEY` is set, so the interactions address can be saved in the Developer Portal. Without the public key every interaction gets a 401.
- No command is registered, every command is answered "This bot isn't set up yet", the callback address does not exist, the SQLite file is not opened, and the bot calls neither Discord nor Ryzome.

With an API key the bot acts as the Ryzome account that owns the key, and every story bundle belongs to that account. With sign-in it acts as the account that approved it. Either way, use an account that holds only this server's story bundles.

The secrets are typed into the host by the account owner. Keep them, and all server, channel and role IDs, out of this repository, its issues and its pull requests.

`DISCORD_RYZOME_TOKEN_KEY` cannot be changed while a server is connected: a sign-in sealed under the old key no longer opens, and the server has to run `/ryzome connect` again. If the key is lost or may have leaked, run `/ryzome disconnect`, set a new key, and connect again.

## What the bot stores and logs

- **Stored:** one row per story in the SQLite file, holding the server ID, the forum post ID, the bundle ID and the time. No names, slugs, links or files are stored by the bot.
- **Stored with sign-in:** one row for the server's sign-in, holding the server ID, Ryzome's refresh token sealed with AES-256-GCM under `DISCORD_RYZOME_TOKEN_KEY`, the permissions granted, the Discord ID of the member who ran `/ryzome connect`, and the times it was made and last refreshed. A sealed token opens only under that key and only for the server it was sealed for. Access tokens, sign-in links and their one-time values are kept in memory only. The bot never reads or stores the Ryzome account's name or email.
- **Stored after a removal:** the server ID and the time the bot was first found to be gone from the server, until the server is seen again or its records are deleted.
- **Kept in memory only:** the IDs of the commands received in the last ten minutes, and the times of recent uses per member and per server for the limits. A member's count is kept under that member's Discord user ID. A timer drops it an hour after the member's last counted `/story new` and 10 minutes after their last counted `/save`, whether or not another command arrives. Nothing in memory is written to the SQLite file or to the logs.
- **Logged:** one JSON line per event with the command name, the outcome, the failing step, an HTTP status, Discord's own error code, the name of an error's type, a duration, a byte count, the number of a retried attempt, the server, post and interaction IDs, and at startup the port and the operating-system user ID the bot runs as. Slugs, links, file names, Discord user IDs, tokens and error messages are not logged.
- **Logged with sign-in:** the outcome of each sign-in, refresh, disconnect and removal check, with the server ID. Tokens, one-time codes, sign-in links and the member's ID are not logged. A request to the callback address that names no sign-in link the bot knows is not logged at all.
- **If the SQLite file is lost:** the forum posts and the bundles remain, but `/save` no longer works in the older posts, and with sign-in the server has to run `/ryzome connect` again. Open a new post with `/story new`.

### How a sign-in is kept alive, and how it ends

Ryzome's access tokens last minutes, so the bot trades its refresh token for new tokens as it goes, about four times an hour while the commands are in use and once a week when they are not. Ryzome replaces the refresh token on every trade, and a used one that is sent a second time ends the whole sign-in. So the bot runs one trade at a time, marks the sign-in in the file before the token leaves, stores the new token before it uses anything, and never sends a token twice. If the answer to a trade is lost, the sign-in is treated as ended and someone runs `/ryzome connect` again. The one exception is a request that provably never left the bot, because the host's name did not resolve or the connection was refused. That one is simply tried again at the next command. A sign-in found mid-trade when the bot starts is treated as ended too. So is one whose trade comes back with other permissions than the bot asked for, and the tokens from that trade are cancelled.

A sign-in also ends when someone runs `/ryzome disconnect`, when Ryzome cancels it on its side, and when the bot is removed from the server. To end a sign-in, run `/ryzome disconnect`.

### When the bot is removed from its server

Discord does not tell this kind of bot that it was removed, so once an hour the bot asks Discord which servers it is in. It acts only on a clear answer. An error, a rate limit or a timeout counts as no answer. So does an answer to a bot token that Discord says belongs to another application, because that answer lists the other application's servers. With such a token the bot does not start at all.

- After two answers in a row that do not list the server, the bot cancels the sign-in at Ryzome.
- Once the server has been missing for 24 hours, the bot deletes that server's records. With an API key there is no sign-in to cancel, and only this step applies.
- If the server is listed again before then, nothing more happens. A cancelled sign-in stays cancelled, and someone runs `/ryzome connect`.

A restart does not skip this. Once the bot is out of its server, Discord refuses the command registration, and normally that stops the start. While the bot still holds that server's sign-in, its story records or the note of when the server went missing, it starts anyway: it answers every command "This bot isn't set up yet", logs why, and lets the hourly check run. The refused registration is not counted as one of the two answers. When Discord lists the server again, the bot registers its commands and serves them. A refused bot token still stops the start, and so does a refused registration when nothing of the server's is stored.

The bot never leaves a server by itself.

## Discord setup the bot expects

- The application is installed in the server with the `bot` and `applications.commands` scopes.
- In the story forum the bot can view the channel and send messages. That is all it needs to open a post.
- The Interactions Endpoint URL in the Discord Developer Portal is the bot's public HTTPS address followed by `/interactions`.

The commands are registered for the configured server each time the bot starts: `/story` and `/save`, and `/ryzome` when the bot signs in to Ryzome. If Discord rejects the registration, the bot exits instead of starting, with the one exception described under "When the bot is removed from its server". In setup mode nothing is registered.

With sign-in, the bot's app is also registered once in Ryzome, by a Ryzome admin, as a public client with the redirect address described under Configuration. That registration, like every secret, is made by the account owner and not by this code.

## Running it

The bot needs Node 24 or later, for the built-in `node:sqlite` module.

From the repository root:

```sh
pnpm install
pnpm --filter "@ryzome-ai/discord-ryzome..." build
pnpm --filter @ryzome-ai/discord-ryzome start
```

`GET /healthz` answers 200 without calling Discord or Ryzome. On SIGTERM the bot stops taking requests, waits up to 25 seconds for saves that are under way, and exits.

The bot refuses to start as the root user, before it reads any setting. Inside a container or a cloud workspace that runs as root, start it as another user. The image in this package does that by itself, see [DEPLOY.md](./DEPLOY.md).

Run one copy only. The records are in a SQLite file, which cannot be shared between copies. With sign-in a second copy would also spend the first one's refresh token and end the sign-in.

See [DEPLOY.md](./DEPLOY.md) for the container image and the hosting settings, and [PRIVACY-NOTES.md](./PRIVACY-NOTES.md) for a full list of what the bot reads, keeps, sends and logs.

## Development

```sh
pnpm --filter @ryzome-ai/discord-ryzome test
pnpm --filter @ryzome-ai/discord-ryzome typecheck
pnpm --filter @ryzome-ai/discord-ryzome lint:check
```

The tests use made-up IDs and stand-ins for Discord and Ryzome. They make no network calls.

## Not built yet

- `/ask`
- Saving audio, video and text files from Discord
- Right-click "save this message"
- Moving a story's forum tag as the story progresses
