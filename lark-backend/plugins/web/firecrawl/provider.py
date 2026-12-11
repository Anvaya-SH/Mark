"""Firecrawl web provider availability probes (compatibility stub).

The real Firecrawl web plugin was removed by the Google-Antigravity-only
cleanup. ``tools.web_tools`` imports only the probes below; they report
Firecrawl as available only when a key / self-hosted URL is configured or
the managed tool gateway is genuinely ready, and never raise. No client,
search, or extract implementation is provided or registered here.
"""

from __future__ import annotations

import logging
import os

logger = logging.getLogger(__name__)


def _env_value(name: str) -> str:
    try:
        try:
            from hermes_cli.config import get_env_value
            val = get_env_value(name)
        except Exception:
            val = None
        return ((os.getenv(name, "") if val is None else val) or "").strip()
    except Exception:
        return ""


def check_firecrawl_api_key() -> bool:
    try:
        return bool(_env_value("FIRECRAWL_API_KEY") or _env_value("FIRECRAWL_API_URL"))
    except Exception:
        return False


def _is_tool_gateway_ready() -> bool:
    try:
        from tools.managed_tool_gateway import is_managed_tool_gateway_ready
        return bool(is_managed_tool_gateway_ready("firecrawl"))
    except Exception:
        return False


def _use_keyless_ring() -> bool:
    try:
        return not (check_firecrawl_api_key() or _is_tool_gateway_ready())
    except Exception:
        return True
