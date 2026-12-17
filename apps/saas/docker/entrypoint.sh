#!/bin/bash
# The console image's entrypoint (apps/saas/Dockerfile, docs/standalone/quickstart-console.md).
#
# As root (the container's start): makes the data folder the console's user owns, and lets that
# user use the Docker socket when one is mounted. Then runs itself again as that user, which takes
# the volume's lock, keeps the secrets, migrates the database and starts the server. Nothing here
# prints a secret.
#
#   cc-console-entrypoint          the console
#   cc-console-entrypoint boxes    what a stopped console still manages, as JSON (console down --purge)
set -euo pipefail

DATA="${CC_DATA_DIR:-/data}"
APP_USER=controlclaw
SOCK=/var/run/docker.sock

if [ "$(id -u)" = 0 ]; then
  mkdir -p "$DATA"
  chown "$APP_USER:$APP_USER" "$DATA"
  chmod 700 "$DATA"
  # The socket's group, given to the console's user. On Linux it is the host's docker group; on
  # Docker Desktop the socket in a container is root's (group 0).
  if [ -S "$SOCK" ]; then
    gid="$(stat -c %g "$SOCK")"
    if [ "$gid" = 0 ]; then
      usermod -a -G root "$APP_USER"
    else
      getent group "$gid" >/dev/null || groupadd -g "$gid" docker-host
      usermod -a -G "$(getent group "$gid" | cut -d: -f1)" "$APP_USER"
    fi
  fi
  exec setpriv --reuid="$APP_USER" --regid="$APP_USER" --init-groups --inh-caps=-all --bounding-set=-all -- "$0" "$@"
fi

umask 077
mkdir -p "$DATA/home" "$DATA/ssh" "$(dirname "$PGLITE_DIR")"

# One console per volume, held by the kernel for as long as the server (or the boxes reader) runs:
# fd 9 is passed on through `exec`, and the lock goes with the last process that has it, also on
# SIGKILL, an OOM kill or a power loss. A second container on the same volume is refused here.
exec 9>>"$DATA/console.lock"
if ! flock -n 9; then
  echo "[console] another console runs on this data volume: refusing to start a second one, which would corrupt its database" >&2
  exit 1
fi
# With the volume's lock held, a PGlite lock left in the volume is stale: its process is gone. It
# names a pid, which after an unclean stop is often this process's own (the same pid on every start).
rm -f "${PGLITE_DIR%/}.lock"

if [ "${1:-}" = boxes ]; then
  cd /app/apps/saas
  exec node count-boxes.cjs
fi

if [ -S "$SOCK" ] && ! docker version --format '{{.Server.Version}}' >/dev/null 2>&1; then
  echo "[console] the Docker socket is mounted but this console's user ($(id -un)) cannot use it: Private cloud → This machine will not work. Start the container with --group-add for the socket's group." >&2
fi

# The two secrets the console signs and encrypts with, kept in the data volume from the first start:
# a new one on another start would sign everyone out (BETTER_AUTH_SECRET) and make every stored secret
# unreadable (SECRETS_ENCRYPTION_KEY). On the first start the ones given in the environment are kept,
# else new ones are made. Later, the environment still wins, as given.
SECRETS="$DATA/secrets.env"
if [ ! -s "$SECRETS" ]; then
  node -e '
    const { randomBytes } = require("node:crypto");
    const auth = process.env.BETTER_AUTH_SECRET || randomBytes(48).toString("base64url");
    const key = process.env.SECRETS_ENCRYPTION_KEY || randomBytes(32).toString("base64");
    process.stdout.write(`BETTER_AUTH_SECRET=${auth}\nSECRETS_ENCRYPTION_KEY=${key}\n`);
  ' > "$SECRETS.tmp"
  mv "$SECRETS.tmp" "$SECRETS"
  echo "[console] kept this console's secrets in $SECRETS (in the data volume)"
fi
chmod 600 "$SECRETS"
while IFS= read -r line; do
  key="${line%%=*}"
  value="${line#*=}"
  case "$key" in
    BETTER_AUTH_SECRET|SECRETS_ENCRYPTION_KEY)
      [ -n "${!key:-}" ] || export "$key=$value" ;;
  esac
done < "$SECRETS"

# The install id labels every container the console creates on Docker (CC_INSTALL_ID). It belongs
# with this data: kept here on the first start, and a different one later is refused, since the
# console would no longer know the boxes it made.
ID_FILE="$DATA/install-id"
if [ -n "${CC_INSTALL_ID:-}" ]; then
  if [ ! -s "$ID_FILE" ]; then
    printf '%s\n' "$CC_INSTALL_ID" > "$ID_FILE"
  elif [ "$(cat "$ID_FILE")" != "$CC_INSTALL_ID" ]; then
    echo "[console] CC_INSTALL_ID is $CC_INSTALL_ID, but this data belongs to install $(cat "$ID_FILE"): the console would lose the boxes it made. Start it with CC_INSTALL_ID=$(cat "$ID_FILE")." >&2
    exit 1
  fi
elif [ -s "$ID_FILE" ]; then
  CC_INSTALL_ID="$(cat "$ID_FILE")"
  export CC_INSTALL_ID
fi

if [ -z "${BETTER_AUTH_URL:-}" ]; then
  export BETTER_AUTH_URL="http://localhost:${PORT:-3000}"
  echo "[console] BETTER_AUTH_URL is not set: using $BETTER_AUTH_URL (set it to the address you open the console at)"
fi

cd /app/apps/saas
node migrate.cjs
exec node server.js
