#!/usr/bin/env python3
"""Shared Mark CUA platform dispatcher.

Single entry point consumed by Node over stdin JSON CLI
(``backend/.venv/bin/python backend/mark_cua.py --stdin``), delegating to a
per-OS adapter module exposing ``capabilities() -> dict`` and
``perform(payload: dict) -> dict`` based on the existing host wire format in
``computer_use_bridge.py``.

Contract (v1, limited action set):
- Actions: capabilities, screenshot, ocr_screen, active_window,
  list_windows, list_workspaces, move, click, double_click, type, key, scroll.
  There is deliberately no launch/focus/close/blind action and no shell use.
- Every perform action requires ``payload["hostControlAllowed"] is True``.
- Input actions additionally require a parent-signed ``targetAttestation``
  ({v, action, windowId, pid, nonce, exp, sig}); verified values are then
  forwarded at payload top level (``windowId``/``pid``).
- Unknown platform/action/target fails closed before any adapter call.
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import importlib
import json
import math
import os
import re
import sys
import time
from typing import Any, Dict, Optional, Tuple

PERFORM_ACTIONS: Tuple[str, ...] = (
    "screenshot",
    "ocr_screen",
    "active_window",
    "list_windows",
    "list_workspaces",
    "move",
    "click",
    "double_click",
    "type",
    "key",
    "scroll",
)
UNIFIED_ACTIONS: Tuple[str, ...] = ("capabilities",) + PERFORM_ACTIONS
_PERFORM_SET = frozenset(PERFORM_ACTIONS)
INPUT_ACTIONS = frozenset({"move", "click", "double_click", "type", "key", "scroll"})

PLATFORM_MODULES = {
    "linux": "mark_cua_linux",
    "windows": "mark_cua_windows",
    "macos": "mark_cua_macos",
}

ATTESTATION_SECRET_ENV = "MARK_CUA_ATTESTATION_SECRET"
MAX_ATTESTATION_TTL_SECONDS = 60

HOST_DISABLED_ERROR = (
    "Host computer control is disabled — enable explicit permission in Settings > Computer Use"
)

_SECRET_RE = re.compile(r"[0-9a-fA-F]{64}")
_HEX64_RE = re.compile(r"[0-9a-fA-F]{64}")

_ERROR_STATUS = {
    "HOST_CONTROL_DISABLED": 403,
    "BLIND_NOT_AUTHORIZED": 403,
    "TARGET_ATTESTATION_REQUIRED": 403,
    "TARGET_ATTESTATION_INVALID": 403,
    "TARGET_ATTESTATION_EXPIRED": 403,
    "TARGET_ATTESTATION_MISMATCH": 403,
    "TARGET_ATTESTATION_UNAVAILABLE": 403,
    "TARGET_NOT_FOUND": 404,
    "UNSUPPORTED_ACTION": 400,
    "UNSUPPORTED_MODE": 400,
    "INVALID_PAYLOAD": 400,
    "INVALID_JSON": 400,
    "UNSUPPORTED_HOST": 501,
    "PLATFORM_UNAVAILABLE": 503,
    "PLATFORM_ERROR": 500,
}

__all__ = [
    "PERFORM_ACTIONS",
    "UNIFIED_ACTIONS",
    "INPUT_ACTIONS",
    "PLATFORM_MODULES",
    "ATTESTATION_SECRET_ENV",
    "MAX_ATTESTATION_TTL_SECONDS",
    "capabilities",
    "dispatch",
    "main",
]


def _is_int(value: Any) -> bool:
    return type(value) is int


def _coerce_int(value: Any) -> Optional[int]:
    """Accept ints and integral floats (JSON 10.0 from non-Node callers);
    reject fractional values so adapters never round inconsistently."""
    if type(value) is int:
        return value
    if type(value) is float and math.isfinite(value) and value.is_integer():
        return int(value)
    return None


def _error(
    action: str,
    code: str,
    status: int,
    message: str,
    platform: Optional[str] = None,
) -> Dict[str, Any]:
    result: Dict[str, Any] = {
        "ok": False,
        "action": action,
        "mode": "host",
        "code": code,
        "status": status,
        "error": message,
    }
    if platform:
        result["platform"] = platform
    return result


def _platform_name(sys_platform: Optional[str] = None) -> Optional[str]:
    raw = sys.platform if sys_platform is None else sys_platform
    if raw == "win32":
        return "windows"
    if raw == "darwin":
        return "macos"
    if isinstance(raw, str) and raw.startswith("linux"):
        return "linux"
    return None


def _load_platform(platform: str):
    module = importlib.import_module(PLATFORM_MODULES[platform])
    if not callable(getattr(module, "capabilities", None)) or not callable(
        getattr(module, "perform", None)
    ):
        raise RuntimeError(
            f"platform module {PLATFORM_MODULES[platform]} must expose "
            "callable capabilities() and perform()"
        )
    return module


def _normalize_advertised(raw_actions: Any) -> Optional[set]:
    if not isinstance(raw_actions, (list, tuple)):
        return None
    advertised = set()
    for item in raw_actions:
        if not isinstance(item, str):
            return None
        advertised.add(item.strip().lower())
    return advertised


def _platform_capabilities(module, platform: str, action: str):
    """Return (caps, error_result). Exactly one of the pair is not None."""
    try:
        caps = module.capabilities()
    except Exception as exc:
        return None, _error(
            action, "PLATFORM_UNAVAILABLE", 503,
            f"platform capabilities failed: {exc}", platform,
        )
    if not isinstance(caps, dict):
        return None, _error(
            action, "PLATFORM_UNAVAILABLE", 503,
            "platform capabilities returned a non-object result", platform,
        )
    if caps.get("ok") is False or caps.get("available") is False:
        message = caps.get("error") or caps.get("detail") or "platform unavailable"
        return None, _error(
            action, "PLATFORM_UNAVAILABLE", 503, str(message), platform,
        )
    if _normalize_advertised(caps.get("actions")) is None:
        return None, _error(
            action, "PLATFORM_UNAVAILABLE", 503,
            "platform capabilities missing actions list", platform,
        )
    return caps, None


def capabilities() -> Dict[str, Any]:
    """Read-only platform capabilities; no input, capture, or spawn."""
    platform = _platform_name()
    if platform is None:
        return _error(
            "capabilities", "UNSUPPORTED_HOST", 501,
            f"unsupported host platform: {sys.platform}",
        )
    try:
        module = _load_platform(platform)
    except Exception as exc:
        return _error(
            "capabilities", "PLATFORM_UNAVAILABLE", 503,
            f"platform adapter unavailable: {exc}", platform,
        )
    caps, err = _platform_capabilities(module, platform, "capabilities")
    if err is not None:
        return err
    advertised = _normalize_advertised(caps.get("actions")) or set()
    result = {
        key: value
        for key, value in caps.items()
        if key not in ("ok", "action", "mode", "platform", "actions", "code", "status", "error")
    }
    result.update({
        "ok": True,
        "action": "capabilities",
        "mode": "host",
        "platform": platform,
        "actions": ["capabilities"] + [a for a in PERFORM_ACTIONS if a in advertised],
    })
    return result


def _canonical_attestation_bytes(signed: Dict[str, Any]) -> bytes:
    """Canonical attestation bytes mirroring the Node signer exactly:
    compact JSON (sorted keys), every char <= 0x7F kept literal (including
    DEL), other BMP chars as unicode escapes, astral chars as surrogate pairs."""
    raw = json.dumps(signed, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    out = []
    for ch in raw:
        code = ord(ch)
        if code <= 0x7F:
            out.append(ch)
        elif code <= 0xFFFF:
            out.append("\\u%04x" % code)
        else:
            v = code - 0x10000
            out.append("\\u%04x\\u%04x" % (0xD800 + (v >> 10), 0xDC00 + (v & 0x3FF)))
    return "".join(out).encode("ascii")


def _attestation_secret() -> Optional[bytes]:
    raw = os.environ.get(ATTESTATION_SECRET_ENV) or ""
    if _SECRET_RE.fullmatch(raw) is None:
        return None
    # Per parent contract: the hex string itself, UTF-8 encoded, is the key.
    return raw.encode("utf-8")


def _verify_attestation(payload: Dict[str, Any], action: str):
    """Verify targetAttestation. Returns (clean_attestation, code, status, msg)."""
    att = payload.get("targetAttestation")
    if att is None:
        return None, "TARGET_ATTESTATION_REQUIRED", 403, (
            "targetAttestation is required for input actions"
        )
    if not isinstance(att, dict):
        return None, "TARGET_ATTESTATION_INVALID", 403, (
            "targetAttestation must be an object"
        )
    v = att.get("v")
    signed_action = att.get("action")
    window_id = att.get("windowId")
    pid = att.get("pid")
    nonce = att.get("nonce")
    exp = att.get("exp")
    sig = att.get("sig")
    if (
        type(v) is not int or v != 1
        or not isinstance(signed_action, str)
        or not isinstance(window_id, str)
        or not window_id.strip()
        or window_id != window_id.strip()
        or any(ch in window_id for ch in ("\x00", "\n", "\r"))
        or not _is_int(pid) or pid <= 0
        or not isinstance(nonce, str) or not nonce.strip()
        or not _is_int(exp)
        or not isinstance(sig, str) or _HEX64_RE.fullmatch(sig) is None
    ):
        return None, "TARGET_ATTESTATION_INVALID", 403, (
            "targetAttestation fields are invalid"
        )
    if signed_action != action:
        return None, "TARGET_ATTESTATION_MISMATCH", 403, (
            "targetAttestation action does not match request action"
        )
    now = int(time.time())
    if exp <= now:
        return None, "TARGET_ATTESTATION_EXPIRED", 403, (
            "targetAttestation has expired"
        )
    if exp - now > MAX_ATTESTATION_TTL_SECONDS:
        return None, "TARGET_ATTESTATION_INVALID", 403, (
            "targetAttestation expiry is too far in the future"
        )
    secret = _attestation_secret()
    if secret is None:
        return None, "TARGET_ATTESTATION_UNAVAILABLE", 403, (
            "target attestation secret is unavailable"
        )
    signed = {
        "v": v,
        "action": signed_action,
        "windowId": window_id,
        "pid": pid,
        "nonce": nonce,
        "exp": exp,
    }
    message = _canonical_attestation_bytes(signed)
    expected = hmac.new(secret, message, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(sig.lower(), expected):
        return None, "TARGET_ATTESTATION_INVALID", 403, (
            "targetAttestation signature is invalid"
        )
    clean = dict(signed)
    clean["sig"] = expected
    return clean, None, None, None


def _validate_region(payload: Dict[str, Any]) -> Optional[str]:
    region = payload.get("region")
    if region is None:
        return None
    if not isinstance(region, dict):
        return "region must be an object"
    for key in ("x", "y", "width", "height"):
        if key in region and _coerce_int(region[key]) is None:
            return f"region.{key} must be an integer"
    for key in ("width", "height"):
        if key in region and _coerce_int(region[key]) <= 0:
            return f"region.{key} must be positive"
    return None


def _validate_action_payload(action: str, payload: Dict[str, Any]) -> Optional[str]:
    if action == "move":
        if _coerce_int(payload.get("x")) is None or _coerce_int(payload.get("y")) is None:
            return "x and y integer coordinates are required"
    elif action in ("click", "double_click"):
        has_x = "x" in payload and payload.get("x") is not None
        has_y = "y" in payload and payload.get("y") is not None
        if has_x != has_y:
            return "x and y must be supplied together"
        if has_x and (_coerce_int(payload.get("x")) is None or _coerce_int(payload.get("y")) is None):
            return "x and y must be integers"
        button = payload.get("button")
        if button is not None and (
            not isinstance(button, str) or button.strip().lower() not in ("left", "right", "middle")
        ):
            return "button must be left, right, or middle"
    elif action == "type":
        text = payload.get("text")
        if not isinstance(text, str) or not text or "\x00" in text:
            return "text must be a non-empty string"
    elif action == "key":
        key = payload.get("key")
        if (
            not isinstance(key, str) or not key.strip()
            or any(ch in key for ch in ("\x00", "\n", "\r"))
        ):
            return "key must be a non-empty string"
    elif action == "scroll":
        for field in ("dx", "dy", "deltaY"):
            if field in payload and payload.get(field) is not None and _coerce_int(payload.get(field)) is None:
                return f"{field} must be an integer"
        has_x = "x" in payload and payload.get("x") is not None
        has_y = "y" in payload and payload.get("y") is not None
        if has_x != has_y:
            return "x and y must be supplied together for scroll"
        if has_x and (_coerce_int(payload.get("x")) is None or _coerce_int(payload.get("y")) is None):
            return "x and y must be integers"
    elif action in ("screenshot", "ocr_screen"):
        err = _validate_region(payload)
        if err:
            return err
        if action == "ocr_screen":
            for field in ("query", "text"):
                value = payload.get(field)
                if value is not None and not isinstance(value, str):
                    return f"{field} must be a string"
    return None


def _normalize_result(raw: Any, action: str, platform: str) -> Dict[str, Any]:
    if not isinstance(raw, dict):
        return _error(action, "PLATFORM_ERROR", 500, "platform returned a non-object result", platform)
    result = dict(raw)
    ok = result.get("ok") is True
    result["ok"] = ok
    result["action"] = action
    result["mode"] = "host"
    result["platform"] = platform
    if ok:
        result.pop("code", None)
        result.pop("status", None)
        result.pop("error", None)
        return result
    code = result.get("code")
    if not isinstance(code, str) or not code:
        code = "PLATFORM_ERROR"
        result["code"] = code
    if not _is_int(result.get("status")):
        result["status"] = _ERROR_STATUS.get(code, 500)
    if not isinstance(result.get("error"), str) or not result.get("error"):
        result["error"] = "platform action failed"
    return result


def dispatch(payload: Any) -> Dict[str, Any]:
    """Run one unified CUA request through gates to the platform adapter."""
    if not isinstance(payload, dict):
        return _error("", "INVALID_PAYLOAD", 400, "payload must be a JSON object")
    raw_action = payload.get("action")
    action = raw_action.strip().lower() if isinstance(raw_action, str) else ""
    if not action:
        return _error("", "INVALID_PAYLOAD", 400, "action is required")
    if action == "capabilities":
        return capabilities()
    if action not in _PERFORM_SET:
        return _error(action, "UNSUPPORTED_ACTION", 400, f"unsupported action: {action}")

    platform = _platform_name()

    mode = payload.get("mode")
    if mode != "host":
        return _error(
            action, "UNSUPPORTED_MODE", 400,
            f"mode {mode!r} should be handled by Node Micro-VM/CDP supervisor",
            platform,
        )
    if payload.get("hostControlAllowed") is not True:
        return _error(action, "HOST_CONTROL_DISABLED", 403, HOST_DISABLED_ERROR, platform)

    attestation = None
    if action in INPUT_ACTIONS:
        attestation, code, status, message = _verify_attestation(payload, action)
        if code is not None:
            return _error(action, code, status or 403, message or "target attestation invalid", platform)

    validation_error = _validate_action_payload(action, payload)
    if validation_error:
        return _error(action, "INVALID_PAYLOAD", 400, validation_error, platform)

    if platform is None:
        return _error(action, "UNSUPPORTED_HOST", 501, f"unsupported host platform: {sys.platform}")
    try:
        module = _load_platform(platform)
    except Exception as exc:
        return _error(
            action, "PLATFORM_UNAVAILABLE", 503,
            f"platform adapter unavailable: {exc}", platform,
        )

    caps, err = _platform_capabilities(module, platform, action)
    if err is not None:
        return err
    advertised = _normalize_advertised(caps.get("actions")) or set()
    if action not in advertised:
        return _error(
            action, "UNSUPPORTED_ACTION", 400,
            f"platform {platform} does not advertise action: {action}", platform,
        )

    forwarded = dict(payload)
    forwarded["action"] = action
    forwarded["mode"] = "host"
    # Unverified top-level identity is never forwarded; attested identity is.
    forwarded.pop("windowId", None)
    forwarded.pop("pid", None)
    if action == "scroll" and "dy" not in forwarded and "deltaY" in forwarded:
        forwarded["dy"] = forwarded["deltaY"]
    for field in ("x", "y", "dx", "dy"):
        if field in forwarded and forwarded.get(field) is not None:
            coerced = _coerce_int(forwarded[field])
            if coerced is not None:
                forwarded[field] = coerced
    if isinstance(forwarded.get("region"), dict):
        region = dict(forwarded["region"])
        for key in ("x", "y", "width", "height"):
            if key in region:
                coerced = _coerce_int(region[key])
                if coerced is not None:
                    region[key] = coerced
        forwarded["region"] = region
    if action in ("click", "double_click"):
        forwarded["button"] = str(forwarded.get("button") or "left").strip().lower()
    if attestation is not None:
        forwarded["targetAttestation"] = dict(attestation)
        forwarded["windowId"] = attestation["windowId"]
        forwarded["pid"] = attestation["pid"]
    else:
        forwarded.pop("targetAttestation", None)

    try:
        raw_result = module.perform(forwarded)
    except Exception as exc:
        return _error(action, "PLATFORM_ERROR", 500, f"platform perform failed: {exc}", platform)
    return _normalize_result(raw_result, action, platform)


def main(argv: Optional[list] = None) -> int:
    parser = argparse.ArgumentParser(description="Mark shared CUA platform dispatcher")
    parser.add_argument("--check", action="store_true", help="Print platform capabilities and exit 0")
    parser.add_argument("--stdin", action="store_true", help="Read one JSON payload from stdin")
    args = parser.parse_args(argv)

    if args.check:
        print(json.dumps(capabilities(), separators=(",", ":")))
        return 0

    # Node writes UTF-8 bytes; decode explicitly so locale stdin encodings
    # (e.g. cp1252 on Windows) can never mangle unicode payloads.
    stream_buffer = getattr(sys.stdin, "buffer", None)
    if stream_buffer is not None:
        try:
            raw = stream_buffer.read().decode("utf-8")
        except UnicodeDecodeError as exc:
            print(json.dumps(_error("", "INVALID_JSON", 400, f"Invalid JSON: {exc}"), separators=(",", ":")))
            return 1
    else:
        raw = sys.stdin.read()
    if raw is None or not raw.strip():
        payload: Any = {}
    else:
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError as exc:
            print(json.dumps(_error("", "INVALID_JSON", 400, f"Invalid JSON: {exc}"), separators=(",", ":")))
            return 1
    print(json.dumps(dispatch(payload), separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())