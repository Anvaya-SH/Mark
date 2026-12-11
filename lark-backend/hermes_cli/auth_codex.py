"""Codex (OpenAI OAuth) auth compatibility stub.

The Google-Antigravity-only cleanup removed the Codex/OpenAI OAuth provider.
This module intentionally does NOT restore it: every entry point is a safe
no-op / empty result so remaining callers degrade gracefully (no credentials,
no quota probes, no refresh) instead of failing at import time.
Importing this module must never raise.
"""

from __future__ import annotations

from typing import Any

from hermes_cli.auth_constants import CODEX_RATE_LIMITED_CODE, DEFAULT_CODEX_BASE_URL, AuthError

__all__ = [
    "CODEX_QUOTA_PROBE_MIN_INTERVAL_SECONDS",
    "_record_codex_quota_exhausted",
    "_codex_pool_route_base_url",
    "_codex_probe_refresh_due",
    "_codex_base_url",
    "_codex_quota_exhausted_error",
    "resolve_codex_runtime_credentials",
    "resolve_codex_catalog_credentials",
]

# Minimum interval between live quota-reopen probes (5 minutes); callers
# compare elapsed monotonic time against this value.
CODEX_QUOTA_PROBE_MIN_INTERVAL_SECONDS = 300.0


def _record_codex_quota_exhausted(entry: Any = None, *_args: Any, **_kwargs: Any) -> None:
    return None


def _codex_pool_route_base_url(base_url: Any = None, *_args: Any, **_kwargs: Any) -> str:
    text = str(base_url or "").strip().rstrip("/")
    return text or DEFAULT_CODEX_BASE_URL


def _codex_probe_refresh_due(*_args: Any, **_kwargs: Any) -> bool:
    return False


def _codex_base_url(*_args: Any, **_kwargs: Any) -> str:
    return DEFAULT_CODEX_BASE_URL


def resolve_codex_runtime_credentials(*_args: Any, **_kwargs: Any) -> dict[str, Any]:
    return {}


def resolve_codex_catalog_credentials(*_args: Any, **_kwargs: Any) -> tuple[str, str]:
    return "", DEFAULT_CODEX_BASE_URL


def _codex_quota_exhausted_error(message: Any = "Codex quota exhausted", *args: Any, retry_after: Any = None, **kwargs: Any) -> AuthError:
    hint = retry_after if retry_after is not None else kwargs.get("retry_after")
    try:
        hint_value = float(hint) if hint is not None else None
    except (TypeError, ValueError):
        hint_value = None
    return AuthError(str(message or "Codex quota exhausted"), provider="openai-codex", code=CODEX_RATE_LIMITED_CODE, relogin_required=False, retry_after=hint_value)
