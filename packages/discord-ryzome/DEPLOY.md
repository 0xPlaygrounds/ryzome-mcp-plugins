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
| Health check | `GET /healthz` answers 200 without calling Discord or Ryzome. |
| Public route | `POST /interactions`, over HTTPS. |
| Disk | A persistent volume mounted at `/data`. `DISCORD_RYZOME_DB_PATH` names a file on it. |
| Instances | One. The story records are in a SQLite file, and a SQLite file cannot be shared. The usage limits and the list of recent requests are kept in memory, so they also hold only with one instance, and a restart clears them. |
| User | Any user but root. A host that has to start the container as root leaves the image's entrypoint in place. |
| Variables | Listed in this package's README. The bot token and the Ryzome key are typed into the host by the account owner. They are never stored in this repository, in CI or in an issue. |

Server IDs, role IDs, hostnames and newsroom names stay out of this repository, its issues and its pull requests.

## Railway

Railway does not accept `railway.json` or `railway.toml` for new services and stops reading existing ones on January 1, 2027. So this repository holds no Railway file, and the settings below are made once in the dashboard.

| Setting | Value | Why |
| --- | --- | --- |
| Source repository and branch | This repository, `main` | |
| Root directory | Empty (the repository root) | The Dockerfile needs the whole workspace as its build context. |
| Variable `RAILWAY_DOCKERFILE_PATH` | `/packages/discord-ryzome/Dockerfile` | Railway looks for a Dockerfile at the root unless this is set. |
| Watch paths | `/packages/discord-ryzome/**`, `/packages/ryzome-core/**`, `/packages/canvas-layout-ts/**`, `/pnpm-lock.yaml`, `/pnpm-workspace.yaml`, `/package.json` | A change to another plugin does not redeploy the bot. |
| Healthcheck path | `/healthz` | A deploy goes live only after this answers 200. |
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

- Seal the bot token and the Ryzome key in Railway. A sealed value reaches the service and cannot be read back in the dashboard or through the API.
- With `RAILWAY_RUN_UID=0` only the entrypoint runs as root, for the owner change. The bot runs as `node`. To check, read the `listening` line in the deploy log: its `uid` is 1000, the `node` user.
- If the host does not let the entrypoint change the owner or the user, the deploy fails. It does not fall back to root. The ways out are to run without a volume, where the records are lost on every redeploy, or to move the records to a database.
- `DISCORD_RYZOME_DB_PATH` names a file in a directory of its own, such as `/data/stories.sqlite`. Started as root, the entrypoint refuses a relative path, the root directory and the bot's own directory, because it changes the owner of everything in that directory.
- A service with a volume has a short gap on every redeploy, because the old instance stops before the new one starts. Slash commands used in that gap fail and can be run again.
- Wait for CI looks at every workflow that runs on the commit. A failed publish workflow therefore also holds a bot deploy back. "Deploy Latest Commit" in Railway's command palette deploys by hand.
