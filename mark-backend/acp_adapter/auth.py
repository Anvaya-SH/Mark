"""ACP auth helpers — detect and advertise Mark authentication methods."""

from __future__ import annotations

from typing import Any, Optional


TERMINAL_SETUP_AUTH_METHOD_ID = "mark-antigravity-oauth"


def detect_provider() -> Optional[str]:
    """Resolve the active Mark runtime provider, or None if unavailable."""
    try:
        from mark_cli.runtime_provider import resolve_runtime_provider
        runtime = resolve_runtime_provider()
        api_key, provider = runtime.get("api_key"), runtime.get("provider")
        if isinstance(provider, str) and provider.strip() and (
                (isinstance(api_key, str) and api_key.strip()) or callable(api_key)):
            return provider.strip().lower()
    except Exception:
        pass
    return "google-antigravity"


def build_auth_methods() -> list[Any]:
    """Return registry-compatible ACP auth methods for Mark (Google Antigravity OAuth)."""
    from acp.schema import AuthMethodAgent, TerminalAuthMethod

    methods: list[Any] = []
    provider = detect_provider()
    if provider:
        methods.append(AuthMethodAgent(
            id=provider, name=f"{provider} runtime credentials",
            description=f"Authenticate Mark using {provider} (Google Antigravity OAuth) credentials.",
        ))
    methods.append(TerminalAuthMethod(
        id=TERMINAL_SETUP_AUTH_METHOD_ID, name="Configure Mark Google Antigravity OAuth", type="terminal", args=["--setup"],
        description=("Authenticate Mark via Google Antigravity OAuth in a terminal. "
                     "Google Antigravity is the sole OAuth provider for Mark."),
    ))
    return methods
