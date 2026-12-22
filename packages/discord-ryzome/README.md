# @ryzome-ai/discord-ryzome

A small Discord bot that files a newsroom's story material into Ryzome bundles. It adds two slash commands to one Discord server:

- `/story new slug [section]` opens a post in the server's story forum and creates a Ryzome bundle for that story.
- `/save link` or `/save file`, used inside a story post, adds one web link or one uploaded file to that story's bundle.

The bot reaches Ryzome in one of two ways. With an API key it acts as the key's account. With "sign in with Ryzome" it holds no key: someone who may manage the server runs `/ryzome connect`, approves the bot in the browser, and the bot acts through that approval until it is ended. The second way adds a third command, `/ryzome`, and is the one meant for a newsroom's own server.

A fourth command, `/ask question`, puts a question to Ryzome's AI with a story's bundle attached. It is off unless `DISCORD_ASK_ROLE_ID` names the one role that may use it. A run it starts can read and edit everything in the connected Ryzome account and can use the web, and the bot cannot narrow that. Read the `/ask` section below before switching it on.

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

### `/ask`

**Off by default, and for one role only.** The command exists only while `DISCORD_ASK_ROLE_ID` is set and the bot signs in to Ryzome. The setting holds the ID of the one role that may use `/ask`, such as a chief editor's. On every use the bot reads the member's roles from Discord's signed request, and it answers anyone without that role "Only the chief editor can use /ask." before anything goes to Ryzome. The Editors role is neither needed for `/ask` nor enough for it, and the bot does not start when the setting names the Editors role. Discord still shows the command to every member, and whoever can hand out roles in the server can give that role to themselves. Read "What a run can reach" below before switching it on.

| Option | Required | Limit |
| --- | --- | --- |
| `question` | Yes | 1,000 characters |

The command works only inside a post that `/story new` opened. As with `/save`, the bundle is found from the server and the post named in Discord's signed request, so nothing a person types can name another bundle.

For each question the bot:

1. Creates a conversation titled "Asked from Discord" in the connected Ryzome account.
2. Adds the question to it with the story's bundle attached, and checks in Ryzome's answer that the bundle is attached. If it is not, the bot starts no run and says so.
3. Starts one run of Ryzome's AI on the question, in Chat mode.
4. Looks every 2 seconds whether the run has ended, for up to 10 minutes.
5. Posts the answer as a private reply. Discord takes 2,000 characters in one message, so a long answer is split over up to four messages, and a longer one is cut and says so. Link previews are off, and a link the AI wrote as `[text](address)` is shown with its address.
6. Asks Ryzome to delete the conversation, once no run can be going in it: the bot saw the run end, or it started none. If the delete fails, the reply says so and names the conversation's title.

The answer is the AI's text as Ryzome returns it. The bot does not check it, so treat it as a draft to check. The bot keeps neither the question nor the answer.

**What a run can reach.** The bot decides two things: who may ask, and which bundle is attached to the question. It does not decide what the run may do. A run acts with every permission of the sign-in, so it can read and edit everything in the connected Ryzome account, and it can use the web. The bot cannot narrow a run to one story, and `/ryzome status` says so while the command is on. Three things follow:

- **An answer can draw on any story in the account.** Give the role only to someone who may see all of it.
- **Saved material can steer the AI.** A file or a link that an editor saved can hold text that is written for the AI and not for people. When a question is asked in that story, the AI reads it. If the AI follows it, the run can read the other stories in the account, change or add documents, and open web addresses, which can carry what it read to someone outside. Neither the bot nor the role limit prevents this, because it comes from the saved material and not from the person who asks. Nobody watches a run while it works.
- **The damage stops at what the account holds.** Keep confidential sources, interview notes and anything private out of Ryzome.

**What the bot cannot do.**

- It cannot cancel a run. When the bot stops waiting, after 10 minutes or because it is restarting, the run may go on in Ryzome and use credits. The reply says so.
- It does not delete the conversation of a run that may still be going, because the conversation is where the run can be seen. That is the case when the bot stopped waiting, when Ryzome refused a look at the run, and when the bot cannot tell whether the run was started. The conversation then stays in the Ryzome account under the title "Asked from Discord", with the question and whatever the run writes, and the reply says so. Whoever holds the account removes it there.
- It cannot run `/ask` with an API key. With `RYZOME_API_KEY` the command is not registered, and the log has one `ask_off` line.

Each question spends AI credits of the connected Ryzome account. A member has one question under way at a time, and a server at most three.

**Switching it on or off ends the sign-in.** Changing the role does not. With `/ask` on, the bot asks for three more permissions at sign-in: to read conversations, to write conversations and to run Ryzome's AI. It keeps a sign-in only with exactly the permissions it asks for, so it does not use a sign-in that was approved under the other setting. It cancels that sign-in at Ryzome, at its next start or at the next command that needs Ryzome. `/story new` and `/save` then answer "Ryzome is disconnected" until someone with Manage Server runs `/ryzome connect` again. The story records stay, so a sign-in with the same account keeps every story post working. The sign-in app in Ryzome has to allow the three permissions first, see [DEPLOY.md](./DEPLOY.md).

### Limits

Every use spends the document and storage allowance of the one Ryzome account behind the server, and every `/ask` spends its AI credits. So each command has a limit per member and a limit for the whole server.

| Command | Per member | Per server |
| --- | --- | --- |
| `/story new` | 5 in an hour | 30 in 24 hours |
| `/save` | 20 in 10 minutes | 200 in 24 hours |
| `/ask` | 5 in 10 minutes | 60 in 24 hours |

- A use is counted when a command passes its checks and starts work. A refused link, a refused file, or a `/save` or `/ask` outside a story post is not counted. A file save that is told to try again is counted. So is a question that is refused because an earlier one is still under way.
- The windows are rolling: "24 hours" is the last 24 hours, not a calendar day.
- The counts are kept in memory. A restart clears them.

### `/ryzome connect`, `disconnect` and `status`

These exist only when the bot signs in to Ryzome. `connect` and `disconnect` need the Manage Server permission (or Administrator), which the bot reads from Discord's signed request. The editors role is not enough, and is not needed. `status` is open to editors as well.

- **`connect`** answers privately with a sign-in link. The link works once, for 10 minutes, and a newer link cancels an older one. A server gets at most five links an hour. Whoever opens the link decides which Ryzome account is connected, so the person who ran the command should use it themselves. The bot asks for access to documents and files and for nothing else Ryzome offers. With `/ask` on it also asks for access to conversations and to run Ryzome's AI. It keeps a sign-in only with exactly the permissions it asked for: if any is switched off on the approval page, or Ryzome grants more, nothing is connected and what was granted is cancelled.
- **`disconnect`** cancels the sign-in at Ryzome, then deletes the sign-in and this server's story records from the bot. The records go even when Ryzome cannot be reached, and the reply says when Ryzome did not confirm. A sign-in link that is still open stops working. A sign-in that is already being finished in the browser is finished first and then disconnected, so the reply always matches what the bot holds. Bundles already in Ryzome are not touched.
- **`status`** shows whether Ryzome is connected, since when, with which permissions, and which commands are on. While `/ask` is on it also says that `/ask` is for the chief editor only and what a run can reach. It never shows an account name. The bot does not read one.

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
| `DISCORD_ASK_ROLE_ID` | No | The ID of the one role that may use `/ask`. Setting it adds `/ask`, with sign-in only. Leaving it unset keeps the command out. It must not be the Editors role. Setting or removing it ends the server's sign-in. See `/ask` above. |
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
- **Kept in memory only, with `/ask` on:** a question and its answer while the question is under way, the Discord user ID of each member with a question under way, and the times of recent questions per member and per server. A member's count is dropped 10 minutes after their last counted `/ask`. Neither a question nor an answer is written to the SQLite file or to the logs.
- **Logged:** one JSON line per event with the command name, the outcome, the failing step, an HTTP status, Discord's own error code, the name of an error's type, a duration, a byte count, the number of a retried attempt, the server, post and interaction IDs, and at startup the port and the operating-system user ID the bot runs as. Slugs, links, file names, Discord user IDs, tokens and error messages are not logged.
- **Logged with sign-in:** the outcome of each sign-in, refresh, disconnect and removal check, with the server ID. Tokens, one-time codes, sign-in links and the member's ID are not logged. A request to the callback address that names no sign-in link the bot knows is not logged at all.
- **Logged with `/ask` on:** the outcome of each question, with Ryzome's ID for its run, the failing step, an HTTP status, the duration and the server and post IDs, and a line when its conversation was left in the account or could not be deleted. The run's ID is how a run is found in Ryzome later. The question, the answer and the member's ID are not logged.
- **If the SQLite file is lost:** the forum posts and the bundles remain, but `/save` no longer works in the older posts, and with sign-in the server has to run `/ryzome connect` again. Open a new post with `/story new`.

### How a sign-in is kept alive, and how it ends

Ryzome's access tokens last minutes, so the bot trades its refresh token for new tokens as it goes, about four times an hour while the commands are in use and once a week when they are not. Ryzome replaces the refresh token on every trade, and a used one that is sent a second time ends the whole sign-in. So the bot runs one trade at a time, marks the sign-in in the file before the token leaves, stores the new token before it uses anything, and never sends a token twice. If the answer to a trade is lost, the sign-in is treated as ended and someone runs `/ryzome connect` again. The one exception is a request that provably never left the bot, because the host's name did not resolve or the connection was refused. That one is simply tried again at the next command. A sign-in found mid-trade when the bot starts is treated as ended too. So is one whose trade comes back with other permissions than the bot asked for, and the tokens from that trade are cancelled.

A sign-in also ends when someone runs `/ryzome disconnect`, when Ryzome cancels it on its side, when the bot is removed from the server, and when `DISCORD_ASK_ROLE_ID` is set or removed, because the bot then asks for other permissions than the sign-in has. To end a sign-in, run `/ryzome disconnect`.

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

The commands are registered for the configured server each time the bot starts: `/story` and `/save`, `/ryzome` when the bot signs in to Ryzome, and `/ask` when it signs in and `DISCORD_ASK_ROLE_ID` is set. If Discord rejects the registration, the bot exits instead of starting, with the one exception described under "When the bot is removed from its server". In setup mode nothing is registered.

With sign-in, the bot's app is also registered once in Ryzome, by a Ryzome admin, as a public client with the redirect address described under Configuration. For `/ask` the app also has to allow the conversation permissions and the AI permission. That registration, like every secret, is made by the account owner and not by this code.

## Running it

The bot needs Node 24 or later, for the built-in `node:sqlite` module.

From the repository root:

```sh
pnpm install
pnpm --filter "@ryzome-ai/discord-ryzome..." build
pnpm --filter @ryzome-ai/discord-ryzome start
```

`GET /healthz` answers 200 without calling Discord or Ryzome. On SIGTERM the bot stops taking requests, waits up to 25 seconds for saves that are under way, and exits. A question that is still waiting for its answer is told that the bot is restarting. Its run goes on at Ryzome, so its conversation stays in the account. A question whose run was not started yet starts none.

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

- Holding a run that `/ask` starts to one story's bundle. Until a run can be narrowed, the role limit is the only limit the bot puts on `/ask`.
- Saving audio, video and text files from Discord
- Right-click "save this message"
- Moving a story's forum tag as the story progresses
