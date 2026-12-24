# The node has no runtime dependencies: node:24 runs the TypeScript sources
# directly (type stripping) and `npm install` is only needed for typechecking
# and tests, which belong in CI rather than in the image.
#
# Debian 12 slim is the base. It has the same glibc as the Debian VPS install,
# so a container and a systemd host run the same binaries.

FROM node:24-bookworm-slim AS runtime

RUN groupadd --system loveriver-entangle \
 && useradd --system --gid loveriver-entangle --shell /usr/sbin/nologin loveriver-entangle

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY chain.config.json ./
COPY src ./src

# Only the data directory belongs to the service user. /app stays root-owned and
# read-only, so a bug in the node cannot rewrite its own code - the same posture
# the systemd unit gets from ProtectSystem=strict.
RUN mkdir -p /data && chown loveriver-entangle:loveriver-entangle /data
USER loveriver-entangle

ENV NODE_ENV=production \
    CHAIN_CONFIG=/app/chain.config.json \
    CHAIN_DATA_DIR=/data \
    CHAIN_P2P_PORT=20100 \
    CHAIN_RPC_PORT=8545 \
    CHAIN_RPC_HOST=0.0.0.0

EXPOSE 20100 8545
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=4s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.CHAIN_RPC_PORT || 8545) + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["node", "src/cli.ts"]
CMD ["node"]
