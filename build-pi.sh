#!/usr/bin/env bash
#
# build-pi.sh — cross-compile for the Pi, deploy, and restart the service.
#
# Run from the twitch-caster project directory:
#   ./build-pi.sh
#
# Requires SSH key login to the Pi and passwordless sudo for systemctl.
#
set -euo pipefail

REMOTE="pi@streambox.local"
SERVICE="twitch-caster"
BINARY="twitch-caster"

remote_sudo() {
  ssh "$REMOTE" "sudo $*"
}

# --- build first; if the compile fails we exit before touching the Pi -------
echo "==> Cross-compiling ${BINARY} for linux/arm64"
GOOS=linux GOARCH=arm64 go build -o "$BINARY"

# --- stop, copy, start ------------------------------------------------------
echo "==> Stopping ${SERVICE}"
remote_sudo systemctl stop "$SERVICE"

# Safety net: restart the service if we exit early (e.g. scp fails).
trap 'echo "!! Aborted — restarting ${SERVICE}" >&2; remote_sudo systemctl start "$SERVICE"' EXIT

echo "==> Copying files to ${REMOTE}:"
scp -r "$BINARY" configuration.json static "${REMOTE}:"

echo "==> Starting ${SERVICE}"
remote_sudo systemctl start "$SERVICE"

trap - EXIT   # success — clear the safety net

# --- clean up the local build artifact --------------------------------------
echo "==> Removing local ${BINARY}"
rm -f "$BINARY"

echo "==> Done"
