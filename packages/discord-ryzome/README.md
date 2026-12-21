# @ryzome-ai/discord-ryzome

A small Discord bot that files a newsroom's story material into Ryzome bundles. It adds two slash commands to one Discord server:

- `/story new slug [section]` opens a post in the server's story forum and creates a Ryzome bundle for that story.
- `/save link` or `/save file`, used inside a story post, adds one web link or one uploaded file to that story's bundle.

This is a demo. The package is private and is not published to npm. One running copy serves one Discord server.

## How it works

Discord sends each command to the bot as a signed HTTPS request (`POST /interactions`). The bot holds no open connection to Discord and reads no messages.

1. The bot checks Discord's Ed25519 signature over the timestamp and the raw request body, using the application's public key. A request that fails the check, or whose timestamp is more than five minutes from the bot's clock, gets a 401 and goes no further.
2. A command from any server other than the configured one is refused.
3. A command from a member without the configured editors role is refused.
4. The bot answers within Discord's three-second limit with a private "working" reply, does the work, and then edits that reply with the result.

Every reply from the bot is visible only to the person who ran the command. The forum post that `/story new` opens is visible to everyone who can see the forum.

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
| Link | `http` and `https` addresses up to 2,000 characters. YouTube links are saved as videos, everything else as a website. The bot never opens a link, so a saved link is titled with its site and path. | Other schemes, and addresses that carry a user name or password. |
| File | PDF, Word (`.docx`), Excel (`.xlsx`), PowerPoint (`.pptx`), PNG, JPEG, GIF and WebP, up to 20 MB. | Audio and video, text, Markdown and CSV files, every other type, files over 20 MB, and files whose first bytes don't match their type. |

A file is downloaded only from Discord's own file hosts, held in memory, uploaded to Ryzome, and not written to disk.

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
| `RYZOME_API_KEY` | Yes | The API key of the Ryzome account that owns the story bundles. A secret. |
| `DISCORD_RYZOME_DB_PATH` | Yes | The path of the SQLite file that holds the story records. |
| `PORT` | No | The port to listen on. Defaults to 3000. |
| `RYZOME_API_URL` | No | Ryzome's API address, when it isn't the default. Must be `https`. |
| `RYZOME_APP_URL` | No | Ryzome's app address, used in bundle links. Must be `https`. |

At startup the bot stops with a message that names any variable that is missing or malformed. The message never includes a value.

The bot acts as the Ryzome account that owns the key, and every story bundle belongs to that account. Use an account that holds only this server's story bundles.

The two secrets are typed into the host by the account owner. Keep them, and all server, channel and role IDs, out of this repository, its issues and its pull requests.

## What the bot stores and logs

- **Stored:** one row per story in the SQLite file, holding the server ID, the forum post ID, the bundle ID and the time. No names, slugs, links or files are stored by the bot.
- **Logged:** one JSON line per event with the command name, the outcome, the failing step, an HTTP status, a duration, a byte count, and the server and post IDs. Slugs, links, file names, user IDs, tokens and error messages are not logged.
- **If the SQLite file is lost:** the forum posts and the bundles remain, but `/save` no longer works in the older posts. Open a new post with `/story new`.

## Discord setup the bot expects

- The application is installed in the server with the `bot` and `applications.commands` scopes.
- In the story forum the bot can view the channel and send messages. That is all it needs to open a post.
- The Interactions Endpoint URL in the Discord Developer Portal is the bot's public HTTPS address followed by `/interactions`.

The two commands are registered for the configured server each time the bot starts. If Discord rejects the registration, the bot exits instead of starting.

## Running it

The bot needs Node 24 or later, for the built-in `node:sqlite` module.

From the repository root:

```sh
pnpm install
pnpm --filter "@ryzome-ai/discord-ryzome..." build
pnpm --filter @ryzome-ai/discord-ryzome start
```

`GET /healthz` answers 200 without calling Discord or Ryzome. On SIGTERM the bot stops taking requests, waits up to 25 seconds for saves that are under way, and exits.

Run one copy only. The story records are in a SQLite file, which cannot be shared between copies.

See [DEPLOY.md](./DEPLOY.md) for the container image and the hosting settings.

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
