#!/bin/sh
# Starts Marcel Deck directly on this machine (no Docker).
# Native mode keeps every tool: your Claude login, MCP servers, hooks, Xcode, Homebrew tools…
#   ./start-native.sh                 projects in ~/Documents
#   WORKSPACE=~/code ./start-native.sh
set -e
cd "$(dirname "$0")/server"
[ -d node_modules ] || npm install --omit=dev
export WORKSPACE="${WORKSPACE:-$HOME/Documents}"
exec node server.mjs
