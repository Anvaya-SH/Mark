"""Shared helpers for the (removed) bundled web provider plugins."""

from __future__ import annotations

import re
from typing import Any

_HTTP_STATUS_RE = re.compile(r"\b([45]\d{2})\b")
_STATUS_CODE_RE = re.compile(r"(?:status(?:_code)?|code)\D{0,16}([45]\d{2})\b")


def is_origin_http_error(error: Any) -> bool:
    try:
        if error is None or isinstance(error, bool):
            return False
        if isinstance(error, (int, float)):
            return 400 <= int(error) < 600
        text = str(error).lower()
        if "http" in text and _HTTP_STATUS_RE.search(text):
            return True
        return bool(_STATUS_CODE_RE.search(text))
    except Exception:
        return False
