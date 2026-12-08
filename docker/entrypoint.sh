#!/bin/sh
# Runs Marcel Deck as the non-root "node" user.
# HOME is the same path as on the host, so plugin paths and Claude Code history match.
set -e
HOME="${HOME:-/home/node}"
export HOME

# Use the host user's id, so files written in your projects belong to you.
if [ -n "$PUID" ] && [ "$PUID" != "$(id -u node)" ]; then
  usermod -o -u "$PUID" node >/dev/null 2>&1 || true
fi

mkdir -p "$HOME" /data
chown node "$HOME" /data 2>/dev/null || true
chown -R node /data 2>/dev/null || true

exec setpriv --reuid=node --regid=node --init-groups "$@"
