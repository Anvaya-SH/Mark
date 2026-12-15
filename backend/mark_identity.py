"""Canonical identity constants for Mark by Anvaya.sh."""

from __future__ import annotations

AGENT_NAME = "Mark"
INSTITUTE_NAME = "Anvaya.sh"
PRODUCT_TAGLINE = "Mark — Personal OS Agent by Anvaya.sh"
UPSTREAM_BASE = "mark-agent (forked headless core)"

USER_AGENT = "Mark-Agent/1.0 (Anvaya.sh)"
APP_TITLE = "Mark"
HOME_DIR_NAME = ".mark"
LEGACY_HOME_DIR_NAME = ".mark"
HOME_ENV_VAR = "MARK_HOME"
LEGACY_HOME_ENV_VAR = "MARK_HOME"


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
