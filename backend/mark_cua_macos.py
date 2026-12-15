#!/usr/bin/env python3
"""Mark macOS native Computer Use adapter (CGEvent / Quartz / AX / AppKit).

Dispatcher-facing API (one of the per-platform host adapters):

    capabilities() -> {"ok": True, "platform": "macos",
                       "actions": [...], "tools": {...}}
    perform(payload: dict) -> {"ok": bool, "error"?: str, "data"?: ...,
                               "imageBase64"?: str, "width"?: int, "height"?: int}

capabilities() is pure: permission *preflight* probes and read-only
display/tool enumeration only -- no capture, no window-title enumeration,
no input, and nothing that can prompt the user.

perform() mirrors the Linux host bridge (backend/computer_use_bridge.py)
gate: hostControlAllowed must be exactly True, else the bridge HOST_CONTROL_DISABLED
error is returned. Actions (the complete dispatcher list; anything else is
refused):

    capabilities  screenshot  ocr_screen  active_window  list_windows
    list_workspaces (recognized, but macOS Spaces has no public API -> error)
    move  click  double_click  type  key  scroll

Mutating actions (move/click/double_click/type/key/scroll) additionally
require the dispatcher's Node-signed payload.targetAttestation
(windowId string, pid int; also copied to top-level windowId/pid by the
dispatcher). Signature verification is the dispatcher's job -- this adapter
holds no secrets and invents no configuration. Before any OS input it
rechecks that exact target against live OS state and fails closed unless:

  * the attested window exists on-screen (normal layer), owned by the
    attested pid, and any top-level windowId/pid copies agree with it;
  * that window is the frontmost window, its app is frontmost, and the
    OS-reported AX focused window is exactly it (missing focused-window
    identity fails closed);
  * no overlay window (menu/palette/notification, layer above normal)
    covers the target point -- or precedes the window at all for
    type/key -- so events cannot land on an overlay instead;
  * Accessibility is trusted (preflight only -- never prompted for), and
    display geometry is available;
  * the point (click/move/scroll) lies inside the attested window and on
    a display; for scroll without a point the window centre is used;
  * system shortcuts (Cmd+Q/Tab/Space, Cmd+Shift+screenshot keys,
    Ctrl+Cmd+Q, Alt+Cmd+Esc, Ctrl+arrows, ...) and control characters in
    typed text are refused before any event is posted.
Key/button presses are released in a finally path so an interrupted
press cannot leave a key or mouse button stuck down.

No input is ever posted globally/unguarded, and no payload field can turn
into a shell command: the only subprocesses are fixed-argv
screencapture/tesseract binaries (never shell=True, payload values are
validated integers written to a temp file, secrets never in argv).

Permissions are detected without requesting them in the background:
Accessibility via AXIsProcessTrustedWithOptions with prompt=False,
Screen Recording via CGPreflightScreenCaptureAccess. We never call
CGRequestScreenCaptureAccess, tccutil, or any prompt-raising API.

Coordinates are logical points in CG global display space (origin at the
top-left of the main display, y down) -- the space CGEvent and
CGWindowList both use. On Retina, screenshot PNGs are pixels
(points x backingScaleFactor); screenshots report width/height in pixels
plus data.scaleFactor and the logical region actually captured. Input
events take points, so no scaling is applied (or needed) for input.

Dependencies (macOS only, imported lazily; this module imports cleanly on
Linux): pyobjc-framework-Quartz (CGEvent/CGWindowList/displays/ImageIO),
pyobjc-framework-Cocoa (AppKit: frontmost app, running-app bundle ids),
pyobjc-framework-ApplicationServices (AX trust and focused-window probes).
Verified on PyPI: pyobjc-framework-* 13.1 requires Python >=3.11 and ships
cp314 macos wheels. Setup on macOS (Python 3.14 venv):
  python3.14 -m pip install "pyobjc-framework-Quartz>=13.1" "pyobjc-framework-Cocoa>=13.1" "pyobjc-framework-ApplicationServices>=13.1"
Optional system tools: /usr/sbin/screencapture (capture fallback; its -R
region is given in logical CG points, not Retina pixels), tesseract
(ocr_screen only, and only listed in capabilities when present).

The native backend is injectable (MacOSAdapter(backend=...)) so tests run
on Linux with a fake backend -- no real capture or input anywhere in tests.
"""

from __future__ import annotations

import base64
import csv
import io
import math
import shutil
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

__all__ = ["capabilities", "perform", "MacOSAdapter"]

HOST_PERMISSION_ERROR = (
    "Host computer control is disabled — enable explicit permission in Settings > Computer Use"
)

_KNOWN_ACTIONS = {
    "capabilities", "screenshot", "ocr_screen", "active_window",
    "list_windows", "list_workspaces", "move", "click", "double_click",
    "type", "key", "scroll",
}
_SUPPORTED_ACTIONS = [
    "capabilities", "screenshot", "ocr_screen", "active_window",
    "list_windows", "move", "click", "double_click", "type", "key", "scroll",
]

_MAX_TEXT_CHARS = 50000
_MAX_SCROLL = 10000
_MAX_CLICK_COUNT = 4

_LETTER_KEYCODES = {
    "a": 0, "b": 11, "c": 8, "d": 2, "e": 14, "f": 3, "g": 5, "h": 4,
    "i": 34, "j": 38, "k": 40, "l": 37, "m": 46, "n": 45, "o": 31,
    "p": 35, "q": 12, "r": 15, "s": 1, "t": 17, "u": 32, "v": 9,
    "w": 13, "x": 7, "y": 16, "z": 6,
}
_DIGIT_KEYCODES = {
    "1": 18, "2": 19, "3": 20, "4": 21, "5": 22, "6": 23, "7": 26,
    "8": 28, "9": 25, "0": 29,
}
_BACKTICK = chr(96)
_BASE_SYMBOL_KEYCODES = {
    "-": 27, "=": 24, "[": 33, "]": 30, "\\": 42, ";": 41, "'": 39,
    ",": 43, ".": 47, "/": 44, _BACKTICK: 50,
}
_NAMED_KEYCODES = {
    "enter": 36, "return": 36, "esc": 53, "escape": 53, "tab": 48,
    "space": 49, "backspace": 51, "delete": 117, "forwarddelete": 117,
    "up": 126, "down": 125, "left": 123, "right": 124, "home": 115,
    "end": 119, "pageup": 116, "pagedown": 121,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
    "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
}
KEYCODES: Dict[str, int] = {}
KEYCODES.update(_LETTER_KEYCODES)
KEYCODES.update(_DIGIT_KEYCODES)
KEYCODES.update(_NAMED_KEYCODES)

_MODIFIER_ALIASES = {
    "ctrl": "ctrl", "control": "ctrl", "alt": "alt", "option": "alt",
    "shift": "shift", "cmd": "cmd", "command": "cmd", "meta": "cmd",
    "super": "cmd", "win": "cmd", "windows": "cmd",
}

_KEY_ALIASES = {"return": "enter", "escape": "esc", "forwarddelete": "delete"}

# Global/system shortcuts that must never be synthesized, whatever the
# attested target: (frozenset(modifiers), canonical main key).
_SYSTEM_SHORTCUTS = {
    (frozenset({"cmd"}), "q"),
    (frozenset({"cmd"}), "tab"),
    (frozenset({"cmd"}), "space"),
    (frozenset({"cmd", "shift"}), "q"),
    (frozenset({"cmd", "shift"}), "3"),
    (frozenset({"cmd", "shift"}), "4"),
    (frozenset({"cmd", "shift"}), "5"),
    (frozenset({"cmd", "shift"}), "6"),
    (frozenset({"alt", "cmd"}), "esc"),
    (frozenset({"ctrl", "cmd"}), "q"),
    (frozenset({"ctrl", "cmd"}), "space"),
    (frozenset({"ctrl", "cmd"}), "f"),
    (frozenset({"ctrl"}), "up"),
    (frozenset({"ctrl"}), "down"),
    (frozenset({"ctrl"}), "left"),
    (frozenset({"ctrl"}), "right"),
    (frozenset({"ctrl", "cmd"}), "up"),
    (frozenset({"ctrl", "cmd"}), "down"),
    (frozenset({"ctrl", "cmd"}), "left"),
    (frozenset({"ctrl", "cmd"}), "right"),
}

_SHIFTED_CHARS = {
    "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7",
    "*": "8", "(": "9", ")": "0", "_": "-", "+": "=", "{": "[", "}": "]",
    "|": "\\", ":": ";", '"': "'", "<": ",", ">": ".", "?": "/", "~": _BACKTICK,
}


def _build_char_keycodes() -> Dict[str, Tuple[int, bool]]:
    """char -> (virtual keycode, needs Shift) for the US layout."""
    out: Dict[str, Tuple[int, bool]] = {}
    for ch, code in _LETTER_KEYCODES.items():
        out[ch] = (code, False)
        out[ch.upper()] = (code, True)
    for ch, code in _DIGIT_KEYCODES.items():
        out[ch] = (code, False)
    for ch, code in _BASE_SYMBOL_KEYCODES.items():
        out[ch] = (code, False)
    for ch, base in _SHIFTED_CHARS.items():
        base_code = _DIGIT_KEYCODES.get(base, _BASE_SYMBOL_KEYCODES.get(base))
        if base_code is not None:
            out[ch] = (base_code, True)
    out[" "] = (49, False)
    out["\n"] = (36, False)
    out["\r"] = (36, False)
    out["\t"] = (48, False)
    out["\b"] = (51, False)
    return out


CHAR_KEYCODES = _build_char_keycodes()


def _err(message: str) -> Dict[str, Any]:
    return {"ok": False, "error": message}


def _as_float(value: Any) -> Optional[float]:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        out = float(value)
    elif isinstance(value, str):
        try:
            out = float(value.strip())
        except ValueError:
            return None
    else:
        return None
    return out if math.isfinite(out) else None


def _as_int_id(value: Any) -> Optional[int]:
    """Window ids / pids: accept int or decimal string; reject bool/float."""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, str) and value.strip().lstrip("-").isdigit():
        return int(value.strip())
    return None


def _num_out(value: float) -> Any:
    return int(value) if float(value).is_integer() else value


def _parse_png_dimensions(data: bytes) -> Tuple[Optional[int], Optional[int]]:
    if len(data) >= 24 and data[:8] == b"\x89PNG\r\n\x1a\n" and data[12:16] == b"IHDR":
        w, h = struct.unpack(">II", data[16:24])
        return int(w), int(h)
    return None, None


def _parse_key_spec(raw: str) -> Tuple[Optional[str], Tuple[str, ...], Optional[str]]:
    """Parse a bridge-style key spec. Returns (main_key, modifiers, error)."""
    parts = [p.strip().lower() for p in raw.split("+") if p.strip()]
    if not parts:
        return None, (), "key is required"
    modifiers: List[str] = []
    for part in parts[:-1]:
        mapped = _MODIFIER_ALIASES.get(part)
        if mapped is None:
            return None, (), "unknown modifier '" + part + "' in key '" + raw + "'"
        if mapped not in modifiers:
            modifiers.append(mapped)
    main = parts[-1].replace("-", "").replace("_", "").replace(" ", "")
    if main not in KEYCODES:
        return None, (), "unknown key '" + parts[-1] + "'"
    main = _KEY_ALIASES.get(main, main)
    if (frozenset(modifiers), main) in _SYSTEM_SHORTCUTS:
        return None, (), "system shortcut blocked: " + raw
    return main, tuple(modifiers), None


def _norm_displays(raw: Any) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for d in raw or []:
        if not isinstance(d, dict):
            continue
        x = _as_float(d.get("x"))
        y = _as_float(d.get("y"))
        w = _as_float(d.get("width"))
        h = _as_float(d.get("height"))
        if None in (x, y, w, h) or (w or 0) <= 0 or (h or 0) <= 0:
            continue
        scale = _as_float(d.get("scaleFactor"))
        out.append({
            "id": _as_int_id(d.get("id")),
            "x": x, "y": y, "width": w, "height": h,
            "scaleFactor": scale if scale and scale > 0 else 1.0,
            "main": d.get("main") is True,
        })
    return out


def _norm_windows(raw: Any) -> List[Dict[str, Any]]:
    """Normalize backend windows to the adapter wire shape (z-order kept)."""
    out: List[Dict[str, Any]] = []
    for win in raw or []:
        if not isinstance(win, dict):
            continue
        wid = _as_int_id(win.get("windowId"))
        pid = _as_int_id(win.get("pid"))
        bounds = win.get("bounds") if isinstance(win.get("bounds"), dict) else {}
        x = _as_float(win.get("x", bounds.get("x")))
        y = _as_float(win.get("y", bounds.get("y")))
        w = _as_float(win.get("width", bounds.get("width")))
        h = _as_float(win.get("height", bounds.get("height")))
        if wid is None or pid is None or None in (x, y, w, h):
            continue
        layer = _as_int_id(win.get("layer"))
        out.append({
            "windowId": str(wid),
            "pid": pid,
            "title": str(win.get("title") or ""),
            "appName": str(win.get("appName") or ""),
            "bundleId": str(win.get("bundleId") or ""),
            "x": x, "y": y, "width": w, "height": h,
            "bounds": {"x": x, "y": y, "width": w, "height": h},
            "layer": layer if layer is not None else 0,
            "isOnScreen": win.get("isOnScreen") is not False,
        })
    return out


def _normal_windows(windows: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    return [w for w in windows if w["layer"] == 0 and w["isOnScreen"]]


def _point_in_rect(px: float, py: float, rect: Dict[str, Any]) -> bool:
    return (rect["x"] <= px < rect["x"] + rect["width"]
            and rect["y"] <= py < rect["y"] + rect["height"])


def _window_wire(win: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "windowId": win["windowId"],
        "pid": win["pid"],
        "title": win["title"],
        "appName": win["appName"],
        "bundleId": win["bundleId"],
        "layer": win["layer"],
        "x": _num_out(win["x"]), "y": _num_out(win["y"]),
        "width": _num_out(win["width"]), "height": _num_out(win["height"]),
        "bounds": {
            "x": _num_out(win["bounds"]["x"]), "y": _num_out(win["bounds"]["y"]),
            "width": _num_out(win["bounds"]["width"]),
            "height": _num_out(win["bounds"]["height"]),
        },
    }


def _screencapture_region_arg(rect: Dict[str, float]) -> str:
    """screencapture -R argument in logical CG points (top-left origin).

    screencapture interprets -R in the same logical-point space as
    CGWindowList/CGRect -- NOT Retina pixels. Multiplying by
    backingScaleFactor would capture the wrong (double-size) area.
    """
    return "%d,%d,%d,%d" % (
        int(round(rect["x"])), int(round(rect["y"])),
        max(1, int(round(rect["width"]))), max(1, int(round(rect["height"]))))


class MacOSAdapter:
    """Gating + geometry + attestation recheck over an injectable backend.

    The backend is the only part that touches macOS APIs:
      is_available() -> bool
      tools() -> dict (quartz/appkit/screencapture/tesseract/accessibility/
                       screenRecording/displays/platform)
      accessibility_trusted() -> bool | None
      screen_recording_granted() -> bool | None
      snapshot() -> {frontmostPid, focusedWindowId, windows, displays}
                    windows front-to-back, each {windowId, pid, title,
                    appName, bundleId, x, y, width, height, layer, isOnScreen}
                    in logical points, top-left origin
      capture_png(rect, display, region_requested) -> bytes (PNG pixels)
      ocr_tsv(png_bytes) -> str
      move_pointer(x, y); click(x, y, button, count); type_text(text)
      press_key(main_key, modifiers); scroll_at(x, y, dx, dy)  (dy > 0 = down)
    """

    def __init__(self, backend: Any = None) -> None:
        self._backend = backend if backend is not None else _MacOSBackend()

    def _backend_tools(self) -> Dict[str, Any]:
        try:
            tools = self._backend.tools() or {}
        except Exception as exc:
            tools = {"error": str(exc)}
        tools = dict(tools)
        tools.setdefault("platform", sys.platform)
        tools.setdefault("screencapture", None)
        tools.setdefault("tesseract", None)
        tools.setdefault("quartz", False)
        tools.setdefault("appkit", False)
        tools.setdefault("applicationServices", False)
        tools.setdefault("accessibility", None)
        tools.setdefault("screenRecording", None)
        tools.setdefault("displays", [])
        return tools

    def capabilities(self) -> Dict[str, Any]:
        # Pure: tools() is preflight/display enumeration only. The action
        # list is computed from the actual modules and permission states,
        # so unsupported features (Spaces, OCR without tesseract, capture
        # without Screen Recording, input without Accessibility, anything
        # without Quartz) are never advertised.
        tools = self._backend_tools()
        try:
            available = bool(self._backend.is_available())
        except Exception:
            available = False
        if not tools.get("quartz"):
            available = False
        tools["available"] = available
        actions = ["capabilities"]
        if available:
            screen_recording = tools.get("screenRecording") is True
            accessibility = tools.get("accessibility") is True
            for action in _SUPPORTED_ACTIONS[1:]:
                if action == "screenshot":
                    if screen_recording:
                        actions.append(action)
                elif action == "ocr_screen":
                    if screen_recording and tools.get("tesseract"):
                        actions.append(action)
                elif action in ("active_window", "list_windows"):
                    actions.append(action)
                elif accessibility:
                    actions.append(action)
        return {"ok": True, "platform": "macos", "actions": actions, "tools": tools}

    def perform(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        try:
            return self._perform(payload)
        except Exception as exc:
            return _err(f"backend error: {exc}")

    def _perform(self, payload: Any) -> Dict[str, Any]:
        if not isinstance(payload, dict):
            return _err("payload must be an object")
        action = str(payload.get("action") or "").strip().lower()
        if not action:
            return _err("action is required")
        if payload.get("hostControlAllowed") is not True:
            return _err(HOST_PERMISSION_ERROR)
        if action == "capabilities":
            return self.capabilities()
        if action not in _KNOWN_ACTIONS:
            return _err(f"Unknown host action: {action}")
        if action == "list_workspaces":
            return _err(
                "list_workspaces is not supported on macOS: Spaces has no "
                "public API (no arbitrary window/workspace automation)")
        if not self._backend.is_available():
            return _err(
                "macOS native backend unavailable on this host "
                f"(platform={sys.platform}); Quartz/AppKit required")
        if not self._backend_tools().get("quartz"):
            return _err(
                "Quartz module unavailable on this host; refusing action "
                "(install pyobjc-framework-Quartz, see module docstring)")
        if action == "screenshot":
            return self._screenshot(payload)
        if action == "ocr_screen":
            return self._ocr_screen(payload)
        if action in ("active_window", "list_windows"):
            return self._list_windows(active_only=(action == "active_window"))
        return self._mutating(payload, action)

    def _snapshot(self) -> Dict[str, Any]:
        snap = self._backend.snapshot() or {}
        focused = snap.get("focusedWindowId")
        focused_id = _as_int_id(focused)
        return {
            "frontmostPid": _as_int_id(snap.get("frontmostPid")),
            "focusedWindowId": str(focused_id) if focused_id is not None else None,
            "windows": _norm_windows(snap.get("windows")),
            "displays": _norm_displays(snap.get("displays")),
        }

    def _require_screen_recording(self) -> Optional[Dict[str, Any]]:
        granted = self._backend.screen_recording_granted()
        if granted is True:
            return None
        if granted is False:
            return _err(
                "Screen Recording permission is not granted for the Mark "
                "backend process — enable it in System Settings > Privacy & "
                "Security > Screen Recording (no prompt was shown)")
        return _err(
            "Screen Recording permission status is unknown on this macOS "
            "version; refusing to capture")

    def _pick_display(self, displays: List[Dict[str, Any]],
                      region: Optional[Dict[str, float]]) -> Optional[Dict[str, Any]]:
        if not displays:
            return None
        if region is None:
            for d in displays:
                if d["main"]:
                    return d
            return displays[0]
        cx = region["x"] + region["width"] / 2.0
        cy = region["y"] + region["height"] / 2.0
        for d in displays:
            if _point_in_rect(cx, cy, d):
                return d
        best, best_area = None, 0.0
        for d in displays:
            ox = max(0.0, min(region["x"] + region["width"], d["x"] + d["width"])
                     - max(region["x"], d["x"]))
            oy = max(0.0, min(region["y"] + region["height"], d["y"] + d["height"])
                     - max(region["y"], d["y"]))
            if ox * oy > best_area:
                best, best_area = d, ox * oy
        return best if best_area > 0 else None

    def _parse_region(self, raw: Any) -> Any:
        if raw is None:
            return None
        values: Any = None
        if isinstance(raw, dict):
            values = [raw.get("x"), raw.get("y"), raw.get("width"), raw.get("height")]
        elif isinstance(raw, (list, tuple)) and len(raw) == 4:
            values = list(raw)
        if values is None:
            return _err("region must be {x, y, width, height} or [x, y, width, height]")
        nums = [_as_float(v) for v in values]
        if any(v is None for v in nums):
            return _err("region x/y/width/height must be finite numbers")
        x, y, w, h = nums
        if w <= 0 or h <= 0:
            return _err("region width and height must be positive")
        return {"x": x, "y": y, "width": w, "height": h}

    def _capture(self, payload: Dict[str, Any]) -> Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]]]:
        perm_error = self._require_screen_recording()
        if perm_error:
            return None, perm_error
        region = self._parse_region(payload.get("region"))
        if isinstance(region, dict) and "ok" in region:
            return None, region
        snap = self._snapshot()
        display = self._pick_display(snap["displays"], region)
        if display is None:
            return None, _err("capture region is outside all displays (or no displays found)")
        if region is not None:
            nx = max(region["x"], display["x"])
            ny = max(region["y"], display["y"])
            nw = min(region["x"] + region["width"], display["x"] + display["width"]) - nx
            nh = min(region["y"] + region["height"], display["y"] + display["height"]) - ny
            if nw <= 0 or nh <= 0:
                return None, _err("capture region does not intersect any display")
            rect = {"x": nx, "y": ny, "width": nw, "height": nh}
        else:
            rect = {"x": display["x"], "y": display["y"],
                    "width": display["width"], "height": display["height"]}
        data = self._backend.capture_png(rect, display, region is not None)
        if not data:
            return None, _err("screenshot capture returned no data")
        return {"png": data, "display": display, "rect": rect,
                "regionRequested": region is not None}, None

    def _screenshot(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        info, error = self._capture(payload)
        if error:
            return error
        png = info["png"]
        width, height = _parse_png_dimensions(png)
        if width is None:
            return _err("captured screenshot is not a PNG image")
        display, rect = info["display"], info["rect"]
        return {
            "ok": True,
            "imageBase64": base64.b64encode(png).decode("ascii"),
            "width": width,
            "height": height,
            "data": {
                "mimeType": "image/png",
                "bytes": len(png),
                "displayId": display["id"],
                "scaleFactor": display["scaleFactor"],
                "logicalWidth": _num_out(rect["width"]),
                "logicalHeight": _num_out(rect["height"]),
                "region": {
                    "x": _num_out(rect["x"]), "y": _num_out(rect["y"]),
                    "width": _num_out(rect["width"]),
                    "height": _num_out(rect["height"]),
                },
                "coordinateSystem": "logical-points, top-left origin, y down; "
                                    "width/height are PNG pixels (points x scaleFactor)",
            },
        }

    def _ocr_screen(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        info, error = self._capture(payload)
        if error:
            return error
        try:
            tools = self._backend.tools() or {}
        except Exception:
            tools = {}
        if not tools.get("tesseract"):
            return _err("tesseract OCR binary not found (install tesseract to enable ocr_screen)")
        tsv = self._backend.ocr_tsv(info["png"])
        rect, scale = info["rect"], info["display"]["scaleFactor"] or 1.0
        query = str(payload.get("query") or payload.get("text") or "").strip().lower()
        elements: List[Dict[str, Any]] = []
        reader = csv.DictReader(io.StringIO(tsv or ""), delimiter="\t")
        for row in reader:
            txt = (row.get("text") or "").strip()
            if not txt:
                continue
            try:
                conf = float(row.get("conf") or -1)
                left = float(row.get("left") or 0) / scale + rect["x"]
                top = float(row.get("top") or 0) / scale + rect["y"]
                width = float(row.get("width") or 0) / scale
                height = float(row.get("height") or 0) / scale
            except (TypeError, ValueError):
                continue
            if conf < 25 or width <= 0 or height <= 0:
                continue
            elements.append({
                "text": txt,
                "x": round(left, 2), "y": round(top, 2),
                "width": round(width, 2), "height": round(height, 2),
                "centerX": round(left + width / 2.0, 2),
                "centerY": round(top + height / 2.0, 2),
                "confidence": round(conf, 1),
            })
        matches = ([e for e in elements if query in e["text"].lower()]
                   if query else elements[:120])
        return {"ok": True, "data": {
            "totalTokens": len(elements),
            "matches": matches[:80],
            "textPreview": " ".join(e["text"] for e in elements[:120]),
        }}

    def _list_windows(self, active_only: bool) -> Dict[str, Any]:
        snap = self._snapshot()
        windows = _normal_windows(snap["windows"])
        if active_only:
            if not windows:
                return _err("No active window found")
            return {"ok": True, "data": _window_wire(windows[0])}
        return {"ok": True, "data": {"windows": [_window_wire(w) for w in windows]}}

    def _attested_window(self, payload: Dict[str, Any], action: str,
                         point: Optional[Tuple[float, float]]
                         ) -> Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]]]:
        """Recheck dispatcher attestation against live OS state.

        Returns (window, error). Fails closed on any mismatch; the caller
        must not post input when error is not None.
        """
        att = payload.get("targetAttestation")
        if not isinstance(att, dict):
            return None, _err(
                f"targetAttestation is required for {action}: refusing OS "
                "input without a dispatcher-attested exact target window")
        att_wid = _as_int_id(att.get("windowId"))
        att_pid = _as_int_id(att.get("pid"))
        if att_wid is None or att_pid is None:
            return None, _err(
                "targetAttestation must carry windowId (string) and pid (int)")
        if "windowId" in payload and payload.get("windowId") is not None:
            top_wid = _as_int_id(payload.get("windowId"))
            if top_wid is None or top_wid != att_wid:
                return None, _err(
                    "top-level windowId does not match targetAttestation; "
                    "refusing OS input (stale or mismatched attestation)")
        if "pid" in payload and payload.get("pid") is not None:
            top_pid = _as_int_id(payload.get("pid"))
            if top_pid is None or top_pid != att_pid:
                return None, _err(
                    "top-level pid does not match targetAttestation; "
                    "refusing OS input (stale or mismatched attestation)")
        trusted = self._backend.accessibility_trusted()
        if trusted is False:
            return None, _err(
                "Accessibility permission is not granted for the Mark "
                "backend process — enable it in System Settings > Privacy & "
                "Security > Accessibility (no prompt was shown)")
        if trusted is None:
            return None, _err(
                "Accessibility permission status is unknown on this macOS "
                "version; refusing OS input")
        snap = self._snapshot()
        windows = _normal_windows(snap["windows"])
        match = next((w for w in windows if w["windowId"] == str(att_wid)), None)
        if match is None:
            return None, _err(
                f"attested window {att_wid} was not found on-screen; "
                "refusing OS input (stale attestation)")
        if match["pid"] != att_pid:
            return None, _err(
                "attested pid does not match the window owner pid in the "
                "OS; refusing OS input (stale attestation)")
        if match["width"] <= 0 or match["height"] <= 0:
            return None, _err(
                "attested window has invalid bounds (missing geometry "
                "identity); refusing OS input")
        if not snap["displays"]:
            return None, _err(
                "display geometry unavailable; refusing OS input")
        if snap["frontmostPid"] is None or snap["frontmostPid"] != att_pid:
            return None, _err(
                "attested window's app is not frontmost; refusing OS input")
        if not windows or windows[0]["windowId"] != match["windowId"]:
            return None, _err(
                "attested window is not the frontmost window; refusing OS input")
        if snap["focusedWindowId"] is None:
            return None, _err(
                "OS focused window identity unavailable; refusing OS input")
        if snap["focusedWindowId"] != match["windowId"]:
            return None, _err(
                "attested window does not have OS focus; refusing OS input")
        # Overlay guard: any window ahead of the target in z-order
        # (menus, palettes, notifications -- layer above normal) would
        # receive the event instead of the attested window.
        all_windows = [w for w in snap["windows"] if w["isOnScreen"]]
        target_idx = next(
            (i for i, w in enumerate(all_windows)
             if w["windowId"] == match["windowId"]), len(all_windows))
        preceding = all_windows[:target_idx]
        if action in ("type", "key"):
            if preceding:
                return None, _err(
                    "an overlay window is above the attested window; "
                    "refusing OS input (event could be delivered to the overlay)")
        else:
            overlay_point = point
            if overlay_point is None and action == "scroll":
                overlay_point = (match["x"] + match["width"] / 2.0,
                                 match["y"] + match["height"] / 2.0)
            if overlay_point is not None and any(
                    _point_in_rect(overlay_point[0], overlay_point[1], w)
                    for w in preceding):
                return None, _err(
                    "an overlay window covers the target point; "
                    "refusing OS input (event could be delivered to the overlay)")
        if point is not None:
            px, py = point
            if not _point_in_rect(px, py, match):
                return None, _err(
                    "point is outside the attested window bounds; refusing OS input")
            if not any(_point_in_rect(px, py, d) for d in snap["displays"]):
                return None, _err(
                    "point is outside all displays; refusing OS input")
        return match, None

    def _payload_point(self, payload: Dict[str, Any]) -> Tuple[Optional[Tuple[float, float]], Optional[Dict[str, Any]]]:
        if payload.get("x") is None and payload.get("y") is None:
            return None, None
        x = _as_float(payload.get("x"))
        y = _as_float(payload.get("y"))
        if x is None or y is None:
            return None, _err("x and y coordinates are required and must be finite numbers")
        return (x, y), None

    def _mutating(self, payload: Dict[str, Any], action: str) -> Dict[str, Any]:
        needs_point = action in ("move", "click", "double_click")
        point, perr = self._payload_point(payload)
        if perr:
            return perr
        if needs_point and point is None:
            return _err("x and y coordinates are required")
        window, werr = self._attested_window(
            payload, action, point if (needs_point or action == "scroll") else None)
        if werr:
            return werr
        assert window is not None
        base = {"action": action, "windowId": window["windowId"], "pid": window["pid"]}

        if action == "move":
            assert point is not None
            self._backend.move_pointer(point[0], point[1])
            return {"ok": True, "data": {**base, "x": _num_out(point[0]), "y": _num_out(point[1])}}

        if action in ("click", "double_click"):
            assert point is not None
            button = str(payload.get("button") or "left").strip().lower()
            if button not in ("left", "right", "middle"):
                return _err(f"unsupported button '{button}' (use left, right or middle)")
            count: Optional[int] = None
            raw_count = payload.get("count")
            if raw_count is not None:
                count = _as_int_id(raw_count)
                if count is None or not (1 <= count <= _MAX_CLICK_COUNT):
                    return _err("count must be an integer between 1 and 4")
            if count is None:
                count = 2 if action == "double_click" else 1
            self._backend.click(point[0], point[1], button, count)
            return {"ok": True, "data": {**base, "button": button, "count": count,
                                          "x": _num_out(point[0]), "y": _num_out(point[1])}}

        if action == "type":
            text = payload.get("text")
            if not isinstance(text, str) or not text:
                return _err("text is required")
            if len(text) > _MAX_TEXT_CHARS:
                return _err(f"text exceeds the {_MAX_TEXT_CHARS} character limit")
            if any((ord(ch) < 32 and ch not in "\n\r\t\b") or ord(ch) == 127
                   for ch in text):
                return _err(
                    "text contains control characters; refusing OS input")
            self._backend.type_text(text)
            return {"ok": True, "data": {**base, "length": len(text)}}

        if action == "key":
            raw_key = payload.get("key")
            if not isinstance(raw_key, str) or not raw_key.strip():
                return _err("key is required")
            main, modifiers, kerr = _parse_key_spec(raw_key)
            if kerr or main is None:
                return _err(kerr or "invalid key")
            self._backend.press_key(main, modifiers)
            return {"ok": True, "data": {**base, "key": raw_key}}

        dx = _as_float(payload.get("dx")) if payload.get("dx") is not None else _as_float(payload.get("deltaX"))
        dy = _as_float(payload.get("dy")) if payload.get("dy") is not None else _as_float(payload.get("deltaY"))
        if (payload.get("dx") is not None or payload.get("deltaX") is not None) and dx is None:
            return _err("dx must be a finite number")
        if (payload.get("dy") is not None or payload.get("deltaY") is not None) and dy is None:
            return _err("dy must be a finite number")
        idx = int(round(dx)) if dx is not None else 0
        idy = int(round(dy)) if dy is not None else -3
        if abs(idx) > _MAX_SCROLL or abs(idy) > _MAX_SCROLL:
            return _err("scroll delta exceeds the supported range")
        sx, sy = point if point is not None else (
            window["x"] + window["width"] / 2.0,
            window["y"] + window["height"] / 2.0)
        if point is None and not _point_in_rect(sx, sy, window):
            return _err("attested window has no usable centre for scroll; refusing OS input")
        self._backend.scroll_at(sx, sy, idx, idy)
        return {"ok": True, "data": {**base, "dx": idx, "dy": idy,
                                      "x": _num_out(sx), "y": _num_out(sy)}}


def _is_executable(path: str) -> bool:
    import os
    return os.access(path, os.X_OK)


def _find_tool(name: str, candidates: List[str]) -> Optional[str]:
    found = shutil.which(name)
    if found:
        return found
    for cand in candidates:
        if Path(cand).is_file() and _is_executable(cand):
            return cand
    return None


def _cg_rect(value: Any) -> Tuple[float, float, float, float]:
    """Coerce a pyobjc CGRect (tuple/dict/object shapes) to x, y, w, h."""
    try:
        if isinstance(value, dict):
            return (float(value.get("X", value.get("x", 0))),
                    float(value.get("Y", value.get("y", 0))),
                    float(value.get("Width", value.get("width", 0))),
                    float(value.get("Height", value.get("height", 0))))
        origin, size = value[0], value[1]
        return float(origin[0]), float(origin[1]), float(size[0]), float(size[1])
    except Exception:
        try:
            o, s = value.origin, value.size
            return float(o.x), float(o.y), float(s.width), float(s.height)
        except Exception:
            return 0.0, 0.0, 0.0, 0.0


class _MacOSBackend:
    """Real backend over Quartz/AppKit/ApplicationServices (pyobjc)."""

    def __init__(self) -> None:
        self._quartz: Any = None
        self._appkit: Any = None
        self._appsvc: Any = None
        if sys.platform != "darwin":
            return
        try:
            import Quartz
            self._quartz = Quartz
        except Exception:
            self._quartz = None
        try:
            import AppKit
            self._appkit = AppKit
        except Exception:
            self._appkit = None
        try:
            import ApplicationServices
            self._appsvc = ApplicationServices
        except Exception:
            self._appsvc = None

    def is_available(self) -> bool:
        return sys.platform == "darwin" and self._quartz is not None

    def accessibility_trusted(self) -> Optional[bool]:
        """AXIsProcessTrusted check with prompt explicitly False. Never prompts."""
        if sys.platform != "darwin":
            return None
        svc = self._appsvc
        if svc is not None:
            fn = getattr(svc, "AXIsProcessTrustedWithOptions", None)
            if fn is not None:
                try:
                    return bool(fn({"AXTrustedCheckOptionPrompt": False}))
                except Exception:
                    pass
            fn = getattr(svc, "AXIsProcessTrusted", None)
            if fn is not None:
                try:
                    return bool(fn())
                except Exception:
                    pass
        return None

    def screen_recording_granted(self) -> Optional[bool]:
        """CGPreflightScreenCaptureAccess only. Never requests access."""
        if sys.platform != "darwin" or self._quartz is None:
            return None
        fn = getattr(self._quartz, "CGPreflightScreenCaptureAccess", None)
        if fn is None:
            return None
        try:
            return bool(fn())
        except Exception:
            return None

    def tools(self) -> Dict[str, Any]:
        return {
            "platform": sys.platform,
            "quartz": self._quartz is not None,
            "appkit": self._appkit is not None,
            "applicationServices": self._appsvc is not None,
            "screencapture": _find_tool(
                "screencapture", ["/usr/sbin/screencapture", "/usr/bin/screencapture"]),
            "tesseract": _find_tool(
                "tesseract", ["/opt/homebrew/bin/tesseract", "/usr/local/bin/tesseract"]),
            "accessibility": self.accessibility_trusted(),
            "screenRecording": self.screen_recording_granted(),
            "displays": self._displays() if sys.platform == "darwin" else [],
        }

    def _display_scale(self, display_id: int) -> float:
        if self._appkit is not None:
            try:
                for screen in self._appkit.NSScreen.screens():
                    desc = screen.deviceDescription() or {}
                    number = desc.get("NSScreenNumber") if isinstance(desc, dict) else None
                    if number is not None and int(number) == int(display_id):
                        return float(screen.backingScaleFactor())
            except Exception:
                pass
        if self._quartz is not None:
            try:
                mode = self._quartz.CGDisplayCopyDisplayMode(display_id)
                if mode is not None:
                    pw = None
                    fn = getattr(self._quartz, "CGDisplayModeGetPixelWidth", None)
                    if fn is not None:
                        pw = fn(mode)
                    if not pw:
                        meth = getattr(mode, "pixelWidth", None)
                        pw = meth() if callable(meth) else None
                    _, _, bw, _ = _cg_rect(self._quartz.CGDisplayBounds(display_id))
                    if pw and bw > 0:
                        return float(pw) / float(bw)
            except Exception:
                pass
        return 1.0

    def _displays(self) -> List[Dict[str, Any]]:
        if self._quartz is None:
            return []
        Q = self._quartz
        ids: List[int] = []
        try:
            res = Q.CGGetActiveDisplayList(0, None, None)
            items = res if isinstance(res, (list, tuple)) else [res]
            for item in items:
                if isinstance(item, (list, tuple)):
                    ids.extend(int(v) for v in item
                               if isinstance(v, (int, float)) and not isinstance(v, bool))
                elif isinstance(item, (int, float)) and not isinstance(item, bool):
                    ids.append(int(item))
        except Exception:
            ids = []
        if not ids:
            try:
                ids = [int(Q.CGMainDisplayID())]
            except Exception:
                return []
        try:
            main_id = int(Q.CGMainDisplayID())
        except Exception:
            main_id = ids[0]
        out: List[Dict[str, Any]] = []
        for did in ids:
            try:
                x, y, w, h = _cg_rect(Q.CGDisplayBounds(did))
            except Exception:
                continue
            if w <= 0 or h <= 0:
                continue
            out.append({"id": int(did), "x": x, "y": y, "width": w, "height": h,
                        "scaleFactor": self._display_scale(int(did)),
                        "main": int(did) == main_id})
        return out

    def _running_app_info(self, pid: int) -> Tuple[str, str]:
        if self._appkit is None:
            return "", ""
        try:
            app = self._appkit.NSRunningApplication.runningApplicationWithProcessIdentifier_(pid)
            if app is None:
                return "", ""
            bundle = app.bundleIdentifier()
            name = app.localizedName()
            return (str(bundle) if bundle else "", str(name) if name else "")
        except Exception:
            return "", ""

    def _focused_window_id(self, pid: Optional[int]) -> Optional[int]:
        if pid is None or self._appsvc is None:
            return None
        svc = self._appsvc
        try:
            app_el = svc.AXUIElementCreateApplication(pid)
            err, focused = svc.AXUIElementCopyAttributeValue(app_el, "AXFocusedWindow", None)
            if err != 0 or focused is None:
                return None
            get_id = getattr(svc, "AXUIElementGetWindowId", None)
            if get_id is None:
                return None
            err, wid = get_id(focused)
            return int(wid) if err == 0 and wid is not None else None
        except Exception:
            return None

    def snapshot(self) -> Dict[str, Any]:
        snap: Dict[str, Any] = {
            "frontmostPid": None, "focusedWindowId": None,
            "windows": [], "displays": self._displays(),
        }
        if sys.platform != "darwin" or self._quartz is None:
            return snap
        Q = self._quartz
        windows: List[Dict[str, Any]] = []
        app_cache: Dict[int, Tuple[str, str]] = {}
        try:
            options = (int(getattr(Q, "kCGWindowListOptionOnScreenOnly", 0x1))
                       | int(getattr(Q, "kCGWindowListExcludeDesktopElements", 0x10)))
            infos = Q.CGWindowListCopyWindowInfo(options, 0) or []
            for info in infos:
                if not isinstance(info, dict):
                    continue
                pid = info.get("kCGWindowOwnerPID")
                wid = info.get("kCGWindowNumber")
                if pid is None or wid is None:
                    continue
                pid = int(pid)
                if pid not in app_cache:
                    app_cache[pid] = self._running_app_info(pid)
                bundle_id, app_name = app_cache[pid]
                x, y, w, h = _cg_rect(info.get("kCGWindowBounds"))
                windows.append({
                    "windowId": int(wid), "pid": pid,
                    "title": str(info.get("kCGWindowName") or ""),
                    "appName": app_name or str(info.get("kCGWindowOwnerName") or ""),
                    "bundleId": bundle_id,
                    "x": x, "y": y, "width": w, "height": h,
                    "bounds": {"x": x, "y": y, "width": w, "height": h},
                    "layer": int(info.get("kCGWindowLayer") or 0),
                    "isOnScreen": True,
                })
        except Exception:
            windows = []
        snap["windows"] = windows
        frontmost_pid: Optional[int] = None
        if self._appkit is not None:
            try:
                app = self._appkit.NSWorkspace.sharedWorkspace().frontmostApplication()
                if app is not None:
                    frontmost_pid = int(app.processIdentifier())
            except Exception:
                frontmost_pid = None
        if frontmost_pid is None and windows:
            frontmost_pid = windows[0]["pid"]
        snap["frontmostPid"] = frontmost_pid
        snap["focusedWindowId"] = self._focused_window_id(frontmost_pid)
        return snap

    def _cgimage_to_png_file(self, image: Any, path: str) -> bool:
        Q = self._quartz
        create_url = getattr(Q, "CFURLCreateFromFileSystemRepresentation", None)
        create_dest = getattr(Q, "CGImageDestinationCreateWithURL", None)
        add_image = getattr(Q, "CGImageDestinationAddImage", None)
        finalize = getattr(Q, "CGImageDestinationFinalize", None)
        if not all([create_url, create_dest, add_image, finalize]):
            return False
        try:
            raw = path.encode("utf-8")
            url = create_url(None, raw, len(raw), False)
            dest = create_dest(url, "public.png", 1, None)
            if dest is None:
                return False
            add_image(dest, image, None)
            return bool(finalize(dest))
        except Exception:
            return False

    def capture_png(self, rect: Dict[str, float], display: Dict[str, Any],
                    region_requested: bool) -> bytes:
        if self._quartz is not None:
            Q = self._quartz
            try:
                cgrect = Q.CGRectMake(float(rect["x"]), float(rect["y"]),
                                       float(rect["width"]), float(rect["height"]))
                flags = (int(getattr(Q, "kCGWindowImageNominalResolution", 0x10))
                         | int(getattr(Q, "kCGWindowImageBoundsIgnoreFraming", 0x20)))
                image = Q.CGWindowListCreateImage(
                    cgrect, int(getattr(Q, "kCGWindowImageDefault", 0)), 0, flags)
                if image is not None:
                    fd, tmp = tempfile.mkstemp(prefix="mark-cua-", suffix=".png")
                    import os as _os
                    _os.close(fd)
                    try:
                        if self._cgimage_to_png_file(image, tmp):
                            data = Path(tmp).read_bytes()
                            if data:
                                return data
                    finally:
                        try:
                            _os.unlink(tmp)
                        except OSError:
                            pass
            except Exception:
                pass
        binary = _find_tool("screencapture",
                            ["/usr/sbin/screencapture", "/usr/bin/screencapture"])
        if not binary:
            raise RuntimeError("Quartz capture unavailable and screencapture binary not found")
        fd, tmp = tempfile.mkstemp(prefix="mark-cua-", suffix=".png")
        import os as _os
        _os.close(fd)
        try:
            args = [binary, "-x", "-t", "png"]
            if region_requested:
                # Logical CG points (same space as CGWindowList rects);
                # screencapture -R must NOT be scaled by backingScaleFactor.
                args += ["-R", _screencapture_region_arg(rect)]
            args.append(tmp)
            proc = subprocess.run(args, capture_output=True, text=True,
                                  timeout=10, stdin=subprocess.DEVNULL, check=False)
            if proc.returncode != 0:
                raise RuntimeError(
                    f"screencapture failed (exit {proc.returncode}): {(proc.stderr or '').strip()}")
            return Path(tmp).read_bytes()
        finally:
            try:
                _os.unlink(tmp)
            except OSError:
                pass

    def ocr_tsv(self, png_bytes: bytes) -> str:
        binary = _find_tool("tesseract",
                            ["/opt/homebrew/bin/tesseract", "/usr/local/bin/tesseract"])
        if not binary:
            raise RuntimeError("tesseract OCR binary not found")
        fd, tmp = tempfile.mkstemp(prefix="mark-ocr-", suffix=".png")
        import os as _os
        _os.close(fd)
        try:
            Path(tmp).write_bytes(png_bytes)
            proc = subprocess.run([binary, tmp, "stdout", "--psm", "11", "tsv"],
                                  capture_output=True, text=True, timeout=15,
                                  stdin=subprocess.DEVNULL, check=False)
            if proc.returncode != 0:
                raise RuntimeError(f"tesseract failed: {(proc.stderr or '').strip()}")
            return proc.stdout or ""
        finally:
            try:
                _os.unlink(tmp)
            except OSError:
                pass

    def _event_source(self) -> Any:
        Q = self._quartz
        try:
            return Q.CGEventSourceCreate(int(getattr(Q, "kCGEventSourceStatePrivateState", 1)))
        except Exception:
            return None

    def _post(self, event: Any) -> None:
        Q = self._quartz
        Q.CGEventPost(int(getattr(Q, "kCGHIDEventTap", 0)), event)

    def _mouse_event(self, kind: str, x: float, y: float, button: str) -> Any:
        Q = self._quartz
        type_map = {
            ("move", "left"): "kCGEventMouseMoved",
            ("down", "left"): "kCGEventLeftMouseDown",
            ("up", "left"): "kCGEventLeftMouseUp",
            ("down", "right"): "kCGEventRightMouseDown",
            ("up", "right"): "kCGEventRightMouseUp",
            ("down", "middle"): "kCGEventOtherMouseDown",
            ("up", "middle"): "kCGEventOtherMouseUp",
        }
        btn_map = {"left": "kCGMouseButtonLeft", "right": "kCGMouseButtonRight",
                   "middle": "kCGMouseButtonCenter"}
        ev_type = int(getattr(Q, type_map[(kind, button)]))
        ev_button = int(getattr(Q, btn_map[button]))
        point = Q.CGPointMake(float(x), float(y))
        return Q.CGEventCreateMouseEvent(self._event_source(), ev_type, point, ev_button)

    def move_pointer(self, x: float, y: float) -> None:
        if self._quartz is None:
            raise RuntimeError("Quartz unavailable")
        self._post(self._mouse_event("move", x, y, "left"))

    def click(self, x: float, y: float, button: str, count: int) -> None:
        if self._quartz is None:
            raise RuntimeError("Quartz unavailable")
        Q = self._quartz
        click_state = int(getattr(Q, "kCGMouseEventClickState", 1))
        self.move_pointer(x, y)
        time.sleep(0.05)
        for i in range(count):
            down = self._mouse_event("down", x, y, button)
            Q.CGEventSetIntegerValueField(down, click_state, i + 1)
            self._post(down)
            try:
                time.sleep(0.07)
            finally:
                up = self._mouse_event("up", x, y, button)
                Q.CGEventSetIntegerValueField(up, click_state, i + 1)
                self._post(up)
            if i + 1 < count:
                time.sleep(0.05)

    def _key_event(self, keycode: int, down: bool, shift: bool = False,
                   modifiers: Tuple[str, ...] = ()) -> Any:
        Q = self._quartz
        ev = Q.CGEventCreateKeyboardEvent(self._event_source(), int(keycode), bool(down))
        flags = 0
        if shift or "shift" in modifiers:
            flags |= int(getattr(Q, "kCGEventFlagMaskShift", 0x20000))
        if "ctrl" in modifiers:
            flags |= int(getattr(Q, "kCGEventFlagMaskControl", 0x40000))
        if "alt" in modifiers:
            flags |= int(getattr(Q, "kCGEventFlagMaskAlternate", 0x80000))
        if "cmd" in modifiers:
            flags |= int(getattr(Q, "kCGEventFlagMaskCommand", 0x100000))
        if flags:
            Q.CGEventSetFlags(ev, flags)
        return ev

    def _release_key(self, code: int, shift: bool = False,
                       modifiers: Tuple[str, ...] = ()) -> None:
        # Safe release: mirror the press, and if even that fails fall
        # back to a bare key-up so no key/modifier can stick down.
        try:
            self._post(self._key_event(code, False, shift, modifiers))
        except Exception:
            self._post(self._key_event(code, False))

    def _tap_key(self, code: int, shift: bool = False,
                 modifiers: Tuple[str, ...] = (), hold: float = 0.03) -> None:
        self._post(self._key_event(code, True, shift, modifiers))
        try:
            time.sleep(hold)
        finally:
            self._release_key(code, shift, modifiers)

    def _tap_unicode(self, ch: str) -> None:
        Q = self._quartz
        down = Q.CGEventCreateKeyboardEvent(self._event_source(), 0, True)
        Q.CGEventKeyboardSetUnicodeString(down, len(ch), ch)
        self._post(down)
        try:
            time.sleep(0.01)
        finally:
            try:
                up = Q.CGEventCreateKeyboardEvent(self._event_source(), 0, False)
                Q.CGEventKeyboardSetUnicodeString(up, len(ch), ch)
                self._post(up)
            except Exception:
                self._post(Q.CGEventCreateKeyboardEvent(
                    self._event_source(), 0, False))

    def type_text(self, text: str) -> None:
        if self._quartz is None:
            raise RuntimeError("Quartz unavailable")
        for ch in text:
            mapped = CHAR_KEYCODES.get(ch)
            if mapped is not None:
                code, shift = mapped
                self._tap_key(code, shift, hold=0.01)
            else:
                self._tap_unicode(ch)

    def press_key(self, key_name: str, modifiers: Tuple[str, ...]) -> None:
        if self._quartz is None:
            raise RuntimeError("Quartz unavailable")
        self._tap_key(KEYCODES[key_name], modifiers=modifiers)

    def scroll_at(self, x: float, y: float, dx: int, dy: int) -> None:
        """Canonical dy > 0 scrolls down; CGEvent positive vertical wheel
        delta is up, so the vertical component is negated here."""
        if self._quartz is None:
            raise RuntimeError("Quartz unavailable")
        Q = self._quartz
        self.move_pointer(x, y)
        time.sleep(0.03)
        unit = int(getattr(Q, "kCGScrollEventUnitPixel", 1))
        try:
            ev = Q.CGEventCreateScrollWheelEvent(
                self._event_source(), unit, 2, int(-dy), int(dx))
        except TypeError:
            ev = Q.CGEventCreateScrollWheelEvent(
                self._event_source(), unit, 2, int(-dy), int(dx), 0)
        self._post(ev)


def capabilities() -> Dict[str, Any]:
    """Pure probe: no capture, no input, no prompting. See module docstring."""
    return MacOSAdapter().capabilities()


def perform(payload: Dict[str, Any]) -> Dict[str, Any]:
    """Execute one dispatcher payload. Requires hostControlAllowed is True."""
    return MacOSAdapter().perform(payload)
