# Build from the repository root (the relay uses the workspace package @parley/protocol):
#   docker buildx build --platform linux/amd64,linux/arm64 -f packages/relay/Dockerfile -t parley-relay .
FROM node:22-slim AS build
RUN corepack enable
WORKDIR /repo
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
# pnpm hashes the patches named in package.json (pnpm.patchedDependencies) during the install.
COPY patches patches
COPY packages/core/package.json packages/core/
COPY packages/protocol/package.json packages/protocol/
COPY packages/relay/package.json packages/relay/
COPY packages/noise/package.json packages/noise/
COPY packages/remote-client/package.json packages/remote-client/
# Desktop's workspace links must exist, but its native applications are not built.
COPY packages/host/package.json packages/host/
COPY packages/remote/package.json packages/remote/
COPY packages/file-icons/package.json packages/file-icons/
COPY packages/desktop/package.json packages/desktop/
# No lifecycle scripts: in particular, do not download the Electron binary.
RUN pnpm install --frozen-lockfile --filter @parley/relay... --filter @parley/desktop --filter @parley/remote-client... --ignore-scripts
COPY packages/core packages/core
COPY packages/protocol packages/protocol
COPY packages/relay packages/relay
COPY packages/noise packages/noise
COPY packages/remote-client packages/remote-client
COPY packages/desktop packages/desktop
RUN pnpm --filter @parley/remote-client... build \
 && pnpm --filter @parley/desktop build:guest \
 && pnpm --filter @parley/relay build \
 && pnpm --filter @parley/relay deploy --prod --ignore-scripts /out

FROM node:22-slim
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    DATA_FILE=/data/relay.json
WORKDIR /app
COPY --from=build /out/ ./
COPY --from=build --chown=node:node /repo/packages/desktop/out/guest/ ./guest/
RUN chmod -R a=rX /app/guest && mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8787
# Inside the container the relay must listen on all interfaces so that Caddy can reach it; deploy/compose.yml
# keeps the port off the host. Set TRUST_PROXY=1 only behind a proxy that sets x-forwarded-for.
CMD ["node", "dist/main.js"]
