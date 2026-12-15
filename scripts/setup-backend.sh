#!/usr/bin/env bash
set -euo pipefail

# Provision the repo-local Python backend (backend/.venv) from the fresh
# upstream Hermes checkout in backend/.
#
# Layout expected (delivered by the backend worker — this script never
# clones, copies, or falls back to another checkout):
#   backend/pyproject.toml   upstream Hermes project (requires-python
#                            >=3.11,<3.15; core deps are marker-gated to
#                            python_version >= '3.14', so 3.14 is the
#                            only interpreter that installs anything)
#   backend/mark_api.py      Mark headless sidecar entrypoint (:3101)
#   backend/uv.lock          upstream lockfile, when the clone ships one
#
# Installer preference follows upstream's own pm tooling, which syncs
# with uv:  uv sync --python 3.14 --no-dev --extra all [--locked]
#   --extra all   the curated upstream extra set (cron, pty, mcp, uvloop,
#                 sms, acp, google, web, youtube) — the same closures the
#                 previous installed venv carried, and the set the Mark
#                 tools import at runtime (mcp client, acp, google
#                 workspace, fastapi web surface, youtube transcripts).
#   --locked      only when backend/uv.lock is present, so installs are
#                 reproducible from the shipped lock; without a lock uv
#                 resolves from pyproject's exact pins and writes one.
#   --no-dev      runtime only; dev/test dependency-groups never ship.
# uv is required: plain pip cannot install this project (upstream
# [tool.uv] override-dependencies are ignored by pip and resolution
# fails — see backend/MARK_UPSTREAM.md). Without uv this script fails
# with install guidance instead of leaving a half-install.
# After a successful sync, backend sources are byte-compiled in place
# (compileall, .venv excluded) so first start skips cold compilation
# (measured warmupMs 21.7s cold vs 5.6s cached).
#
# This script creates/updates ONLY backend/.venv. It never reads or
# writes ~/.mark, never touches the live database, and is idempotent:
# re-running uv sync + byte-compilation converges the same venv in place.
#
# Overrides: MARK_DIR, MARK_BACKEND_DIR, MARK_PYTHON_BIN (the last is
# only reported; provisioning always targets backend/.venv).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
MARK_DIR="${MARK_DIR:-${REPO_ROOT}}"
BACKEND_DIR="${MARK_BACKEND_DIR:-${MARK_DIR}/backend}"
if [[ "${BACKEND_DIR}" != /* ]]; then
  BACKEND_DIR="${MARK_DIR}/${BACKEND_DIR}"
fi
VENV_PYTHON="${BACKEND_DIR}/.venv/bin/python"

fail() {
  echo "setup-backend: error: $*" >&2
  exit 1
}

[[ -d "${BACKEND_DIR}" ]] || fail "expected a fresh Hermes checkout at ${BACKEND_DIR} (clone upstream Hermes into backend/, strip GUI/CLI, port the headless Mark entrypoint). Refusing to fall back to the legacy installed agent or any other checkout."
[[ -f "${BACKEND_DIR}/pyproject.toml" ]] || fail "no pyproject.toml in ${BACKEND_DIR} — run this only against the backend/ checkout."
[[ -f "${BACKEND_DIR}/mark_api.py" ]] || fail "expected headless entrypoint ${BACKEND_DIR}/mark_api.py is missing (backend worker deliverable); refusing to provision a venv that cannot start the Mark Core sidecar."

is_python314() {
  [[ -n "${1:-}" && -x "${1}" ]] || return 1
  "${1}" -c 'import sys; raise SystemExit(0 if sys.version_info[:2] == (3, 14) else 1)' 2>/dev/null
}

if command -v uv >/dev/null 2>&1; then
  echo "setup-backend: uv found ($(uv --version)); syncing ${BACKEND_DIR} (Python 3.14, --extra all, runtime only)..."
  sync_args=(sync --project "${BACKEND_DIR}" --python 3.14 --no-dev --extra all)
  if [[ -f "${BACKEND_DIR}/uv.lock" ]]; then
    echo "setup-backend: uv.lock present — installing --locked for reproducibility."
    sync_args+=(--locked)
  else
    echo "setup-backend: no uv.lock in backend/ — resolving from pyproject exact pins (uv will write backend/uv.lock)."
  fi
  uv "${sync_args[@]}"
else
  fail "uv not found on PATH. This project installs only via uv (upstream [tool.uv] overrides are ignored by pip — see backend/MARK_UPSTREAM.md). Install uv, then re-run 'npm run setup:backend'."
fi

[[ -x "${VENV_PYTHON}" ]] || fail "provisioning finished but ${VENV_PYTHON} is missing."
is_python314 "${VENV_PYTHON}" || fail "${VENV_PYTHON} is not CPython 3.14 — upstream core deps are marker-gated to >=3.14 and would silently install empty. Remove backend/.venv and re-run."
"${VENV_PYTHON}" -c 'import pathlib, sys; src = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"); compile(src, sys.argv[1], "exec")' "${BACKEND_DIR}/mark_api.py" \
  || fail "${BACKEND_DIR}/mark_api.py does not compile under ${VENV_PYTHON}."

# Source-only byte-compilation (backend tree excluding .venv): populates
# __pycache__ so the first application start does not pay cold-compile
# imports (warmupMs 21.7s cold vs 5.6s cached). Installed packages are
# not recompiled here. Failures are provisioning failures (exit 1 with
# compileall's diagnostics above), never silently swallowed.
echo "setup-backend: byte-compiling backend sources (excluding .venv)..."
if ! "${VENV_PYTHON}" -m compileall -q -x '(^|[/\\])(\.venv|\.git)([/\\]|$)' "${BACKEND_DIR}"; then
  fail "byte-compilation of backend sources failed (see errors above); fix the source errors and re-run 'npm run setup:backend'."
fi

echo "setup-backend: OK"
echo "  BACKEND_DIR:  ${BACKEND_DIR}"
echo "  PYTHON_BIN:   ${VENV_PYTHON} ($("${VENV_PYTHON}" --version 2>&1))"
echo "  ENTRYPOINT:   ${BACKEND_DIR}/mark_api.py"
echo "Next: npm start  (Node supervises mark_api.py on :3101 via backend/.venv/bin/python)"
