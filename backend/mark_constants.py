"""Mark home shim for the headless backend.

Upstream Hermes resolves its home through hermes_constants.get_hermes_home
(HERMES_HOME env var, else ~/.hermes). Mark keeps its home at ~/.mark
(MARK_HOME env var). mark_api.py defaults HERMES_HOME to the directory
returned here before importing run_agent, so the upstream engine
reads/writes the Mark home. This shim only provides the Mark-side
accessor used by mark_api and handoff_engine; upstream code is untouched.
"""

from __future__ import annotations

import os
from pathlib import Path

HOME_ENV_VAR = "MARK_HOME"
HOME_DIR_NAME = ".mark"


def get_mark_home() -> Path:
    """Mark home: MARK_HOME env var when set, else ~/.mark."""
    raw = os.environ.get(HOME_ENV_VAR, "").strip()
    if raw:
        return Path(raw).expanduser()
    return Path.home() / HOME_DIR_NAME
