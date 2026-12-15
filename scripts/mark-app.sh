#!/usr/bin/env bash
set -euo pipefail

# The desktop entry invokes ~/.local/bin/mark-app, a symlink to this script.
SCRIPT_DIR="$(dirname "$(realpath -- "${BASH_SOURCE[0]}")")"
MARK_DIR="${MARK_DIR:-$(cd "${SCRIPT_DIR}/.." && pwd)}"
APP_URL="http://127.0.0.1:3100"
HEALTH_URL="${APP_URL}/api/health"
BACKEND_HEALTH_URL="http://127.0.0.1:3101/health"
LOG_FILE="/tmp/mark-desktop-app.log"
DESKTOP_FILE="${HOME}/.local/share/applications/Mark.desktop"
ICON_PNG="${HOME}/.local/share/icons/hicolor/256x256/apps/mark.png"
ICON_SVG="${HOME}/.local/share/icons/hicolor/scalable/apps/mark.svg"

# Ensure mise/local bins and Wayland socket env are present when launched from desktop session
export PATH="${HOME}/.local/share/mise/installs/node/latest/bin:${HOME}/.local/share/mise/shims:${HOME}/.local/bin:/usr/local/bin:/usr/bin:${PATH}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export WAYLAND_DISPLAY="${WAYLAND_DISPLAY:-wayland-1}"
export MARK_HOME="${MARK_HOME:-$HOME/.mark}"
if [[ -z "${NIRI_SOCKET:-}" ]]; then
  NIRI_SOCKET="$(find "${XDG_RUNTIME_DIR}" -maxdepth 1 -name 'niri.*.sock' -print -quit 2>/dev/null || true)"
  export NIRI_SOCKET
fi

NODE_BIN="$(command -v node || true)"
if [[ -z "${NODE_BIN}" && -x "${HOME}/.local/share/mise/installs/node/latest/bin/node" ]]; then
  NODE_BIN="${HOME}/.local/share/mise/installs/node/latest/bin/node"
fi

NPM_BIN="$(command -v npm || true)"
if [[ -z "${NPM_BIN}" && -x "${HOME}/.local/share/mise/installs/node/latest/bin/npm" ]]; then
  NPM_BIN="${HOME}/.local/share/mise/installs/node/latest/bin/npm"
fi

# Repo-local backend only: backend/.venv/bin/python + backend/mark_api.py
# (provision with: npm run setup:backend). No fallback to the legacy
# installed agent or a system python3 — a missing venv is reported, not masked.
PYTHON_BIN="${MARK_PYTHON_BIN:-${MARK_DIR}/backend/.venv/bin/python}"
BACKEND_DIR="${MARK_BACKEND_DIR:-${MARK_DIR}/backend}"

BACKEND_API="${BACKEND_DIR}/mark_api.py"

check_health() {
  curl -sf --max-time 1 "${HEALTH_URL}" >/dev/null 2>&1
}

check_backend_health() {
  curl -sf --max-time 1 "${BACKEND_HEALTH_URL}" >/dev/null 2>&1
}

port_in_use() {
  if command -v ss >/dev/null 2>&1; then
    ss -ltn 2>/dev/null | grep -q ':3100[[:space:]]'
  elif command -v netstat >/dev/null 2>&1; then
    netstat -ltn 2>/dev/null | grep -q ':3100[[:space:]]'
  else
    return 1
  fi
}

# The production server serves the built frontend from dist/. Build it if it is missing.
ensure_frontend_build() {
  [[ -f "${MARK_DIR}/dist/index.html" ]] && return 0
  if [[ -z "${NPM_BIN}" ]]; then
    echo "Frontend not built and npm not found; run 'npm run build' in ${MARK_DIR}." >&2
    return 1
  fi
  echo "Frontend build missing — building before launch (see ${LOG_FILE})..." >&2
  ( cd "${MARK_DIR}" && "${NPM_BIN}" run build ) >>"${LOG_FILE}" 2>&1
}

TARGET_WORKSPACE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --check)
      echo "Mark Desktop App Check"
      echo "  MARK_DIR:     ${MARK_DIR}"
      echo "  APP_URL:      ${APP_URL}"
      echo "  NODE_BIN:     ${NODE_BIN:-missing}"
      echo "  NPM_BIN:      ${NPM_BIN:-missing}"
      echo "  PYTHON_BIN:   ${PYTHON_BIN:-missing}"
      echo "  BACKEND_DIR:  ${BACKEND_DIR}"
      echo "  BACKEND_API:  ${BACKEND_API} ($( [[ -f "${BACKEND_API}" ]] && echo "present" || echo "not present yet" ))"
      if [[ ! -x "${PYTHON_BIN}" || ! -f "${BACKEND_API}" ]]; then
        echo "  BACKEND_SETUP: NOT_PROVISIONED — run 'npm run setup:backend' in ${MARK_DIR}"
      fi
      echo "  FRONTEND:     $( [[ -f "${MARK_DIR}/dist/index.html" ]] && echo "built" || echo "not built" )"
      echo "  DESKTOP_FILE: ${DESKTOP_FILE} ($( [[ -f "${DESKTOP_FILE}" ]] && echo "present" || echo "missing" ))"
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

# 1) Make sure the frontend is built.
ensure_frontend_build || true

# Warn (never silently fall back) when the repo-local Python backend is
# not provisioned yet; the web UI can still launch and the Node server
# reports the same provisioning error for Mark Core turns.
if [[ ! -x "${PYTHON_BIN}" || ! -f "${BACKEND_API}" ]]; then
  echo "Warning: Python backend not provisioned at ${BACKEND_DIR} — run 'npm run setup:backend' in ${MARK_DIR}." >&2
fi

# 2) Start the server (Node API + it supervises mark_api.py on 3101), unless already healthy.
if ! check_health; then
  if [[ -z "${NODE_BIN}" ]]; then
    echo "Error: node binary not found in PATH" >&2
    exit 1
  fi

  # A stale/hung server can hold :3100 without answering — clear it so ours can bind.
  if port_in_use; then
    echo "Port 3100 is held but not answering; clearing the stale server..." >&2
    if command -v fuser >/dev/null 2>&1; then
      fuser -k 3100/tcp >/dev/null 2>&1 || true
    fi
    sleep 0.4
  fi

  # Start Mark production server (server/index.ts spawns & supervises mark_api.py on 3101)
  (
    cd "${MARK_DIR}"
    setsid env NODE_ENV=production PORT=3100 MARK_PYTHON_BIN="${PYTHON_BIN}" MARK_BACKEND_DIR="${BACKEND_DIR}" "${NODE_BIN}" server/index.ts </dev/null >>"${LOG_FILE}" 2>&1 &
  )

  # Wait up to 20s (100 * 0.2s) for /api/health to respond 200
  ready=false
  for _ in $(seq 1 100); do
    if check_health; then
      ready=true
      break
    fi
    sleep 0.2
  done

  if [[ "${ready}" != "true" ]]; then
    echo "Mark server did not become healthy within 20s. Check ${LOG_FILE}." >&2
    exit 1
  fi
fi

# 3) Open the frontend once the server is up.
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
