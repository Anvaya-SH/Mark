"""Resolve MARK_HOME for standalone skill scripts.

Skill scripts may run outside the Mark process (system Python, nix env,
CI) where ``mark_constants`` is not importable.  This module provides the
same ``get_mark_home()`` contract without requiring it on ``sys.path``.

When ``mark_constants`` IS available it is used directly so profile
resolution and any future enhancements are picked up automatically.
"""

from __future__ import annotations

import os
from pathlib import Path

try:
    from mark_constants import get_mark_home
except (ModuleNotFoundError, ImportError):

    def get_mark_home() -> Path:
        """Return the Mark home directory (default: ``~/.mark``)."""
        val = os.environ.get("MARK_HOME", "").strip()
        return Path(val) if val else Path.home() / ".mark"
