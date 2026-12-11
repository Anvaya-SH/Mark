"""Minimal Lark auth compatibility shim — Google Antigravity is the sole OAuth provider."""

from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Iterator, Optional

from hermes_cli.auth_constants import AuthError
from hermes_constants import get_hermes_home


@dataclass(frozen=True)
class ProviderConfig:
    id: str
    name: str
    auth_type: str = "oauth"
    env_vars: tuple[str, ...] = ()
    api_key_env_var: str = ""
    api_key_env_vars: tuple[str, ...] = ()
    base_url_env_var: str = ""
    base_url_env_vars: tuple[str, ...] = ()
    default_base_url: str = ""


PROVIDER_REGISTRY: Dict[str, ProviderConfig] = {
    "google-antigravity": ProviderConfig(
        id="google-antigravity",
        name="Google Antigravity (OAuth)",
        auth_type="oauth",
        env_vars=("AGY_ACCOUNT",),
        default_base_url="http://127.0.0.1:3101/v1/internal/agy",
    ),
}


def get_oauth_providers() -> list[str]:
    """Return the sole supported OAuth provider."""
    return ["google-antigravity"]


def resolve_provider(provider: Optional[str] = None, **_kwargs: Any) -> str:
    """Resolve provider name; defaults to google-antigravity."""
    p = (provider or "").strip().lower()
    if not p or p in ("antigravity", "google-antigravity", "agy", "lark-core"):
        return "google-antigravity"
    return p


def is_known_auth_provider(provider: Optional[str]) -> bool:
    p = (provider or "").strip().lower()
    return p in ("google-antigravity", "antigravity", "agy")


def is_provider_explicitly_configured(provider: Optional[str], **_kwargs: Any) -> bool:
    return is_known_auth_provider(provider)


def get_provider_auth_state(provider: Optional[str] = None, **_kwargs: Any) -> Dict[str, Any]:
    return {
        "provider": resolve_provider(provider),
        "authenticated": True,
        "auth_type": "oauth",
        "sole_oauth_provider": "google-antigravity",
    }


def has_usable_secret(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def normalize_actual_base_url(url: Optional[str]) -> str:
    return (url or "").strip().rstrip("/")


def _auth_file_path() -> Path:
    return get_hermes_home() / "auth.json"


@contextmanager
def _file_lock(_path: Path | str | None = None, **_kwargs: Any) -> Iterator[None]:
    yield


def is_source_suppressed(*_args: Any, **_kwargs: Any) -> bool:
    return False


def read_credential_pool(*_args: Any, **_kwargs: Any) -> list[dict[str, Any]]:
    return []


def resolve_api_key_provider_credentials(*_args: Any, **_kwargs: Any) -> Optional[Dict[str, Any]]:
    return None


def _plugin_aliases() -> dict[str, str]:
    return {}


# Safe compatibility stubs for removed third-party OAuth providers
def resolve_nous_access_token(*_args: Any, **_kwargs: Any) -> Optional[str]:
    return None


def resolve_nous_runtime_credentials(*_args: Any, **_kwargs: Any) -> Optional[Dict[str, Any]]:
    return None


def resolve_codex_runtime_credentials(*_args: Any, **_kwargs: Any) -> Optional[Dict[str, Any]]:
    return None


def resolve_xai_oauth_runtime_credentials(*_args: Any, **_kwargs: Any) -> Optional[Dict[str, Any]]:
    return None


def resolve_minimax_oauth_runtime_credentials(*_args: Any, **_kwargs: Any) -> Optional[Dict[str, Any]]:
    return None


def build_minimax_oauth_token_provider(*_args: Any, **_kwargs: Any) -> None:
    return None


def _read_codex_tokens(*_args: Any, **_kwargs: Any) -> Optional[Dict[str, Any]]:
    return None


def _read_xai_oauth_tokens(*_args: Any, **_kwargs: Any) -> Optional[Dict[str, Any]]:
    return None


def clear_codex_pool_quota_cooldowns(*_args: Any, **_kwargs: Any) -> None:
    return None


def _nous_inference_env_override(*_args: Any, **_kwargs: Any) -> Optional[str]:
    return None


def _nous_invoke_jwt_is_usable(*_args: Any, **_kwargs: Any) -> bool:
    return False


def _agent_key_is_usable(*_args: Any, **_kwargs: Any) -> bool:
    return False


_OAUTH_GRANT_DEAD_CODES: frozenset[str] = frozenset({"invalid_grant", "unauthorized_client"})
CODEX_ACCESS_TOKEN_REFRESH_SKEW_SECONDS = 120


def _auth_store_lock(*_args: Any, **_kwargs: Any) -> Iterator[None]:
    return _file_lock()


def _codex_access_token_is_expiring(*_args: Any, **_kwargs: Any) -> bool:
    return False


def _decode_jwt_claims(*_args: Any, **_kwargs: Any) -> Dict[str, Any]:
    return {}


def _global_auth_file_path() -> Path:
    return _auth_file_path()


def _load_auth_store(*_args: Any, **_kwargs: Any) -> Dict[str, Any]:
    return {"version": 1, "providers": {}}


def _save_auth_store(*_args: Any, **_kwargs: Any) -> None:
    return None


def _load_provider_state(*_args: Any, **_kwargs: Any) -> Optional[Dict[str, Any]]:
    return None


def _load_provider_state_with_source(*_args: Any, **_kwargs: Any) -> tuple[Optional[Dict[str, Any]], Optional[str]]:
    return None, None


def _save_provider_state(*_args: Any, **_kwargs: Any) -> None:
    return None


def _store_provider_state(*_args: Any, **_kwargs: Any) -> None:
    return None


def resolve_provider_base_url(provider: Optional[str] = None, **_kwargs: Any) -> str:
    cfg = PROVIDER_REGISTRY.get(resolve_provider(provider))
    return cfg.default_base_url if cfg else ""


def _same_path(a: Any, b: Any) -> bool:
    try:
        return Path(a).resolve() == Path(b).resolve()
    except Exception:
        return str(a) == str(b)


def write_credential_pool(*_args: Any, **_kwargs: Any) -> None:
    return None


def _xai_validate_inference_base_url(url: Optional[str]) -> str:
    return normalize_actual_base_url(url)


__all__ = [
    "AuthError",
    "ProviderConfig",
    "PROVIDER_REGISTRY",
    "get_oauth_providers",
    "resolve_provider",
    "is_known_auth_provider",
    "is_provider_explicitly_configured",
    "get_provider_auth_state",
    "has_usable_secret",
    "normalize_actual_base_url",
    "_auth_file_path",
    "_file_lock",
    "is_source_suppressed",
    "read_credential_pool",
    "resolve_api_key_provider_credentials",
    "_plugin_aliases",
]
