"""Headless non-TUI stub for skin_engine."""

from dataclasses import dataclass, field
from typing import Dict

@dataclass
class HeadlessSkin:
    name: str = "lark-headless"
    colors: Dict[str, str] = field(default_factory=dict)

    def get_color(self, _key: str, default: str = "") -> str:
        return default

_ACTIVE_SKIN = HeadlessSkin()

def get_active_skin() -> HeadlessSkin:
    return _ACTIVE_SKIN

def init_skin_from_config(*_args, **_kwargs) -> HeadlessSkin:
    return _ACTIVE_SKIN
