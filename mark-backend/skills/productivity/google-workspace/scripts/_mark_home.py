"""Resolve MARK_HOME for standalone skill scripts.

Skill scripts may run outside the Mark process (e.g. system Python,
nix env, CI) where ``mark_constants`` is not importable.  This module
provides the same ``get_mark_home()`` and ``display_mark_home()``
contracts as ``mark_constants`` without requiring it on ``sys.path``.

When ``mark_constants`` IS available it is used directly so that any
future enhancements (profile resolution, Docker detection, etc.) are
picked up automatically.  The fallback path replicates the core logic
from ``mark_constants.py`` using only the stdlib.

All scripts under ``google-workspace/scripts/`` should import from here
instead of duplicating the ``MARK_HOME = Path(os.getenv(...))`` pattern.
"""

from __future__ import annotations

import os
from pathlib import Path

try:
    from mark_constants import display_mark_home
    from mark_constants import get_mark_home
except (ModuleNotFoundError, ImportError):

    def get_mark_home() -> Path:
        """Return the Mark home directory (default: ~/.mark).

        Mirrors ``mark_constants.get_mark_home()``."""
        val = os.environ.get("MARK_HOME", "").strip()
        return Path(val) if val else Path.home() / ".mark"

    def display_mark_home() -> str:
        """Return a user-friendly ``~/``-shortened display string.

        Mirrors ``mark_constants.display_mark_home()``."""
        home = get_mark_home()
        try:
            return "~/" + home.relative_to(Path.home()).as_posix()
        except ValueError:
            return str(home)
