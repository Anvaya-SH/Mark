"""Canonical identity constants for Lark by Anvaya.sh."""

from __future__ import annotations

AGENT_NAME = "Lark"
INSTITUTE_NAME = "Anvaya.sh"
PRODUCT_TAGLINE = "Lark — Personal OS Agent by Anvaya.sh"
UPSTREAM_BASE = "hermes-agent (forked headless core)"

USER_AGENT = "Lark-Agent/1.0 (Anvaya.sh)"
APP_TITLE = "Lark"
HOME_DIR_NAME = ".lark"
LEGACY_HOME_DIR_NAME = ".hermes"
HOME_ENV_VAR = "LARK_HOME"
LEGACY_HOME_ENV_VAR = "HERMES_HOME"


def get_identity_dict() -> dict[str, str]:
    """Return structured identity metadata for API status & prompt builders."""
    return {
        "agent_name": AGENT_NAME,
        "institute_name": INSTITUTE_NAME,
        "product_tagline": PRODUCT_TAGLINE,
        "upstream_base": UPSTREAM_BASE,
        "user_agent": USER_AGENT,
        "home_dir_name": HOME_DIR_NAME,
        "home_env_var": HOME_ENV_VAR,
    }
