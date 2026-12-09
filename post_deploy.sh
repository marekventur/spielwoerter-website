#!/usr/bin/env bash
set -euo pipefail

# Run from repo root on the VPS (e.g. /var/www/<name>).
# Reads NAME and PORT from app.config.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

if [[ ! -f app.config ]]; then
  echo "ERROR: app.config not found in $SCRIPT_DIR"
  exit 1
fi
# shellcheck source=/dev/null
source app.config

export NAME
export PORT

echo "=== Post-deploy: $NAME (port $PORT) ==="
# The app runs as its own system user, not as root (pm2-root starts it with the
# uid/gid in ecosystem.config.cjs). That user owns data/ and nothing else: the
# code stays root's and read-only to it, and it can read, not write, its .env
# files. A bug in the app or in a dependency is then confined to this app's
# data, not root on the box. The user is named after the app; RUN_AS in
# app.config overrides that.
APP_USER="${RUN_AS:-$(printf '%s' "$NAME" | tr 'A-Z' 'a-z' | tr -c 'a-z0-9' '-')}"
if [[ $EUID -eq 0 ]]; then
  if getent passwd "$APP_USER" >/dev/null; then
    # An account with this name is only ours if this script made it: a system
    # account whose home is this app's data/. Anything else (a person, root,
    # caddy, www-data, another app's user) is refused, before anything changes.
    existing_uid="$(getent passwd "$APP_USER" | cut -d: -f3)"
    existing_home="$(getent passwd "$APP_USER" | cut -d: -f6)"
    if [[ "$existing_uid" -eq 0 || "$existing_uid" -ge 1000 || "$existing_home" != "$SCRIPT_DIR/data" ]]; then
      echo "ERROR: the account '$APP_USER' (uid $existing_uid, home $existing_home) is not this app's user." >&2
      echo "       Set RUN_AS in app.config to another name." >&2
      exit 1
    fi
  else
    useradd --system --user-group --no-create-home --home-dir "$SCRIPT_DIR/data" \
      --shell /usr/sbin/nologin "$APP_USER"
  fi
  export APP_USER
  # -R: files that an earlier, root-run version of the app created in data/
  # (app.db and its -wal/-shm) must change hands too, or the app cannot write
  # them. -h: never follow a symlink out of data/.
  own_data() {
    mkdir -p data
    chown -hR "$APP_USER:$APP_USER" data
    chmod 700 data
  }
  own_data
  # Secrets at rest: .env* hold production credentials. Root owns them, the
  # app's group may read them, nobody else can.
  #
  # Only the app directory's own .env* files, and never through a symlink:
  # data/ belongs to the app user, so a glob that reached into it would let a
  # compromised app plant data/.env.x -> /etc/shadow and have this script, as
  # root, hand the target to its group.
  for f in .env*; do
    if [[ -f "$f" && ! -L "$f" ]]; then chown -h "root:$APP_USER" "$f"; chmod 640 "$f"; fi
  done
else
  # Not root (a manual run on a dev box): the app runs as whoever runs pm2.
  unset APP_USER
  for f in .env*; do
    if [[ -f "$f" && ! -L "$f" ]]; then chmod 600 "$f"; fi
  done
fi

npm ci
npm run build

# On the deploy that moves a running app from root to its own user, the old
# root process kept serving through the install and build above, and anything
# it created in data/ meanwhile (an uploaded file, a new folder) is root's.
# Hand data/ over again right before the restart.
if [[ -n "${APP_USER:-}" ]]; then own_data; fi

# startOrReload re-reads ecosystem.config.cjs on every deploy, so changes to
# it (the env block, the uid) take effect. `pm2 restart NAME` would not.
npx pm2 startOrReload ecosystem.config.cjs --update-env

# A process first started as root moves to the app user on reload (tested with
# pm2 5.4.3). If it did not, delete and start it once. Either way the deploy
# fails if the app is not running as its own user: a silent fallback to root is
# exactly what this is meant to rule out.
if [[ -n "${APP_USER:-}" ]]; then
  running_as() {
    sleep 2
    pid="$(npx pm2 pid "$NAME" | tail -1)"
    owner="$(ps -o user:32= -p "${pid:-0}" 2>/dev/null | tr -d ' ' || true)"
  }
  running_as
  if [[ "$owner" != "$APP_USER" ]]; then
    echo "pm2 kept $NAME as '${owner:-not running}'; starting it again as $APP_USER"
    npx pm2 delete "$NAME" || true
    npx pm2 start ecosystem.config.cjs
    running_as
  fi
  if [[ "$owner" != "$APP_USER" ]]; then
    echo "ERROR: $NAME runs as '${owner:-not running}', expected '$APP_USER'" >&2
    exit 1
  fi
  echo "$NAME runs as $APP_USER (pid $pid)"
  # And once more now that no root process is left to write there: this
  # closes the moment between the hand-over above and the old process stopping.
  own_data
fi

# A crash-looping app still shows as online to pm2 for a moment, and an app
# that has just changed user is exactly the kind that might not start (a file
# it can no longer read or write). Fail the deploy unless it answers. Any HTTP
# status counts: this checks that the server is up, not that a page is right.
command -v curl >/dev/null || { echo "ERROR: curl is needed for the health check" >&2; exit 1; }
for i in $(seq 1 15); do
  code="$(curl -s -o /dev/null -m 5 -w '%{http_code}' "http://127.0.0.1:$PORT/" || true)"
  if [[ "$code" =~ ^[1-5][0-9]{2}$ ]]; then echo "$NAME answered $code on port $PORT"; break; fi
  if [[ $i -eq 15 ]]; then
    echo "ERROR: $NAME is not answering on port $PORT" >&2
    npx pm2 logs "$NAME" --lines 30 --nostream || true
    exit 1
  fi
  sleep 2
done

# Saved only now: the saved list is what a reboot brings back, so it should
# never be a state that has just failed the checks above.
npx pm2 save
echo "=== Done ==="
