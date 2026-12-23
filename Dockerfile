# cli-wrapper container. Each CLI and its login live inside the container, never touching the
# host's ~/.claude / ~/.codex. Two ways to get the claude / codex CLIs in (see README
# "Run in Docker"):
#   - build time:  docker build --build-arg INSTALL_CLAUDE=true --build-arg INSTALL_CODEX=true .
#                  baked into the image under /usr/local; upgrade by rebuilding.
#   - run time:    INSTALL_CLAUDE=true / INSTALL_CODEX=true env on the container; installed by
#                  docker-entrypoint.sh on first start into the /home/node volume.

# ---- base: node + system CA store (+ any extra CAs from docker/certs/) ----
FROM node:24-slim AS base
# ca-certificates: codex is a native binary and needs the system CA store (node bundles its
# own, the slim image has none). git: both CLIs probe for it. tini: see ENTRYPOINT.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git tini \
 && rm -rf /var/lib/apt/lists/*
# Corporate TLS-inspecting proxy? Put its root CA in docker/certs/*.crt (see README there).
COPY docker/certs/ /usr/local/share/ca-certificates/
RUN update-ca-certificates
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt

# ---- build ----
FROM base AS build
WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build

# ---- runtime ----
FROM base

# Optional build-time CLI install. Pin a version with CLAUDE_PACKAGE / CODEX_PACKAGE,
# e.g. --build-arg CODEX_PACKAGE=@openai/codex@0.157.0.
ARG INSTALL_CLAUDE=false
ARG INSTALL_CODEX=false
ARG CLAUDE_PACKAGE=@anthropic-ai/claude-code
ARG CODEX_PACKAGE=@openai/codex
RUN set -e; pkgs=""; \
    case "$INSTALL_CLAUDE" in true|1|yes) pkgs="$pkgs $CLAUDE_PACKAGE" ;; esac; \
    case "$INSTALL_CODEX" in true|1|yes) pkgs="$pkgs $CODEX_PACKAGE" ;; esac; \
    if [ -n "$pkgs" ]; then npm install -g $pkgs && npm cache clean --force; fi

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY bin ./bin
COPY public ./public
COPY config.example.json .env.example ./
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

# Run-time installs (`npm i -g` as the non-root `node` user) need a prefix it can write to.
# It lives under /home/node so one volume there keeps run-time-installed CLIs, the CLI logins
# (~/.claude, ~/.codex) and cli-wrapper's own config (~/.cli-wrapper) together. It comes
# first on PATH, so a run-time install overrides a build-time one.
ENV NPM_CONFIG_PREFIX=/home/node/.npm-global
ENV PATH=/home/node/.npm-global/bin:$PATH
# A baked-in claude can't update itself (/usr/local isn't writable by `node`); rebuild instead.
ENV DISABLE_AUTOUPDATER=1
RUN chmod +x /usr/local/bin/docker-entrypoint.sh \
 && mkdir -p /home/node/.npm-global /home/node/.cli-wrapper \
 && chown -R node:node /home/node

# Claude Code refuses --permission-mode bypassPermissions as root (web search needs it).
USER node
EXPOSE 8868 8869
# tini as PID 1: forwards SIGTERM to node (so the warm-pool shutdown hook runs) and reaps any
# CLI grandchildren that get orphaned.
ENTRYPOINT ["tini", "--", "docker-entrypoint.sh"]
CMD ["node", "dist/server.js"]
