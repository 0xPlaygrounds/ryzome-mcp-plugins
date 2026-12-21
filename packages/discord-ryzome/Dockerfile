# Image for the Discord bot service.
#
# Build context: the repository root, because the bot builds against the
# workspace copies of ryzome-core and canvas-layout-ts.
#
#   docker build -f packages/discord-ryzome/Dockerfile -t discord-ryzome .
#
# Only this package and its workspace dependencies are installed, from the
# frozen lockfile. The other plugins' dependencies never enter the image.

ARG NODE_VERSION=24
# Keep in step with "packageManager" in the root package.json.
ARG PNPM_VERSION=12.6.0

FROM node:${NODE_VERSION}-bookworm-slim AS base
ARG PNPM_VERSION
ENV CI=true
RUN npm install --global pnpm@${PNPM_VERSION}
WORKDIR /repo
# Manifests only, so the install layers are reused until a dependency changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/canvas-layout-ts/package.json packages/canvas-layout-ts/
COPY packages/ryzome-core/package.json packages/ryzome-core/
COPY packages/discord-ryzome/package.json packages/discord-ryzome/

FROM base AS build
RUN pnpm install --frozen-lockfile --filter "@ryzome-ai/discord-ryzome..."
COPY packages/canvas-layout-ts packages/canvas-layout-ts
COPY packages/ryzome-core packages/ryzome-core
COPY packages/discord-ryzome packages/discord-ryzome
RUN pnpm --filter "@ryzome-ai/discord-ryzome..." build

FROM base AS prod-deps
RUN pnpm install --frozen-lockfile --prod --filter "@ryzome-ai/discord-ryzome..."

# The runtime image carries Node, the production dependencies and the built
# output. It has no pnpm, no sources and no dev dependencies.
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
ENV NODE_ENV=production
# The story records live in a SQLite file. A host mounts its volume over
# /data; without one the directory still exists and is writable.
RUN mkdir -p /data && chown node:node /data
WORKDIR /repo
COPY --from=prod-deps /repo ./
COPY --from=build /repo/packages/canvas-layout-ts/dist packages/canvas-layout-ts/dist
COPY --from=build /repo/packages/ryzome-core/dist packages/ryzome-core/dist
COPY --from=build /repo/packages/discord-ryzome/dist packages/discord-ryzome/dist
COPY --chmod=755 packages/discord-ryzome/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
WORKDIR /repo/packages/discord-ryzome
# The image runs as the node user. A host that mounts the data volume as root
# starts the container as root instead; the entrypoint then fixes the owner of
# the data directory and drops to the node user before the service starts.
USER node
ENTRYPOINT ["docker-entrypoint.sh"]
# Same entry as the "start" script in package.json. The service listens on
# $PORT and answers GET /healthz.
CMD ["node", "dist/index.js"]
