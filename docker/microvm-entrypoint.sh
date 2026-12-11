#!/usr/bin/env bash
set -euo pipefail

DISPLAY="${DISPLAY:-:99}"
SCREEN_WIDTH="${SCREEN_WIDTH:-1366}"
SCREEN_HEIGHT="${SCREEN_HEIGHT:-820}"
SCREEN_DEPTH="${SCREEN_DEPTH:-24}"
VNC_PORT="${VNC_PORT:-5900}"
NOVNC_PORT="${NOVNC_PORT:-6080}"
CDP_PORT="${CHROMIUM_CDP_PORT:-9222}"
PROFILE_DIR="${BROWSER_PROFILE_DIR:-/data/browser-profile}"
START_URL="${START_URL:-about:blank}"

DISPLAY_NUM="${DISPLAY#:}"
rm -f "/tmp/.X${DISPLAY_NUM}-lock" "/tmp/.X11-unix/X${DISPLAY_NUM}"

mkdir -p "$PROFILE_DIR" /workspace
rm -f "$PROFILE_DIR/SingletonLock" "$PROFILE_DIR/SingletonCookie" "$PROFILE_DIR/SingletonSocket"

PIDS=()
cleanup() {
  for pid in "${PIDS[@]:-}"; do
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
    fi
  done
  wait 2>/dev/null || true
}
trap cleanup SIGTERM SIGINT EXIT

Xvfb "$DISPLAY" -screen 0 "${SCREEN_WIDTH}x${SCREEN_HEIGHT}x${SCREEN_DEPTH}" -ac -nolisten tcp &
XVFB_PID=$!
PIDS+=("$XVFB_PID")

for _ in $(seq 1 50); do
  if [ -S "/tmp/.X11-unix/X${DISPLAY_NUM}" ]; then
    break
  fi
  sleep 0.1
done

export DISPLAY

if command -v openbox >/dev/null 2>&1; then
  openbox &
  PIDS+=("$!")
elif command -v fluxbox >/dev/null 2>&1; then
  fluxbox &
  PIDS+=("$!")
fi

if command -v x11vnc >/dev/null 2>&1; then
  x11vnc -display "$DISPLAY" -forever -shared -nopw -rfbport "$VNC_PORT" -listen 0.0.0.0 -quiet &
  PIDS+=("$!")
fi

if command -v websockify >/dev/null 2>&1 && [ -d /usr/share/novnc ]; then
  websockify --web=/usr/share/novnc "$NOVNC_PORT" "127.0.0.1:${VNC_PORT}" >/dev/null 2>&1 &
  PIDS+=("$!")
fi

INTERNAL_CDP_PORT=$((CDP_PORT + 1))

if command -v node >/dev/null 2>&1; then
  node -e "
    const net = require('node:net');
    const server = net.createServer((client) => {
      const target = net.connect(${INTERNAL_CDP_PORT}, '127.0.0.1');
      client.pipe(target);
      target.pipe(client);
      client.on('error', () => target.destroy());
      target.on('error', () => client.destroy());
    });
    server.listen(${CDP_PORT}, '0.0.0.0');
  " &
  PIDS+=("$!")
fi

chromium \
  --no-sandbox \
  --disable-dev-shm-usage \
  --disable-gpu \
  --remote-debugging-port="$INTERNAL_CDP_PORT" \
  --remote-allow-origins=* \
  --user-data-dir="$PROFILE_DIR" \
  --window-size="${SCREEN_WIDTH},${SCREEN_HEIGHT}" \
  --window-position=0,0 \
  --no-first-run \
  --no-default-browser-check \
  --disable-background-networking \
  "$START_URL" &
CHROMIUM_PID=$!
PIDS+=("$CHROMIUM_PID")

wait -n "$XVFB_PID" "$CHROMIUM_PID"
