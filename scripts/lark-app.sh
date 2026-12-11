#!/usr/bin/env bash
set -euo pipefail

LARK_DIR="/home/anvaya/Desktop/Lark"
APP_URL="http://127.0.0.1:3100"
HEALTH_URL="${APP_URL}/api/health"
BACKEND_HEALTH_URL="http://127.0.0.1:3101/health"
LOG_FILE="/tmp/lark-desktop-app.log"
DESKTOP_FILE="${HOME}/.local/share/applications/Lark.desktop"
ICON_PNG="${HOME}/.local/share/icons/hicolor/256x256/apps/lark.png"
ICON_SVG="${HOME}/.local/share/icons/hicolor/scalable/apps/lark.svg"

# Ensure mise/local bins and Wayland socket env are present when launched from desktop session
export PATH="${HOME}/.local/share/mise/installs/node/latest/bin:${HOME}/.local/share/mise/shims:${HOME}/.local/bin:/usr/local/bin:/usr/bin:${PATH}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export WAYLAND_DISPLAY="${WAYLAND_DISPLAY:-wayland-1}"
if [[ -z "${NIRI_SOCKET:-}" ]]; then
  NIRI_SOCKET="$(find "${XDG_RUNTIME_DIR}" -maxdepth 1 -name 'niri.*.sock' -print -quit 2>/dev/null || true)"
  export NIRI_SOCKET
fi

NODE_BIN="$(command -v node || true)"
if [[ -z "${NODE_BIN}" && -x "${HOME}/.local/share/mise/installs/node/latest/bin/node" ]]; then
  NODE_BIN="${HOME}/.local/share/mise/installs/node/latest/bin/node"
fi

PYTHON_BIN="/home/anvaya/.hermes/hermes-agent/venv/bin/python"
if [[ ! -x "${PYTHON_BIN}" ]]; then
  PYTHON_BIN="$(command -v python3 || true)"
fi

BACKEND_API="${LARK_DIR}/lark-backend/lark_api.py"

check_health() {
  curl -sf --max-time 1 "${HEALTH_URL}" >/dev/null 2>&1
}

check_backend_health() {
  curl -sf --max-time 1 "${BACKEND_HEALTH_URL}" >/dev/null 2>&1
}

TARGET_WORKSPACE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --check)
      echo "Lark Desktop App Check"
      echo "  LARK_DIR:     ${LARK_DIR}"
      echo "  APP_URL:      ${APP_URL}"
      echo "  NODE_BIN:     ${NODE_BIN:-missing}"
      echo "  PYTHON_BIN:   ${PYTHON_BIN:-missing}"
      echo "  BACKEND_API:  ${BACKEND_API} ($( [[ -f "${BACKEND_API}" ]] && echo "present" || echo "not present yet" ))"
      echo "  DESKTOP_FILE: ${DESKTOP_FILE} ($( [[ -f "${DESKTOP_FILE}" ]] && echo "present" || echo "missing" ))"
      echo "  ICON_PNG:     ${ICON_PNG} ($( [[ -f "${ICON_PNG}" ]] && echo "present" || echo "missing" ))"
      echo "  ICON_SVG:     ${ICON_SVG} ($( [[ -f "${ICON_SVG}" ]] && echo "present" || echo "missing" ))"
      echo "  LOG_FILE:     ${LOG_FILE}"
      if check_health; then
        echo "  WEB_HEALTH:   OK ($(curl -sf --max-time 1 "${HEALTH_URL}"))"
      else
        echo "  WEB_HEALTH:   NOT_RUNNING"
      fi
      if check_backend_health; then
        echo "  CORE_HEALTH:  OK ($(curl -sf --max-time 1 "${BACKEND_HEALTH_URL}"))"
      else
        echo "  CORE_HEALTH:  NOT_RUNNING"
      fi
      exit 0
      ;;
    --workspace)
      TARGET_WORKSPACE="${2:-}"
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done

if ! check_health; then
  if [[ -z "${NODE_BIN}" ]]; then
    echo "Error: node binary not found in PATH" >&2
    exit 1
  fi

  # Start Lark production server (server/index.ts spawns & supervises lark_api.py on 3101)
  (
    cd "${LARK_DIR}"
    setsid env NODE_ENV=production PORT=3100 "${NODE_BIN}" server/index.ts </dev/null >>"${LOG_FILE}" 2>&1 &
  )

  # Wait up to 10s (50 * 0.2s) for /api/health to respond 200
  ready=false
  for _ in $(seq 1 50); do
    if check_health; then
      ready=true
      break
    fi
    sleep 0.2
  done

  if [[ "${ready}" != "true" ]]; then
    echo "Lark server did not become healthy within 10s. Check ${LOG_FILE}." >&2
    exit 1
  fi
fi

# Optionally target a specific Niri workspace (e.g. --workspace 3)
if [[ -n "${TARGET_WORKSPACE}" && -S "${NIRI_SOCKET:-}" ]] && command -v niri >/dev/null 2>&1; then
  niri msg action focus-workspace "${TARGET_WORKSPACE}" >/dev/null 2>&1 || true
fi

if command -v chromium >/dev/null 2>&1; then
  setsid chromium --app="${APP_URL}" </dev/null >/dev/null 2>&1 &
  exit 0
fi

if command -v omarchy-launch-webapp >/dev/null 2>&1; then
  if omarchy-launch-webapp "${APP_URL}"; then
    exit 0
  fi
fi

if command -v google-chrome >/dev/null 2>&1; then
  setsid google-chrome --app="${APP_URL}" </dev/null >/dev/null 2>&1 &
  exit 0
fi

echo "Error: Neither chromium nor omarchy-launch-webapp could launch ${APP_URL}" >&2
exit 1
