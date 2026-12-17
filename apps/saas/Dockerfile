# syntax=docker/dockerfile:1
#
# The self-hosted ControlClaw console in a container (docs/standalone/quickstart-console.md).
#
# Built from the open source edition only: the build context is made by scripts/console-image/build.sh
# (the app with the private paths of scripts/edition.mjs removed, the edition slots in their open
# form, and the workspace packages it needs). The first step below refuses a context that still has
# a private path, so the cloud's tree cannot be built into this image by mistake.
#
#   scripts/console-image/build.sh --load            # this machine's platform, into the local Docker
#   scripts/console-image/build.sh --oci <file>      # amd64 and arm64, as an OCI archive (release)
#
# The image has no secret in it. BETTER_AUTH_SECRET and SECRETS_ENCRYPTION_KEY are made on first
# start into the data volume when they are not given (docker/entrypoint.sh).

ARG NODE_IMAGE=node:24.23.0-bookworm-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /src
ENV NEXT_TELEMETRY_DISABLED=1 \
    CI=1 \
    PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH
# Build tools for native modules with no prebuilt binary for the platform (bufferutil on arm64).
# This stage only: the runtime image has none of them.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate
# The workspace's manifests first, so a change to the code does not install everything again.
COPY context-manifests/ ./
RUN --mount=type=cache,id=cc-console-pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter "@controlclaw/saas..." --store-dir /pnpm/store
COPY . .
# No private path, and the slots in their open form (docs/plans/oss-fleet-seam.md).
RUN node apps/saas/docker/check-open.mjs
# No NEXT_PUBLIC_SENTRY_DSN: Sentry is off in the server and the browser (lib/e2e-build.ts). Only the
# cloud sets one; a self-hosted console's errors are not ours to receive.
RUN cd apps/saas && node scripts/edition.mjs && env -u NEXT_PUBLIC_SENTRY_DSN ./node_modules/.bin/next build
# The migrations, as one file the runtime runs before the server (`pnpm db:migrate` without tsx).
# PGlite stays outside the bundle: it reads its WebAssembly from its own package folder.
RUN cd apps/saas && /src/node_modules/.bin/esbuild scripts/migrate.ts --bundle --platform=node --format=cjs \
      --target=node24 --external:@electric-sql/pglite --outfile=/out/migrate.cjs --log-level=warning
# What the runtime copies: the standalone server, its static files, the migrations, and the two
# packages lib/db/pglite.ts loads with a plain `require` (Next's file tracing does not follow it).
RUN set -e; S=apps/saas/.next/standalone; \
    mkdir -p /out/app; cp -a "$S/." /out/app/; \
    mkdir -p /out/app/apps/saas/.next /out/app/apps/saas/lib/db; \
    cp -a apps/saas/.next/static /out/app/apps/saas/.next/static; \
    mkdir -p /out/app/apps/saas/public; cp -a apps/saas/public/. /out/app/apps/saas/public/; \
    cp -a apps/saas/lib/db/migrations /out/app/apps/saas/lib/db/migrations; \
    mkdir -p /out/app/node_modules/@electric-sql; \
    rm -rf /out/app/node_modules/@electric-sql/pglite /out/app/node_modules/drizzle-orm; \
    cp -a "$(readlink -f apps/saas/node_modules/@electric-sql/pglite)" /out/app/node_modules/@electric-sql/pglite; \
    cp -a "$(readlink -f apps/saas/node_modules/drizzle-orm)" /out/app/node_modules/drizzle-orm; \
    cp /out/migrate.cjs /out/app/apps/saas/migrate.cjs; \
    cp apps/saas/docker/count-boxes.cjs /out/app/apps/saas/count-boxes.cjs

FROM ${NODE_IMAGE}
ARG CC_CONSOLE_VERSION=dev
LABEL org.opencontainers.image.title="ControlClaw console" \
      org.opencontainers.image.source="https://github.com/madarco/controlclaw" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.version="${CC_CONSOLE_VERSION}"
# The docker CLI and Compose (the console runs them for its Docker servers), OpenSSH's client (a
# server over SSH), curl (the health check), openssl (trust-ca signs its test certificates with it),
# tini (PID 1). Docker's packages come from its own apt
# repository, checked with its key.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl gnupg openssh-client openssl tini; \
    install -m 0755 -d /etc/apt/keyrings; \
    curl -fsSL https://download.docker.com/linux/debian/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg; \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/debian bookworm stable" \
      > /etc/apt/sources.list.d/docker.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends docker-ce-cli docker-compose-plugin; \
    apt-get purge -y gnupg; apt-get autoremove -y; rm -rf /var/lib/apt/lists/*; \
    docker --version; docker compose version; ssh -V
# The user the console runs as. The entrypoint starts as root only to prepare /data and the Docker
# socket's group, then runs everything else as this user.
RUN groupadd -g 10001 controlclaw && useradd -u 10001 -g 10001 -M -d /data/home -s /usr/sbin/nologin controlclaw
COPY --from=build /out/app /app
COPY apps/saas/docker/entrypoint.sh /usr/local/bin/cc-console-entrypoint
RUN chmod 755 /usr/local/bin/cc-console-entrypoint
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    CC_CONSOLE_VERSION=${CC_CONSOLE_VERSION} \
    CC_CONSOLE_CONTAINER=1 \
    SELF_HOSTED=true \
    DB_DRIVER=pglite \
    PGLITE_DIR=/data/db \
    JOBS_RUNNER=local \
    CC_DOCKER_SSH_DIR=/data/ssh \
    HOME=/data/home \
    PORT=3000 \
    HOSTNAME=0.0.0.0
WORKDIR /app/apps/saas
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=5s --start-period=120s --retries=3 \
  CMD curl -fsS -o /dev/null "http://127.0.0.1:${PORT}/login" || exit 1
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/cc-console-entrypoint"]
