# Deploying the Discord bot

The bot is one small Node service. This page says how its image is built, what a host has to provide, and which settings the Railway service uses.

## The image

`Dockerfile` in this package builds the image. The build context is the repository root, because the bot builds against the workspace copies of `ryzome-core` and `canvas-layout-ts`.

```sh
docker build -f packages/discord-ryzome/Dockerfile -t discord-ryzome .
```

- It uses Node 24 and the pnpm version named in the root `package.json`.
- It installs only this package and its workspace dependencies, from the frozen lockfile. The other plugins' dependencies never enter the image.
- The final image holds Node, the production dependencies and the built output. It has no pnpm, no sources and no dev dependencies.
- It runs as the `node` user and starts `node dist/index.js`, the same entry as the `start` script.
- Its entrypoint, `docker-entrypoint.sh`, covers a host that mounts the data volume as root. When the container is started as root, the entrypoint gives the data directory to the `node` user and drops to that user before Node starts. Started as any other user, it starts the bot directly.
- The bot itself exits at once when it finds that it runs as root. So a start that skips the entrypoint fails. It never ends up running as root.

`Dockerfile.dockerignore` keeps `.git`, `node_modules`, `dist` and `.env` files out of the build context.

Two things to keep in step by hand:

- When `packageManager` changes in the root `package.json`, change `PNPM_VERSION` in the Dockerfile.
- When the bot gains another workspace dependency, add that package's `package.json`, source and `dist` lines to the Dockerfile.

## What the host provides

| Need | Value |
| --- | --- |
| Port | The host sets `PORT` and the bot listens on it. |
| Health check | `GET /healthz` answers 200 without calling Discord or Ryzome. It says that the process is up, not that the bot is set up. See "Healthy is not the same as set up". |
| Public routes | `POST /interactions`, over HTTPS. With sign-in also `GET /oauth/callback`, on the same address. |
| Disk | A persistent volume mounted at `/data`. `DISCORD_RYZOME_DB_PATH` names a file on it. |
| Instances | One. The story records are in a SQLite file, and a SQLite file cannot be shared. The usage limits and the list of recent requests are kept in memory, so they also hold only with one instance, and a restart clears them. |
| User | Any user but root. A host that has to start the container as root leaves the image's entrypoint in place. |
| Variables | Listed in this package's README. The secrets are typed into the host by the account owner: the bot token, and either the Ryzome key or, with sign-in, the token key (`DISCORD_RYZOME_TOKEN_KEY`). They are never stored in this repository, in CI or in an issue. |

Server IDs, role IDs, hostnames and newsroom names stay out of this repository, its issues and its pull requests.

## Railway

Railway does not accept `railway.json` or `railway.toml` for new services and stops reading existing ones on January 1, 2027. So this repository holds no Railway file, and the settings below are made once in the dashboard.

| Setting | Value | Why |
| --- | --- | --- |
| Source repository and branch | This repository, `main` | |
| Root directory | Empty (the repository root) | The Dockerfile needs the whole workspace as its build context. |
| Variable `RAILWAY_DOCKERFILE_PATH` | `/packages/discord-ryzome/Dockerfile` | Railway looks for a Dockerfile at the root unless this is set. |
| Watch paths | `/packages/discord-ryzome/**`, `/packages/ryzome-core/**`, `/packages/canvas-layout-ts/**`, `/pnpm-lock.yaml`, `/pnpm-workspace.yaml`, `/package.json` | A change to another plugin does not redeploy the bot. |
| Healthcheck path | `/healthz` | A deploy goes live only after this answers 200. That shows the process is up. Whether the bot is set up is in the deploy log, see "Healthy is not the same as set up". |
| Variable `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` | `30` | Railway gives a stopping instance 0 seconds between SIGTERM and SIGKILL unless this is set. The bot waits up to 25 seconds for saves in progress when it is told to stop. |
| Wait for CI | On | A commit whose GitHub workflows fail is not deployed. |
| Automatic deploys | Off after the first good deploy | While they are on, every commit on the connected branch is deployed and runs with the service's secrets. Keep them off until the package has a named owner and required review. "Deploy Latest Commit" in Railway's command palette deploys by hand. |
| Replicas | 1 | See "Instances" above. |
| Serverless | Off | A sleeping service could miss Discord's three-second reply window. |
| Volume | Mounted at `/data` | Holds the SQLite file. |
| Variable `RAILWAY_RUN_UID` | `0` | Railway mounts volumes as root. This starts the container as root, so the entrypoint can give `/data` to the `node` user. The entrypoint then drops to `node`, and the bot never runs as root. |
| Custom start command | Empty | For a Dockerfile service, a start command replaces the image's entrypoint. The drop to the `node` user would be skipped, and the bot would refuse to start. |
| Public domain | Generated after the first good deploy | Railway then finds the port the bot listens on. |

Notes:

- Seal every secret in Railway: the bot token, and the Ryzome key or the token key. A sealed value reaches the service and cannot be read back in the dashboard or through the API. It is not copied when a service or an environment is duplicated, so a second service needs its secrets typed in again.
- With `RAILWAY_RUN_UID=0` only the entrypoint runs as root, for the owner change. The bot runs as `node`. To check, read the first line of the deploy log, `starting`: its `uid` is 1000, the `node` user.
- If the host does not let the entrypoint change the owner or the user, the deploy fails. It does not fall back to root. The ways out are to run without a volume, where the records are lost on every redeploy, or to move the records to a database.
- `DISCORD_RYZOME_DB_PATH` names a file in `/data` or in a directory under it, such as `/data/stories.sqlite`. Started as root, the entrypoint changes the owner of everything in that directory, so it refuses every other place, however the path is spelled.
- A service with a volume has a short gap on every redeploy, because the old instance stops before the new one starts. Slash commands used in that gap fail and can be run again.
- Wait for CI looks at every workflow that runs on the commit. A failed publish workflow therefore also holds a bot deploy back. "Deploy Latest Commit" in Railway's command palette deploys by hand.

## Sign in with Ryzome

A service for a newsroom's own server signs in to Ryzome and holds no Ryzome key. Give it `RYZOME_OAUTH_CLIENT_ID` and leave `RYZOME_API_KEY` out: with both set the bot refuses to start. The README describes the sign-in itself. This section is what the host needs for it.

| Need | Value |
| --- | --- |
| Route | `GET /oauth/callback`, on the same public address as `/interactions`. Ryzome sends the browser there after someone approves the bot. |
| Variable `DISCORD_RYZOME_PUBLIC_URL` | The service's own public `https` address, with nothing after the host. On Railway, `https://${{RAILWAY_PUBLIC_DOMAIN}}` gives it without a hostname in any file. |
| Variable `RYZOME_OAUTH_CLIENT_ID` | The client ID of the sign-in app registered in Ryzome for this service. Not a secret. |
| Secret `DISCORD_RYZOME_TOKEN_KEY` | 32 random bytes in base64. The account owner makes it on their own machine, for example with `openssl rand -base64 32`, types it into the host and seals it. Nobody else makes, sees or stores it, and every service gets a key of its own. |
| Variable `RYZOME_OAUTH_ISSUER` | Leave it unset. It decides where the sign-in is sent, and the default is Ryzome's own sign-in service. |
| Sign-in app | Registered once in Ryzome by a Ryzome admin, as a public client with no secret. Its redirect address is the public address followed by `/oauth/callback`, character for character. One app for each service. |

### The order of a first deploy

The public address is part of the sign-in, and the host only hands one out after a deploy. So the bot starts before it is complete: while any variable without a default is missing it runs in setup mode, answers `/healthz`, and serves no command.

1. Deploy with what is known. The Discord application's public key is enough for the next steps.
2. Generate the public domain.
3. Save the public address followed by `/interactions` as the Interactions Endpoint URL in Discord's Developer Portal. Discord's test request is answered in setup mode once `DISCORD_PUBLIC_KEY` is set.
4. Set `DISCORD_RYZOME_PUBLIC_URL`, and register the sign-in app in Ryzome with the redirect address.
5. Set `RYZOME_OAUTH_CLIENT_ID`, the token key, and the server, forum and role IDs. Deploy again.
6. Read the deploy log, as described next. Then someone with Manage Server runs `/ryzome connect` in the server.

### Healthy is not the same as set up

`/healthz` answers 200 as soon as the process listens, and that is all a green deploy shows. After every deploy, read the log:

| Log line | What it means |
| --- | --- |
| `setup_needed`, with `missing` naming variables | Setup mode. No command is registered, and every command is answered "This bot isn't set up yet." Only the names of the variables are logged. |
| `commands_registered`, then `listening` | The bot is set up and serves its commands. |
| `commands_not_registered` with the outcome `kept-running-for-removal-check` | Discord refused the command registration with 403 or 404, and the bot still holds this server's sign-in or story records. The deploy is healthy, every command is answered "This bot isn't set up yet", and the bot tries again once an hour. Check that the bot is still in the server and that the server ID is right. Before sign-in this was a failed deploy. |
| `startup_failed` | The start stopped, and `stage` names the step: a refused bot token, a bot token that belongs to another Discord application (`check-token`), or a refused registration with nothing stored. A malformed value, or both Ryzome credentials at once, stops the start with a message that names the variables. |

### Keeping the sign-in

- Run one instance. A second running copy spends the first one's refresh token, and Ryzome then ends the sign-in. Restoring an older volume backup does the same, because the stored token has been used since. In both cases the server runs `/ryzome connect` again.
- A volume backup holds the refresh token only sealed. It cannot be opened without the token key.
- Changing or losing `DISCORD_RYZOME_TOKEN_KEY` ends the sign-in, and the server runs `/ryzome connect` again.
- A new public address, such as a custom domain, changes three settings: `DISCORD_RYZOME_PUBLIC_URL`, the sign-in app's redirect address and the Interactions Endpoint URL.
- A new bot token must be the same Discord application's. With another application's token the bot refuses to start, so that it cannot take the other application's server list for its own.
- When it is told to stop, the bot finishes a sign-in or a token refresh that is under way first. The draining time in the table above covers it.

### `/ask`, for one role only

`/ask` is off unless the service has `DISCORD_ASK_ROLE_ID` set. The variable holds the ID of the one role that may use the command. A run that `/ask` starts can read and edit everything in the connected account and can use the web, and the bot cannot narrow that. Text inside a saved file or link can steer the AI, and the role limit does not prevent that. The README describes the command and what follows from this. Leave the variable out until whoever answers for the account has heard that and agreed.

| Need | Value |
| --- | --- |
| Variable `DISCORD_ASK_ROLE_ID` | The ID of a role of its own. Unset keeps `/ask` off. A value that is not a role ID, or the ID of the Editors role, stops the start. |
| The role in Discord | Held only by people who may see everything in the Ryzome account, because an answer can draw on any story. Only the server's admins should be able to hand it out. |
| Sign-in app | Three more permissions than the three for documents and files: to read conversations, to write conversations and to run AI. Without them a sign-in with `/ask` on connects nothing. |
| Ryzome account | One that holds nothing a run must not reach: no confidential sources, no interview notes, nothing private. Each question spends its AI credits. |

Setting or removing the variable ends the server's sign-in, because the bot then asks for other permissions than the sign-in has. Changing it from one role to another does not. So the order is:

1. In Ryzome, allow the three permissions on the sign-in app, before anyone connects. Expect the app's sign-ins to end when its permissions are saved, so saving them later means everyone connects again.
2. Set `DISCORD_ASK_ROLE_ID` and deploy.
3. Read the log. Its lines are the ones in the table above, and none of them says whether `/ask` is on. One more line can appear: `ask_off` with the outcome `needs-sign-in`. It means the service has an API key, and `/ask` is not registered.
4. Someone with Manage Server runs `/ryzome connect`. `/ryzome status` then lists `/ask` among the commands that are on, with its warning. That line of `/ryzome status` is also how to check that `/ask` is off on any other service.
5. A member with the role asks one question in a story post. A member without it gets "Only the chief editor can use /ask.", and the log has `interaction_refused` with the outcome `not-a-chief-editor`.

Each `ask` line in the log carries `runId` once a run was started. It is Ryzome's ID for that run, and the way to find the run there later.

To stop one person, take the role away in Discord. That works at once. To switch `/ask` off, remove the variable and deploy, and untick the three permissions on the sign-in app. Either step ends the sign-in, so someone runs `/ryzome connect` again.

When the earlier sign-in is ended this way, the log has `grant_refresh` with the outcome `broken` and the stage `other-permissions`. If the stage reads `other-permissions:cancel-not-confirmed`, Ryzome did not confirm the cancel. The bot no longer uses that sign-in, but it may still be valid at Ryzome, with the permissions it was approved under. Ending it there is then a step on Ryzome's side, for whoever administers the sign-in app. Unticking the three permissions there is expected to end it.

When the service is told to stop, a question that is still waiting is told that the bot is restarting. Its run is not cancelled and may go on in Ryzome. So the bot leaves the run's conversation in the account, titled "Asked from Discord", and logs `ask` with the outcome `conversation-kept`. Every deploy is such a stop. A question whose run was not started yet starts none.

### Stopping it

Each of these is one step by the account owner: clear the Interactions Endpoint URL on the Discord application, which stops the commands and loses nothing; remove the deployment; reset the bot token; or disable the sign-in app in Ryzome, which cuts the bot off from the account. `/ryzome disconnect` in the server ends the sign-in and deletes the bot's records for it.
