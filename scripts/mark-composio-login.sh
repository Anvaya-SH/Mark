#!/usr/bin/env bash
set -euo pipefail
umask 077
prefix="${MARK_HOME:-$HOME/.mark}/mcp/composio"
export MCP_REMOTE_CONFIG_DIR="$prefix/auth"
mkdir -p "$MCP_REMOTE_CONFIG_DIR"
if [[ ! -x "$prefix/node_modules/.bin/mcp-remote-client" ]]; then
  npm install --prefix "$prefix" --ignore-scripts --no-audit --no-fund mcp-remote@0.18.3
fi
# Print the OAuth URL for the user. Deny child process launches so the
# OAuth client cannot auto-open a browser or fall back to xdg-open.
exec node --permission --allow-net --allow-fs-read='*' --allow-fs-write="$MCP_REMOTE_CONFIG_DIR" \
  "$prefix/node_modules/.bin/mcp-remote-client" https://connect.composio.dev/mcp --transport http-only --auth-timeout 1200
