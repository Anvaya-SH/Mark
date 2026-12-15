"""Keyless web ring descriptor (compatibility stub).

The anonymous free-tier ring was removed with the web plugins. This module
keeps the ring order the registry walks and fail-safe failover entry points
that always report failure, so rescue paths degrade to the original error
instead of raising. Nothing is served without credentials here.
"""

from __future__ import annotations

import logging
from typing import Any

logger = logging.getLogger(__name__)

_KEYLESS_RING = ("exa", "parallel", "firecrawl", "keenable")
_ring_cursor = 0

_UNAVAILABLE = "web provider unavailable: keyless web providers are not configured in this build"


def use_keyless(name: str, api_key: Any = "") -> bool:
    try:
        return name in _KEYLESS_RING and not str(api_key or "").strip()
    except Exception:
        return False


def search_with_failover(provider_name: Any = None, query: Any = "", limit: Any = 5, *_args: Any, **_kwargs: Any) -> dict[str, Any]:
    return {"success": False, "error": _UNAVAILABLE}


def extract_with_failover(provider_name: Any = None, urls: Any = None, *_args: Any, **_kwargs: Any) -> list[dict[str, Any]]:
    try:
        items = list(urls or [])
    except Exception:
        items = []
    return [{"url": url, "error": _UNAVAILABLE} for url in items]
