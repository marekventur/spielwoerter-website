#!/usr/bin/env bash
set -euo pipefail

# Deploy to VPS: upload this repo, then ask the server to build and release it.
# Usage: ./deploy.sh [path-to-ssh-private-key]
#   Or set SSH_PRIVATE_KEY (or DEPLOY_SSH_KEY) with the key path.
# Called by GitHub Action; key is typically passed as secret.

CONFIG_FILE="app.config"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# The workflow verifies in its own step, before any secret is in the
# environment, and sets SKIP_VERIFY=1 here: verify.sh runs `npm ci`, and a
# dependency's install script could otherwise read every production secret.
if [[ "${SKIP_VERIFY:-}" != "1" ]]; then
  echo "=== Verify before deploy ==="
  ./verify.sh
fi

if [[ ! -f "$CONFIG_FILE" ]]; then
  echo "ERROR: $CONFIG_FILE not found in $SCRIPT_DIR"
  exit 1
fi

# Remember any env-provided override before sourcing, since the file would
# otherwise clobber it.
VPS_HOST_OVERRIDE="${VPS_HOST:-}"

# shellcheck source=/dev/null
source "$CONFIG_FILE"

if [[ -z "${NAME:-}" ]]; then
  echo "ERROR: NAME not found in $CONFIG_FILE"
  exit 1
fi

# Target host comes from app.config so a project can be pointed at the dev box
# without editing this script; an env var wins, for one-off deploys.
VPS_HOST="root@${VPS_HOST_OVERRIDE:-${VPS_HOST:-vps3.marekventur.com}}"
echo "=== Target: $VPS_HOST ==="

# SSH key: first argument, or env SSH_PRIVATE_KEY, or DEPLOY_SSH_KEY
SSH_KEY="${1:-${SSH_PRIVATE_KEY:-${DEPLOY_SSH_KEY:-}}}"
if [[ -z "$SSH_KEY" ]]; then
  echo "ERROR: Pass SSH private key path as first argument or set SSH_PRIVATE_KEY / DEPLOY_SSH_KEY"
  exit 1
fi
if [[ ! -f "$SSH_KEY" ]]; then
  echo "ERROR: SSH key file not found: $SSH_KEY"
  exit 1
fi

SSH_OPTS=(-i "$SSH_KEY" -o IdentitiesOnly=yes)
# The server's host key is pinned in deploy_known_hosts, not trusted on first
# use: every CI runner is fresh, so accept-new would trust any server.
SSH_OPTS+=(-o StrictHostKeyChecking=yes -o "UserKnownHostsFile=${DEPLOY_KNOWN_HOSTS_FILE:-$SCRIPT_DIR/deploy_known_hosts}")
SSH_OPTS+=(-p "${DEPLOY_PORT:-22}")

# The deploy key is restricted on the server to `app-deploy $NAME` (vps-setup,
# app-deploy/). It can upload into this app's staging directory, which is what
# "/" means below, and ask for a release. Nothing here runs as root there.
echo "=== Uploading $NAME ==="
rsync -rlptz --delete \
  -e "ssh ${SSH_OPTS[*]}" \
  --exclude /node_modules \
  --exclude /.git \
  --exclude /build \
  --exclude /data \
  --exclude /.react-router \
  --exclude ".env*" \
  --exclude "*.log" \
  . "$VPS_HOST:/"

# The app's env file, if the workflow made one. The server checks it against the
# checksum and puts it in place with the release below.
if [[ -n "${DEPLOY_ENV_FILE:-}" ]]; then
  echo "=== Sending the env file ==="
  ssh "${SSH_OPTS[@]}" "$VPS_HOST" "env $(sha256sum < "$DEPLOY_ENV_FILE" | cut -d' ' -f1)" < "$DEPLOY_ENV_FILE"
fi

echo "=== Releasing $NAME ==="
ssh "${SSH_OPTS[@]}" "$VPS_HOST" release
echo "=== Deploy finished ==="
