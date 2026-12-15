#!/usr/bin/env python3
"""
Mark Windows native Computer-Use platform adapter.

Dispatcher contract (implemented here, routing/consent owned by the caller):

* ``capabilities() -> dict`` is pure metadata: it performs no capture and no
  input, and never touches the desktop.  Shape:
  ``{"ok": True, "platform": "windows", "actions": [...], "tools": {...}}``
* ``perform(payload: dict) -> dict`` requires ``payload["hostControlAllowed"]
  is True`` exactly (the caller/router owns user consent; this adapter never
  bypasses it).  Supported wire actions mirror ``computer_use_bridge.py``
  host mode: ``capabilities``, ``screenshot``, ``active_window``,
  ``list_windows``, ``move``, ``click``, ``double_click``, ``type``,
  ``key``, ``scroll``.  No other
  actions are implemented (no launch/command execution, no window close,
  no secret injection).  Results are ``{"ok", "action", "error"?,
  "code"?, "status"?, "data"?, "imageBase64"?, "width"?, "height"?}``.

Safety model for every mutating action (``move``/``click``/``double_click``/
``type``/``key``/``scroll``) -- there is NO unguarded global OS input:

1. The dispatcher supplies a verified payload ``targetAttestation``
   (``{"windowId": <str>, "pid": <int>, ...}``, also copied to top-level
   ``windowId``/``pid``).  Without a complete attestation the action fails
   closed and nothing is sent.
2. The attested window is rechecked exactly against the live OS: the hwnd
   must exist, its live pid must equal the attested pid, the window must be
   visible, and any attested title/class/process/rect snapshot fields must
   still match the live window exactly.
3. The live foreground window must be that exact attested window.
4. For pointer actions the resolved target point must lie inside the live
   window's client rect AND the window actually at that point
   (``WindowFromPoint`` root) must be the attested window with the attested
   pid -- overlays/sibling windows covering the point fail closed (child
   controls of the attested top-level pass).  After the pointer move the
   actual cursor position is verified, and window/foreground/geometry/
   point-under-cursor are all revalidated immediately before the
   button/wheel events; a window that moved during input is rejected.
5. System-wide shortcuts are blocked in the ``key`` action (any Win/meta
   combination, Alt+Tab/Esc/F4/Space, Ctrl+Esc, Ctrl+Shift+Esc,
   Ctrl+Alt+Del).  Every down event is paired with its release in the same
   batch, and a partial/failed ``SendInput`` triggers a best-effort
   release batch so no key/button is left stuck.
6. Only then is a single ``SendInput`` batch issued (``type`` revalidates
   the attested foreground window between batches).

Residual race: between the final foreground/window-at-point check and
``SendInput`` another process could still steal focus or cover the point
(inherent to ``SendInput`` on Windows, same class of risk as the
ydotool/wtype OS path in ``server/cursorDriver.ts``).  The checks are
performed immediately before sending, and movement is verified after, to
minimise -- not eliminate -- the window.

Coordinates are physical screen pixels (per-monitor DPI aware; see
``WindowsBackend``).  ``payload["coordSpace"]`` may be ``"screen"`` (default,
physical absolute), ``"window"``/``"client"`` (relative to the attested
window's client-rect origin), or ``"logical"`` (DIP at 96 DPI, scaled by the
window DPI).  Absolute mouse events use the virtual-desktop normalized
mapping (``MOUSEEVENTF_VIRTUALDESK``) so negative-origin multi-monitor
layouts work.

Scroll convention (matching the server's ``deltaY`` pixels): positive
``dy`` scrolls down, positive ``dx`` scrolls right.  Pixel deltas are
converted to whole ``WHEEL_DELTA`` (120) notches, minimum one notch for any
non-zero delta.

Native APIs are stdlib ``ctypes`` only (user32/gdi32/kernel32/shcore);
importing this module is portable -- no WinDLL is loaded on non-Windows
systems and every OS call on Linux returns a clear capability error.
Screenshot PNG encoding is stdlib (``zlib``/``struct``), no Pillow needed.

The native backend is injectable (``capabilities(backend)`` /
``perform(payload, backend)``) so the whole gate logic is testable on any
OS with a fake backend and zero real input or capture.
"""

from __future__ import annotations

import base64
import ctypes
import struct
import sys
import zlib
from typing import Any, Dict, List, Optional, Tuple

__all__ = ["capabilities", "perform", "WindowsBackend", "BackendUnavailableError", "ACTIONS"]

PLATFORM = "windows"

ACTIONS: List[str] = [
    "capabilities",
    "screenshot",
    "active_window",
    "list_windows",
    "move",
    "click",
    "double_click",
    "type",
    "key",
    "scroll",
]

_MUTATING_ACTIONS = {"move", "click", "double_click", "type", "key", "scroll"}
_HOST_PERMISSION_ERROR = (
    "Host computer control is disabled — enable explicit permission in Settings > Computer Use"
)

_WHEEL_DELTA = 120
_MAX_SCROLL_NOTCHES = 50
_MAX_TYPE_CHARS = 65536


class BackendUnavailableError(RuntimeError):
    """Raised by a native backend when the Windows desktop is unavailable."""

    def __init__(self, message: str, code: str = "BACKEND_UNAVAILABLE") -> None:
        super().__init__(message)
        self.code = code


# --------------------------------------------------------------------------
# Small result / parsing helpers (pure, OS-free, unit-testable)
# --------------------------------------------------------------------------

def _err(action: Optional[str], code: str, message: str, status: int = 400,
         data: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    result: Dict[str, Any] = {"ok": False, "code": code, "status": status, "error": message}
    if action:
        result["action"] = action
    if data is not None:
        result["data"] = data
    return result


def _ok(action: str, data: Optional[Dict[str, Any]] = None, **extra: Any) -> Dict[str, Any]:
    result: Dict[str, Any] = {"ok": True, "action": action}
    if data is not None:
        result["data"] = data
    result.update(extra)
    return result


def _as_int(value: Any, *, allow_hex: bool = False) -> Optional[int]:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        if value != value or value in (float("inf"), float("-inf")):
            return None
        return int(round(value))
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            return int(text, 16) if allow_hex and text.lower().startswith("0x") else int(text, 10)
        except ValueError:
            return None
    return None


def _rect(value: Any) -> Optional[Dict[str, int]]:
    """Normalize a rect from {x,y,width,height} or {left,top,right,bottom}."""
    if not isinstance(value, dict):
        return None
    if "width" in value and "height" in value:
        x = _as_int(value.get("x", value.get("left")))
        y = _as_int(value.get("y", value.get("top")))
        w = _as_int(value.get("width"))
        h = _as_int(value.get("height"))
    elif all(k in value for k in ("left", "top", "right", "bottom")):
        left, top = _as_int(value["left"]), _as_int(value["top"])
        right, bottom = _as_int(value["right"]), _as_int(value["bottom"])
        if None in (left, top, right, bottom):
            return None
        return {"x": left, "y": top, "width": right - left, "height": bottom - top}
    else:
        return None
    if None in (x, y, w, h):
        return None
    return {"x": x, "y": y, "width": w, "height": h}


def _normalize_window(info: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(info, dict):
        return None
    hwnd = _as_int(
        info.get("hwnd", info.get("windowId", info.get("window_id", info.get("id")))),
        allow_hex=True,
    )
    if hwnd is None or hwnd == 0:
        return None
    rect = _rect(info.get("rect") or info.get("bounds") or info.get("windowRect"))
    client = _rect(info.get("clientRect") or info.get("client_rect") or info.get("client"))
    root_hwnd = _as_int(info.get("rootWindowId", info.get("topLevelWindowId",
                     info.get("rootHwnd", info.get("top_level_hwnd")))), allow_hex=True)
    return {
        "windowId": str(hwnd),
        "hwnd": hwnd,
        "rootHwnd": root_hwnd or hwnd,
        "pid": _as_int(info.get("pid")),
        "title": str(info.get("title") or ""),
        "className": str(info.get("className") or info.get("class_name") or info.get("class") or ""),
        "processName": str(info.get("processName") or info.get("process_name") or info.get("exe") or ""),
        "rect": rect,
        "clientRect": client or rect,
        "visible": info.get("visible", True) is not False,
        "iconic": bool(info.get("iconic", False)),
    }


def _public_window(info: Dict[str, Any]) -> Dict[str, Any]:
    out: Dict[str, Any] = {
        "windowId": info["windowId"],
        "pid": info["pid"],
        "title": info["title"],
        "className": info["className"],
        "processName": info["processName"],
        "visible": info["visible"],
        "iconic": info["iconic"],
    }
    if info.get("rect") is not None:
        out["rect"] = info["rect"]
    if info.get("clientRect") is not None:
        out["clientRect"] = info["clientRect"]
    return out


def _point_inside(x: int, y: int, rect: Dict[str, int]) -> bool:
    return (
        rect["width"] > 0
        and rect["height"] > 0
        and rect["x"] <= x < rect["x"] + rect["width"]
        and rect["y"] <= y < rect["y"] + rect["height"]
    )


def _to_absolute_coords(x: int, y: int, virt: Dict[str, int]) -> Tuple[int, int]:
    """Physical point -> MOUSEEVENTF_ABSOLUTE normalized 0..65535 over the
    whole virtual desktop (negative origins supported)."""
    vw, vh = virt["width"], virt["height"]
    nx = 0 if vw <= 1 else int(round((x - virt["x"]) * 65535 / (vw - 1)))
    ny = 0 if vh <= 1 else int(round((y - virt["y"]) * 65535 / (vh - 1)))
    return (max(0, min(65535, nx)), max(0, min(65535, ny)))


def _encode_png_bgra(width: int, height: int, bgra: bytes) -> bytes:
    """Encode top-down BGRA rows as PNG RGBA using only the stdlib."""
    expected = width * height * 4
    if width <= 0 or height <= 0 or len(bgra) < expected:
        raise ValueError("capture buffer size does not match capture dimensions")
    rgba = bytearray(expected)
    rgba[0::4] = bgra[2:expected:4]
    rgba[1::4] = bgra[1:expected:4]
    rgba[2::4] = bgra[0:expected:4]
    rgba[3::4] = bgra[3:expected:4]
    stride = width * 4
    raw = b"".join(b"\x00" + bytes(rgba[row * stride:(row + 1) * stride]) for row in range(height))

    def chunk(kind: bytes, payload: bytes) -> bytes:
        crc = zlib.crc32(kind + payload) & 0xFFFFFFFF
        return struct.pack(">I", len(payload)) + kind + payload + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)  # 8-bit RGBA
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw, 6))
        + chunk(b"IEND", b"")
    )


# --- keyboard ---------------------------------------------------------------

_MODIFIER_VK: Dict[str, int] = {
    "ctrl": 0x11, "control": 0x11,
    "alt": 0x12,
    "shift": 0x10,
    "win": 0x5B, "windows": 0x5B, "meta": 0x5B, "super": 0x5B, "logo": 0x5B, "cmd": 0x5B,
}

_NAMED_VK: Dict[str, int] = {
    "backspace": 0x08, "tab": 0x09, "enter": 0x0D, "return": 0x0D,
    "escape": 0x1B, "esc": 0x1B, "space": 0x20,
    "pageup": 0x21, "pagedown": 0x22, "end": 0x23, "home": 0x24,
    "left": 0x25, "up": 0x26, "right": 0x27, "down": 0x28,
    "insert": 0x2D, "delete": 0x2E, "del": 0x2E,
    "capslock": 0x14, "numlock": 0x90, "scrolllock": 0x91,
    "printscreen": 0x2C, "pause": 0x13, "menu": 0x5D, "apps": 0x5D,
}
for _i in range(1, 13):
    _NAMED_VK[f"f{_i}"] = 0x70 + _i - 1

_PUNCT_VK: Dict[str, int] = {
    "-": 0xBD, "=": 0xBB, "[": 0xDB, "]": 0xDD, "\\": 0xDC,
    ";": 0xBA, "'": 0xDE, ",": 0xBC, ".": 0xBE, "/": 0xBF, "`": 0xC0,
}


class _BlockedShortcutError(ValueError):
    """A key combination that acts system-wide; never sent."""


_VK_WIN = {0x5B, 0x5C}
_BLOCKED_COMBOS = {
    frozenset({0x12, 0x09}),  # Alt+Tab
    frozenset({0x12, 0x1B}),  # Alt+Esc
    frozenset({0x12, 0x73}),  # Alt+F4
    frozenset({0x12, 0x20}),  # Alt+Space (window system menu)
    frozenset({0x11, 0x1B}),  # Ctrl+Esc (Start menu)
    frozenset({0x11, 0x10, 0x1B}),  # Ctrl+Shift+Esc (Task Manager)
    frozenset({0x11, 0x12, 0x2E}),  # Ctrl+Alt+Del (secure attention)
}


def _reject_system_shortcut(modifier_vks: List[int], main_vk: int) -> None:
    if main_vk in _VK_WIN or any(vk in _VK_WIN for vk in modifier_vks):
        raise _BlockedShortcutError("system-wide shortcut blocked: Win/meta combinations are not allowed")
    combo = frozenset([*modifier_vks, main_vk])
    if combo in _BLOCKED_COMBOS or frozenset(modifier_vks) in _BLOCKED_COMBOS:
        raise _BlockedShortcutError("system-wide shortcut blocked")


def _main_key_vk(token: str) -> int:
    low = token.strip().lower()
    if low in _MODIFIER_VK:
        return _MODIFIER_VK[low]
    if low in _NAMED_VK:
        return _NAMED_VK[low]
    if len(token.strip()) == 1:
        ch = token.strip()
        if ch.isalnum():
            return ord(ch.upper())
        if ch in _PUNCT_VK:
            return _PUNCT_VK[ch]
    raise ValueError(f"unsupported key '{token}'")


def _parse_key_spec(key: Any, modifiers: Any) -> Tuple[List[int], int]:
    """Return (modifier VKs in press order, main VK) for 'ctrl+shift+v' etc."""
    if not isinstance(key, str) or not key.strip():
        raise ValueError("key is required")
    parts = [p.strip() for p in key.split("+") if p.strip()]
    if not parts:
        raise ValueError("key is required")
    extra: List[str] = []
    if isinstance(modifiers, str):
        extra = [modifiers.strip()] if modifiers.strip() else []
    elif isinstance(modifiers, (list, tuple)):
        extra = [str(m).strip() for m in modifiers if str(m).strip()]
    mod_tokens = parts[:-1] + extra if len(parts) > 1 else extra
    mod_vks: List[int] = []
    for token in mod_tokens:
        vk = _MODIFIER_VK.get(token.strip().lower())
        if vk is None:
            raise ValueError(f"unsupported modifier '{token}'")
        mod_vks.append(vk)
    main_vk = _main_key_vk(parts[-1])
    _reject_system_shortcut(mod_vks, main_vk)
    return mod_vks, main_vk


# --- SendInput event builders (consumed by the native backend) ---------------

def _mouse_move_event(x: int, y: int, virt: Dict[str, int]) -> Dict[str, Any]:
    nx, ny = _to_absolute_coords(x, y, virt)
    return {"kind": "mouse_move", "x": x, "y": y, "dx": nx, "dy": ny, "absolute": True}


def _button_events(button: str, *, double: bool = False) -> List[Dict[str, Any]]:
    count = 2 if double else 1
    events: List[Dict[str, Any]] = []
    for _ in range(count):
        events.append({"kind": "mouse_button", "button": button, "down": True})
        events.append({"kind": "mouse_button", "button": button, "down": False})
    return events


def _key_events(modifier_vks: List[int], main_vk: int) -> List[Dict[str, Any]]:
    events: List[Dict[str, Any]] = []
    for vk in modifier_vks:
        events.append({"kind": "key", "vk": vk, "down": True})
    events.append({"kind": "key", "vk": main_vk, "down": True})
    events.append({"kind": "key", "vk": main_vk, "down": False})
    for vk in reversed(modifier_vks):
        events.append({"kind": "key", "vk": vk, "down": False})
    return events


def _text_events(text: str) -> List[Dict[str, Any]]:
    events: List[Dict[str, Any]] = []
    i = 0
    while i < len(text):
        ch = text[i]
        if ch == "\r":
            events.extend(_key_events([], 0x0D))
            if i + 1 < len(text) and text[i + 1] == "\n":
                i += 1
        elif ch == "\n":
            events.extend(_key_events([], 0x0D))
        elif ch == "\t":
            events.extend(_key_events([], 0x09))
        else:
            for unit in struct.unpack(f"<{len(ch.encode('utf-16-le')) // 2}H", ch.encode("utf-16-le")):
                events.append({"kind": "unicode", "unit": int(unit), "down": True})
                events.append({"kind": "unicode", "unit": int(unit), "down": False})
        i += 1
    return events


def _release_events(events: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Release events for every down in *events*, in reverse press order.
    Used after a partial/failed SendInput so no key/button stays stuck."""
    releases: List[Dict[str, Any]] = []
    for ev in reversed(list(events)):
        if not ev.get("down"):
            continue
        kind = ev.get("kind")
        if kind == "mouse_button":
            releases.append({"kind": "mouse_button", "button": ev.get("button") or "left", "down": False})
        elif kind == "key":
            releases.append({"kind": "key", "vk": ev.get("vk"), "down": False})
        elif kind == "unicode":
            releases.append({"kind": "unicode", "unit": ev.get("unit"), "down": False})
    return releases


def _scroll_notches(value: int) -> int:
    if value == 0:
        return 0
    notches = max(1, int(round(abs(value) / _WHEEL_DELTA)))
    return min(_MAX_SCROLL_NOTCHES, notches)


# --------------------------------------------------------------------------
# Native Windows backend (ctypes user32/gdi32/kernel32; lazy, Windows-only)
# --------------------------------------------------------------------------

# Fixed-width Win32 types everywhere (LONG=c_int32, DWORD=c_uint32,
# WORD=c_uint16, ULONG_PTR=c_void_p): ctypes.c_long/c_ulong are 64-bit on
# LP64 hosts (e.g. Linux) but 32-bit on Windows (LLP64), so only the
# fixed-width spellings give the correct 40-byte INPUT layout on 64-bit
# Windows -- and the same layout when inspected on any other host.
class _MOUSEINPUT(ctypes.Structure):
    _fields_ = [("dx", ctypes.c_int32), ("dy", ctypes.c_int32),
                ("mouseData", ctypes.c_uint32), ("dwFlags", ctypes.c_uint32),
                ("time", ctypes.c_uint32), ("dwExtraInfo", ctypes.c_void_p)]


class _KEYBDINPUT(ctypes.Structure):
    _fields_ = [("wVk", ctypes.c_uint16), ("wScan", ctypes.c_uint16),
                ("dwFlags", ctypes.c_uint32), ("time", ctypes.c_uint32),
                ("dwExtraInfo", ctypes.c_void_p)]


class _HARDWAREINPUT(ctypes.Structure):
    _fields_ = [("uMsg", ctypes.c_uint32), ("wParamL", ctypes.c_uint16),
                ("wParamH", ctypes.c_uint16)]


class _INPUTUNION(ctypes.Union):
    _fields_ = [("mi", _MOUSEINPUT), ("ki", _KEYBDINPUT), ("hi", _HARDWAREINPUT)]


class _INPUT(ctypes.Structure):
    _fields_ = [("type", ctypes.c_uint32), ("u", _INPUTUNION)]


class _RECT(ctypes.Structure):
    _fields_ = [("left", ctypes.c_int32), ("top", ctypes.c_int32),
                ("right", ctypes.c_int32), ("bottom", ctypes.c_int32)]


class _POINT(ctypes.Structure):
    _fields_ = [("x", ctypes.c_int32), ("y", ctypes.c_int32)]


class _BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [("biSize", ctypes.c_uint32), ("biWidth", ctypes.c_int32),
                ("biHeight", ctypes.c_int32), ("biPlanes", ctypes.c_uint16),
                ("biBitCount", ctypes.c_uint16), ("biCompression", ctypes.c_uint32),
                ("biSizeImage", ctypes.c_uint32), ("biXPelsPerMeter", ctypes.c_int32),
                ("biYPelsPerMeter", ctypes.c_int32), ("biClrUsed", ctypes.c_uint32),
                ("biClrImportant", ctypes.c_uint32)]


class _BITMAPINFO(ctypes.Structure):
    _fields_ = [("bmiHeader", _BITMAPINFOHEADER), ("bmiColors", ctypes.c_uint32 * 1)]


class WindowsBackend:
    """Real Windows implementation.  Construction touches no OS APIs (so it
    is safe to import and construct anywhere); DLLs load lazily on first use
    and only on Windows.  DPI awareness is enabled on that first use, before
    any window metrics are read, so all coordinates are physical pixels."""

    def __init__(self) -> None:
        self.available = sys.platform == "win32"
        self.dpi_mode = "unavailable"
        self._loaded = False
        self._user32 = None
        self._gdi32 = None
        self._kernel32 = None
        self._enum_proc_type = None

    # -- lazy load ---------------------------------------------------------
    def _ensure_loaded(self) -> None:
        if self._loaded:
            return
        if sys.platform != "win32":
            raise BackendUnavailableError(
                f"Windows native desktop APIs are unavailable on platform '{sys.platform}'",
                code="PLATFORM_UNSUPPORTED",
            )
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        c_void_p = ctypes.c_void_p
        user32.GetForegroundWindow.restype = c_void_p
        user32.GetWindowRect.argtypes = [c_void_p, ctypes.POINTER(_RECT)]
        user32.GetWindowRect.restype = ctypes.c_bool
        user32.GetClientRect.argtypes = [c_void_p, ctypes.POINTER(_RECT)]
        user32.GetClientRect.restype = ctypes.c_bool
        user32.ClientToScreen.argtypes = [c_void_p, ctypes.POINTER(_POINT)]
        user32.ClientToScreen.restype = ctypes.c_bool
        user32.GetWindowTextLengthW.argtypes = [c_void_p]
        user32.GetWindowTextLengthW.restype = ctypes.c_int
        user32.GetWindowTextW.argtypes = [c_void_p, ctypes.c_wchar_p, ctypes.c_int]
        user32.GetWindowTextW.restype = ctypes.c_int
        user32.GetClassNameW.argtypes = [c_void_p, ctypes.c_wchar_p, ctypes.c_int]
        user32.GetClassNameW.restype = ctypes.c_int
        user32.GetWindowThreadProcessId.argtypes = [c_void_p, ctypes.POINTER(ctypes.c_uint32)]
        user32.IsWindowVisible.argtypes = [c_void_p]
        user32.IsWindowVisible.restype = ctypes.c_bool
        user32.IsIconic.argtypes = [c_void_p]
        user32.IsIconic.restype = ctypes.c_bool
        user32.IsWindow.argtypes = [c_void_p]
        user32.IsWindow.restype = ctypes.c_bool
        user32.GetSystemMetrics.argtypes = [ctypes.c_int]
        user32.GetSystemMetrics.restype = ctypes.c_int
        user32.GetCursorPos.argtypes = [ctypes.POINTER(_POINT)]
        user32.GetCursorPos.restype = ctypes.c_bool
        user32.SendInput.argtypes = [ctypes.c_int, ctypes.POINTER(_INPUT), ctypes.c_int]
        user32.SendInput.restype = ctypes.c_uint
        user32.WindowFromPoint.argtypes = [_POINT]
        user32.WindowFromPoint.restype = c_void_p
        user32.GetAncestor.argtypes = [c_void_p, ctypes.c_uint32]
        user32.GetAncestor.restype = c_void_p
        enum_proc_type = ctypes.WINFUNCTYPE(ctypes.c_bool, c_void_p, c_void_p)
        self._enum_proc_type = enum_proc_type
        user32.EnumWindows.argtypes = [enum_proc_type, c_void_p]
        user32.EnumWindows.restype = ctypes.c_bool
        user32.SetProcessDPIAware.restype = ctypes.c_bool
        if hasattr(user32, "GetDpiForWindow"):
            user32.GetDpiForWindow.argtypes = [c_void_p]
            user32.GetDpiForWindow.restype = ctypes.c_uint
        gdi32.GetDC.argtypes = [c_void_p]
        gdi32.GetDC.restype = c_void_p
        gdi32.CreateCompatibleDC.argtypes = [c_void_p]
        gdi32.CreateCompatibleDC.restype = c_void_p
        gdi32.CreateCompatibleBitmap.argtypes = [c_void_p, ctypes.c_int, ctypes.c_int]
        gdi32.CreateCompatibleBitmap.restype = c_void_p
        gdi32.SelectObject.argtypes = [c_void_p, c_void_p]
        gdi32.SelectObject.restype = c_void_p
        gdi32.BitBlt.argtypes = [c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                 ctypes.c_int, c_void_p, ctypes.c_int, ctypes.c_int,
                                 ctypes.c_uint32]
        gdi32.BitBlt.restype = ctypes.c_bool
        gdi32.GetDIBits.argtypes = [c_void_p, c_void_p, ctypes.c_uint, ctypes.c_uint,
                                    c_void_p, ctypes.c_void_p, ctypes.c_uint]
        gdi32.GetDIBits.restype = ctypes.c_uint
        gdi32.DeleteObject.argtypes = [c_void_p]
        gdi32.DeleteObject.restype = ctypes.c_bool
        gdi32.DeleteDC.argtypes = [c_void_p]
        gdi32.DeleteDC.restype = ctypes.c_bool
        user32.ReleaseDC.argtypes = [c_void_p, c_void_p]
        user32.ReleaseDC.restype = ctypes.c_int
        kernel32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_bool, ctypes.c_uint32]
        kernel32.OpenProcess.restype = c_void_p
        kernel32.CloseHandle.argtypes = [c_void_p]
        kernel32.QueryFullProcessImageNameW.argtypes = [
            c_void_p, ctypes.c_uint32, ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_uint32)]
        kernel32.QueryFullProcessImageNameW.restype = ctypes.c_bool
        kernel32.CloseHandle.restype = ctypes.c_bool

        # 64-bit INPUT is 40 bytes (32-bit: 28); a mismatch would corrupt
        # every SendInput call, so fail loudly instead of sending garbage.
        expected_input_size = 40 if ctypes.sizeof(ctypes.c_void_p) == 8 else 28
        if ctypes.sizeof(_INPUT) != expected_input_size:
            raise BackendUnavailableError(
                f"unexpected INPUT size {ctypes.sizeof(_INPUT)} (expected {expected_input_size})",
                code="PLATFORM_UNSUPPORTED")

        # Per-monitor DPI awareness must be set before metrics are read.
        self.dpi_mode = "system"
        try:
            shcore = ctypes.WinDLL("shcore", use_last_error=True)
            shcore.SetProcessDpiAwareness.argtypes = [ctypes.c_int]
            if shcore.SetProcessDpiAwareness(2) == 0:  # PROCESS_PER_MONITOR_DPI_AWARE
                self.dpi_mode = "per_monitor"
            else:
                raise OSError("SetProcessDpiAwareness failed")
        except Exception:
            try:
                if user32.SetProcessDPIAware():
                    self.dpi_mode = "dpi_aware"
            except Exception:
                self.dpi_mode = "unaware"

        self._user32, self._gdi32, self._kernel32 = user32, gdi32, kernel32
        self._loaded = True

    # -- windows ------------------------------------------------------------
    def _process_name(self, pid: int) -> str:
        if not pid:
            return ""
        handle = self._kernel32.OpenProcess(0x1000, False, pid)  # QUERY_LIMITED_INFORMATION
        if not handle:
            return ""
        try:
            buf = ctypes.create_unicode_buffer(1024)
            size = ctypes.c_uint32(1024)
            if self._kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size)):
                return buf.value.rsplit("\\", 1)[-1]
            return ""
        finally:
            self._kernel32.CloseHandle(handle)

    def _window_info(self, hwnd: int) -> Optional[Dict[str, Any]]:
        user32 = self._user32
        h = ctypes.c_void_p(hwnd)
        if not user32.IsWindow(hwnd):
            return None
        rect = _RECT()
        if not user32.GetWindowRect(h, ctypes.byref(rect)):
            return None
        client = _RECT()
        origin = _POINT(0, 0)
        client_rect = None
        if user32.GetClientRect(h, ctypes.byref(client)) and user32.ClientToScreen(h, ctypes.byref(origin)):
            client_rect = {"x": origin.x, "y": origin.y,
                           "width": client.right - client.left,
                           "height": client.bottom - client.top}
        length = user32.GetWindowTextLengthW(h)
        title_buf = ctypes.create_unicode_buffer(max(1, length + 1))
        user32.GetWindowTextW(h, title_buf, length + 1)
        class_buf = ctypes.create_unicode_buffer(256)
        user32.GetClassNameW(h, class_buf, 256)
        pid = ctypes.c_uint32(0)
        user32.GetWindowThreadProcessId(h, ctypes.byref(pid))
        dpi = 96
        get_dpi = getattr(user32, "GetDpiForWindow", None)
        if get_dpi is not None:
            dpi = int(get_dpi(h)) or 96
        return {
            "hwnd": int(hwnd),
            "windowId": str(int(hwnd)),
            "pid": int(pid.value),
            "title": title_buf.value,
            "className": class_buf.value,
            "processName": self._process_name(int(pid.value)),
            "rect": {"x": rect.left, "y": rect.top,
                     "width": rect.right - rect.left, "height": rect.bottom - rect.top},
            "clientRect": client_rect,
            "visible": bool(user32.IsWindowVisible(h)),
            "iconic": bool(user32.IsIconic(h)),
            "dpi": dpi,
        }

    def list_windows(self) -> List[Dict[str, Any]]:
        self._ensure_loaded()
        user32 = self._user32
        hwnds: List[int] = []
        callback_type = self._enum_proc_type or ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)

        def _collect(hwnd, _lparam):
            if user32.IsWindowVisible(hwnd):
                hwnds.append(int(hwnd or 0))
            return True

        callback = callback_type(_collect)
        if not user32.EnumWindows(callback, None):
            raise BackendUnavailableError("EnumWindows failed — no interactive desktop session",
                                          code="NO_DESKTOP")
        windows = []
        for hwnd in hwnds:
            info = self._window_info(hwnd)
            if info and info["title"]:
                windows.append(info)
        return windows

    def foreground_window(self) -> Optional[Dict[str, Any]]:
        self._ensure_loaded()
        hwnd = self._user32.GetForegroundWindow()
        if not hwnd:
            return None
        return self._window_info(int(hwnd))

    def window_at_point(self, x: int, y: int) -> Optional[Dict[str, Any]]:
        """Top-level window actually under a physical point.  Child controls
        resolve to their top-level ancestor (GA_ROOT); overlays and sibling
        windows resolve to themselves, so the adapter can reject them."""
        self._ensure_loaded()
        hwnd = self._user32.WindowFromPoint(_POINT(int(x), int(y)))
        if not hwnd:
            return None
        root = self._user32.GetAncestor(hwnd, 2)  # GA_ROOT
        return self._window_info(int(root or hwnd))

    def virtual_screen(self) -> Optional[Dict[str, int]]:
        self._ensure_loaded()
        m = self._user32.GetSystemMetrics
        x, y = m(76), m(77)  # SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN
        w, h = m(78), m(79)  # SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN
        if w <= 0 or h <= 0:
            return None
        return {"x": int(x), "y": int(y), "width": int(w), "height": int(h)}

    def get_cursor_pos(self) -> Optional[Tuple[int, int]]:
        self._ensure_loaded()
        pt = _POINT()
        if not self._user32.GetCursorPos(ctypes.byref(pt)):
            return None
        return (int(pt.x), int(pt.y))

    def get_dpi_for_window(self, hwnd: int) -> int:
        self._ensure_loaded()
        get_dpi = getattr(self._user32, "GetDpiForWindow", None)
        if get_dpi is None:
            return 96
        return int(get_dpi(ctypes.c_void_p(int(hwnd)))) or 96

    # -- input ---------------------------------------------------------------
    def send_input(self, events: List[Dict[str, Any]]) -> int:
        try:
            return self._send_raw(events)
        except Exception:
            # A partially delivered batch could leave a key/button stuck
            # down: best-effort release of every down in the batch first.
            releases = _release_events(events)
            if releases:
                try:
                    self._send_raw(releases)
                except Exception:
                    pass
            raise

    def _send_raw(self, events: List[Dict[str, Any]]) -> int:
        self._ensure_loaded()
        if not events:
            return 0
        # MOUSEEVENTF_*
        LEFT_DOWN, LEFT_UP = 0x0002, 0x0004
        RIGHT_DOWN, RIGHT_UP = 0x0008, 0x0010
        MIDDLE_DOWN, MIDDLE_UP = 0x0020, 0x0040
        MOVE, ABSOLUTE, VIRTUALDESK = 0x0001, 0x8000, 0x4000
        WHEEL, HWHEEL = 0x0800, 0x1000
        KEYUP, UNICODE = 0x0002, 0x0004
        button_flags = {
            "left": (LEFT_DOWN, LEFT_UP),
            "right": (RIGHT_DOWN, RIGHT_UP),
            "middle": (MIDDLE_DOWN, MIDDLE_UP),
        }
        inputs = (_INPUT * len(events))()
        for i, ev in enumerate(events):
            kind = ev.get("kind")
            if kind == "mouse_move":
                inputs[i].type = 0
                inputs[i].u.mi.dx = int(ev["dx"])
                inputs[i].u.mi.dy = int(ev["dy"])
                inputs[i].u.mi.dwFlags = MOVE | ABSOLUTE | VIRTUALDESK
            elif kind == "mouse_button":
                down_flag, up_flag = button_flags.get(str(ev.get("button") or "left"), (LEFT_DOWN, LEFT_UP))
                inputs[i].type = 0
                inputs[i].u.mi.dwFlags = down_flag if ev.get("down") else up_flag
            elif kind == "mouse_wheel":
                inputs[i].type = 0
                inputs[i].u.mi.mouseData = int(ev["data"]) & 0xFFFFFFFF
                inputs[i].u.mi.dwFlags = HWHEEL if ev.get("horizontal") else WHEEL
            elif kind == "key":
                inputs[i].type = 1
                inputs[i].u.ki.wVk = int(ev["vk"])
                inputs[i].u.ki.dwFlags = 0 if ev.get("down") else KEYUP
            elif kind == "unicode":
                inputs[i].type = 1
                inputs[i].u.ki.wVk = 0
                inputs[i].u.ki.wScan = int(ev["unit"])
                inputs[i].u.ki.dwFlags = UNICODE if ev.get("down") else UNICODE | KEYUP
            else:
                raise ValueError(f"unknown input event kind '{kind}'")
        sent = self._user32.SendInput(len(events), inputs, ctypes.sizeof(_INPUT))
        if sent != len(events):
            raise RuntimeError(
                f"SendInput delivered {sent} of {len(events)} events (last error {ctypes.get_last_error()})")
        return int(sent)

    # -- capture -------------------------------------------------------------
    def capture_screen(self, x: int, y: int, width: int, height: int) -> Tuple[int, int, bytes]:
        self._ensure_loaded()
        if width <= 0 or height <= 0:
            raise BackendUnavailableError("capture region has no area", code="NO_DESKTOP")
        user32, gdi32 = self._user32, self._gdi32
        screen_dc = user32.GetDC(None)
        if not screen_dc:
            raise BackendUnavailableError("GetDC failed — no interactive desktop session",
                                          code="NO_DESKTOP")
        mem_dc = gdi32.CreateCompatibleDC(screen_dc)
        bitmap = gdi32.CreateCompatibleBitmap(screen_dc, width, height)
        old = gdi32.SelectObject(mem_dc, bitmap)
        try:
            SRCCOPY, CAPTUREBLT = 0x00CC0020, 0x40000000
            if not gdi32.BitBlt(mem_dc, 0, 0, width, height, screen_dc, int(x), int(y),
                                SRCCOPY | CAPTUREBLT):
                raise BackendUnavailableError(
                    f"BitBlt failed (last error {ctypes.get_last_error()}) — no interactive desktop?",
                    code="NO_DESKTOP")
            info = _BITMAPINFO()
            info.bmiHeader.biSize = ctypes.sizeof(_BITMAPINFOHEADER)
            info.bmiHeader.biWidth = width
            info.bmiHeader.biHeight = -height  # top-down
            info.bmiHeader.biPlanes = 1
            info.bmiHeader.biBitCount = 32
            info.bmiHeader.biCompression = 0  # BI_RGB
            info.bmiHeader.biSizeImage = width * height * 4
            buffer = ctypes.create_string_buffer(width * height * 4)
            lines = gdi32.GetDIBits(mem_dc, bitmap, 0, height,
                                    ctypes.cast(buffer, ctypes.c_void_p), ctypes.byref(info), 0)
            if lines != height:
                raise BackendUnavailableError("GetDIBits failed to read the capture",
                                              code="NO_DESKTOP")
            return width, height, buffer.raw
        finally:
            gdi32.SelectObject(mem_dc, old)
            gdi32.DeleteObject(bitmap)
            gdi32.DeleteDC(mem_dc)
            user32.ReleaseDC(None, screen_dc)


_DEFAULT_BACKEND: Optional[WindowsBackend] = None


def _default_backend() -> WindowsBackend:
    global _DEFAULT_BACKEND
    if _DEFAULT_BACKEND is None:
        _DEFAULT_BACKEND = WindowsBackend()
    return _DEFAULT_BACKEND


def _resolve_backend(backend: Optional[Any]) -> Any:
    return backend if backend is not None else _default_backend()


def _backend_available(backend: Optional[Any]) -> bool:
    resolved = _resolve_backend(backend)
    return bool(getattr(resolved, "available", backend is not None))


# --------------------------------------------------------------------------
# Public interface
# --------------------------------------------------------------------------

def capabilities(backend: Optional[Any] = None) -> Dict[str, Any]:
    """Pure capability metadata -- performs no capture and no input."""
    available = _backend_available(backend)
    return {
        "ok": True,
        "platform": PLATFORM,
        "actions": list(ACTIONS),
        "tools": {
            "windowsNative": available,
            "sendInput": available,
            "mouse": available,
            "keyboard": available,
            "screenshot": available,
            "gdiCapture": available,
            "windowEnumeration": available,
            "dpiAware": available,
        },
    }


def _call_backend(action: str, fn, *args):
    """Call a backend method, converting failures to result dicts.

    Returns (value, None) on success or (None, error_dict)."""
    try:
        return fn(*args), None
    except BackendUnavailableError as exc:
        return None, _err(action, getattr(exc, "code", "BACKEND_UNAVAILABLE"), str(exc), status=503)
    except Exception as exc:  # native call failed mid-operation
        return None, _err(action, "BACKEND_ERROR", f"{type(exc).__name__}: {exc}", status=503)


def _parse_attestation(payload: Dict[str, Any]) -> Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]]]:
    """Extract the dispatcher target attestation; exact hwnd+pid required."""
    raw_att = payload.get("targetAttestation") or payload.get("target_attestation") or {}
    if raw_att and not isinstance(raw_att, dict):
        return None, _err(None, "TARGET_ATTESTATION_INVALID",
                           "targetAttestation must be an object with windowId (string) and pid (int)")
    att = raw_att if isinstance(raw_att, dict) else {}
    # Signed attestation is mandatory for every mutation: top-level
    # windowId/pid alone are never accepted as identity, and an incomplete
    # attestation is never silently completed from the top-level copies.
    if not att:
        return None, _err(
            None, "TARGET_ATTESTATION_REQUIRED",
            "mutating actions require a verified targetAttestation object with "
            "windowId (string) and pid (int); top-level windowId/pid alone are "
            "not accepted; refusing to send unguarded OS input")
    hwnd_raw = att.get("windowId", att.get("window_id", att.get("hwnd")))
    pid_raw = att.get("pid")
    hwnd = _as_int(hwnd_raw, allow_hex=True)
    pid = _as_int(pid_raw)
    if hwnd is None or hwnd == 0 or pid is None:
        return None, _err(
            None, "TARGET_ATTESTATION_REQUIRED",
            "mutating actions require a verified targetAttestation with windowId (string) "
            "and pid (int) (also copied to top-level windowId/pid); refusing to send "
            "unguarded OS input")
    if att:
        top_hwnd = _as_int(payload.get("windowId", payload.get("window_id", payload.get("hwnd"))), allow_hex=True)
        top_pid = _as_int(payload.get("pid"))
        if (top_hwnd is not None and top_hwnd != hwnd) or (top_pid is not None and top_pid != pid):
            return None, _err(None, "TARGET_ATTESTATION_MISMATCH",
                               "top-level windowId/pid copies disagree with targetAttestation")
    parsed: Dict[str, Any] = {"hwnd": hwnd, "windowId": str(hwnd), "pid": pid}
    for field in ("title", "className", "processName"):
        if att.get(field) is not None:
            parsed[field] = str(att[field])
    rect = _rect(att.get("rect") or att.get("clientRect"))
    if rect is not None:
        parsed["rect"] = rect
    return parsed, None


def _resolve_attested_window(payload: Dict[str, Any], backend: Any, action: str):
    att, err = _parse_attestation(payload)
    if err is not None:
        err["action"] = action
        return None, err
    live_list, err = _call_backend(action, backend.list_windows)
    if err is not None:
        return None, err
    live_by_hwnd: Dict[int, Dict[str, Any]] = {}
    for raw in live_list or []:
        norm = _normalize_window(raw)
        if norm:
            live_by_hwnd[norm["hwnd"]] = norm
    window = live_by_hwnd.get(att["hwnd"])
    if window is None:
        return None, _err(action, "TARGET_WINDOW_NOT_FOUND",
                          f"attested window {att['windowId']} no longer exists on the desktop",
                          status=404)
    if window["pid"] is None or window["pid"] != att["pid"]:
        return None, _err(action, "TARGET_PID_MISMATCH",
                          f"attested pid {att['pid']} does not match live window pid "
                          f"{window['pid']} for window {att['windowId']} (stale or reused hwnd?)",
                          status=403)
    if not window["visible"]:
        return None, _err(action, "TARGET_WINDOW_NOT_VISIBLE",
                          f"attested window {att['windowId']} is not visible", status=403)
    for field in ("title", "className", "processName"):
        if field in att and window[field] != att[field]:
            return None, _err(action, "TARGET_MISMATCH",
                              f"attested {field} {att[field]!r} does not match live "
                              f"{field} {window[field]!r} for window {att['windowId']}",
                              status=403)
    if "rect" in att:
        live_rect = window.get("clientRect") or window.get("rect")
        if live_rect is None or live_rect != att["rect"]:
            return None, _err(action, "TARGET_GEOMETRY_MISMATCH",
                              "attested window geometry does not match the live window geometry",
                              status=403)
    return window, None


def _check_foreground(backend: Any, action: str, window: Dict[str, Any]):
    fg_raw, err = _call_backend(action, backend.foreground_window)
    if err is not None:
        return err
    fg = _normalize_window(fg_raw) if fg_raw else None
    if fg is None:
        return _err(action, "NO_FOREGROUND_WINDOW",
                    "no foreground window (locked desktop, secure desktop, or no interactive session)",
                    status=503)
    if fg["hwnd"] != window["hwnd"]:
        return _err(action, "FOREGROUND_MISMATCH",
                    f"foreground window {fg['windowId']} is not the attested target "
                    f"window {window['windowId']}; refusing OS input", status=403)
    return None


def _check_window_at_point(backend: Any, action: str, window: Dict[str, Any], point) -> Optional[Dict[str, Any]]:
    """The top-level window actually under *point* must be the attested
    window (same hwnd root and pid).  Rejects overlays/sibling windows
    covering the point even when the attested window is foreground.
    Child controls pass when the backend resolves them to their root."""
    fn = getattr(backend, "window_at_point", None)
    if not callable(fn):
        return _err(action, "WINDOW_AT_POINT_UNVERIFIABLE",
                    "backend cannot verify the window at the target point; refusing OS input",
                    status=503)
    raw, err = _call_backend(action, fn, int(point[0]), int(point[1]))
    if err is not None:
        return err
    norm = _normalize_window(raw) if raw else None
    if norm is None:
        return _err(action, "WINDOW_AT_POINT_UNKNOWN",
                    "no window could be identified at the target point; refusing OS input",
                    status=503)
    root_hwnd = norm.get("rootHwnd") or norm["hwnd"]
    if root_hwnd != window["hwnd"] or norm["pid"] != window["pid"]:
        return _err(action, "WINDOW_AT_POINT_MISMATCH",
                    "window at the target point is not the attested window "
                    f"(at point: window {norm['windowId']} pid {norm['pid']}; "
                    f"attested: window {window['windowId']} pid {window['pid']}); refusing OS input",
                    status=403, data={"x": int(point[0]), "y": int(point[1]),
                                      "windowId": window["windowId"], "pid": window["pid"],
                                      "windowAtPointId": norm["windowId"],
                                      "windowAtPointPid": norm["pid"]})
    return None


def _verify_pointer(backend: Any, action: str, point) -> Optional[Dict[str, Any]]:
    """Verify the actual cursor reached the intended point (1px tolerance
    for absolute-mapping rounding) before any button/wheel event."""
    fn = getattr(backend, "get_cursor_pos", None)
    if not callable(fn):
        return _err(action, "POINTER_POSITION_UNVERIFIABLE",
                    "backend cannot verify pointer position; refusing further input", status=503)
    raw, err = _call_backend(action, fn)
    if err is not None:
        return err
    pos_x = _as_int(raw[0]) if isinstance(raw, (list, tuple)) and len(raw) >= 2 else None
    pos_y = _as_int(raw[1]) if isinstance(raw, (list, tuple)) and len(raw) >= 2 else None
    if pos_x is None or pos_y is None:
        return _err(action, "POINTER_POSITION_UNVERIFIABLE",
                    "cursor position unavailable after pointer move; refusing further input",
                    status=503)
    if abs(pos_x - int(point[0])) > 1 or abs(pos_y - int(point[1])) > 1:
        return _err(action, "POINTER_MOVE_MISMATCH",
                    f"cursor is at ({pos_x}, {pos_y}), not the intended point "
                    f"({int(point[0])}, {int(point[1])}); refusing further input", status=409)
    return None


def _target_rect(window: Dict[str, Any]) -> Optional[Dict[str, int]]:
    return window.get("clientRect") or window.get("rect")


def _resolve_point(payload: Dict[str, Any], backend: Any, action: str,
                   window: Dict[str, Any], *, required: bool = True):
    """Resolve + validate the payload point against the live target rect."""
    x_raw = payload.get("x", payload.get("centerX"))
    y_raw = payload.get("y", payload.get("centerY"))
    if x_raw is None or y_raw is None:
        if not required:
            return None, None
        return None, _err(action, "COORDINATES_REQUIRED", "x and y coordinates are required")
    x, y = _as_int(x_raw), _as_int(y_raw)
    if x is None or y is None:
        return None, _err(action, "INVALID_COORDINATES", "x and y must be numbers")
    rect = _target_rect(window)
    if rect is None or rect["width"] <= 0 or rect["height"] <= 0:
        return None, _err(action, "INVALID_WINDOW_GEOMETRY",
                          "attested window has no usable geometry", status=503)
    space = str(payload.get("coordSpace") or payload.get("coordinateSpace")
                or payload.get("coords") or "screen").strip().lower()
    if space in ("screen", "physical", "absolute"):
        px, py = x, y
    elif space in ("window", "client", "window-relative", "relative"):
        px, py = rect["x"] + x, rect["y"] + y
    elif space in ("logical", "dip"):
        dpi, err = _call_backend(action, backend.get_dpi_for_window, window["hwnd"])
        if err is not None:
            return None, err
        scale = (int(dpi) or 96) / 96.0
        virt, err = _call_backend(action, backend.virtual_screen)
        if err is not None:
            return None, err
        ox, oy = (virt["x"], virt["y"]) if isinstance(virt, dict) else (0, 0)
        px, py = ox + int(round(x * scale)), oy + int(round(y * scale))
    else:
        return None, _err(action, "UNSUPPORTED_COORDINATE_SPACE",
                          f"unsupported coordSpace '{space}' (use screen, window, or logical)")
    if not _point_inside(px, py, rect):
        return None, _err(
            action, "POINT_OUTSIDE_TARGET_WINDOW",
            f"target point ({px}, {py}) is outside the attested window's client rect "
            f"({rect['x']}, {rect['y']}, {rect['width']}x{rect['height']}); refusing OS input",
            status=403, data={"x": px, "y": py, "windowId": window["windowId"], "pid": window["pid"]})
    return (px, py), None


def _send(backend: Any, action: str, events: List[Dict[str, Any]]):
    if not events:
        return None
    try:
        sent = backend.send_input(events)
    except BackendUnavailableError as exc:
        return _err(action, getattr(exc, "code", "BACKEND_UNAVAILABLE"), str(exc), status=503)
    except Exception as exc:
        # Partial delivery may have left a key/button stuck down: attempt
        # releases for every down in the batch, then report honestly.
        releases = _release_events(events)
        if releases:
            try:
                backend.send_input(releases)
            except Exception:
                pass
        return _err(action, "BACKEND_ERROR",
                    f"{type(exc).__name__}: {exc} (release batch attempted for {len(releases)} held inputs)",
                    status=503)
    if isinstance(sent, int) and sent != len(events):
        releases = _release_events(events)
        if releases:
            try:
                backend.send_input(releases)
            except Exception:
                pass
        return _err(action, "BACKEND_SEND_FAILED",
                    f"SendInput delivered {sent} of {len(events)} events; input may be partial "
                    f"(release batch attempted for {len(releases)} held inputs)",
                    status=503)
    return None


def _gate_mutating(payload: Dict[str, Any], backend: Any, action: str):
    """Attestation -> exact live window -> foreground. Returns (window, err)."""
    window, err = _resolve_attested_window(payload, backend, action)
    if err is not None:
        return None, err
    err = _check_foreground(backend, action, window)
    if err is not None:
        return None, err
    return window, None


def _revalidate_before_send(payload: Dict[str, Any], backend: Any, action: str,
                            window: Dict[str, Any], point=None, *, need_point: bool):
    """Re-resolve attested window + foreground + geometry immediately before
    sending the actual button/wheel/key events. Returns (fresh_window, point, err)."""
    fresh, err = _resolve_attested_window(payload, backend, action)
    if err is not None:
        return None, None, err
    err = _check_foreground(backend, action, fresh)
    if err is not None:
        return None, None, err
    if need_point:
        # Screen-space points are simply revalidated; window-space points
        # are recomputed against the fresh origin by _resolve_point.
        fresh_point, err = _resolve_point(payload, backend, action, fresh, required=True)
        if err is not None:
            return None, None, err
        if point is not None and tuple(point) != tuple(fresh_point):
            return None, None, _err(action, "TARGET_MOVED_DURING_INPUT",
                                    "attested window moved during input; the pointer is no "
                                    "longer at the recomputed target point; refusing to continue",
                                    status=409)
        err = _check_window_at_point(backend, action, fresh, fresh_point)
        if err is not None:
            return None, None, err
        return fresh, fresh_point, None
    _ = window
    return fresh, point, None


# --- action handlers ----------------------------------------------------------

def _do_screenshot(payload: Dict[str, Any], backend: Any, action: str) -> Dict[str, Any]:
    virt, err = _call_backend(action, backend.virtual_screen)
    if err is not None:
        return err
    virt_rect = _rect(virt) if isinstance(virt, dict) else None
    region = payload.get("region")
    if region is not None:
        rect = _rect(region)
        raw_h = _as_int(region.get("height")) if isinstance(region, dict) else None
        raw_w = _as_int(region.get("width")) if isinstance(region, dict) else None
        if rect is None or raw_w is None or raw_h is None or raw_w <= 0 or raw_h <= 0:
            return _err(action, "INVALID_REGION", "region must be {x, y, width>0, height>0}")
        if virt_rect is not None and not (
            virt_rect["x"] <= rect["x"]
            and virt_rect["y"] <= rect["y"]
            and rect["x"] + rect["width"] <= virt_rect["x"] + virt_rect["width"]
            and rect["y"] + rect["height"] <= virt_rect["y"] + virt_rect["height"]
        ):
            return _err(action, "REGION_OUTSIDE_SCREEN",
                        "screenshot region must lie fully inside the virtual screen", status=400)
    elif virt_rect is not None:
        rect = virt_rect
    else:
        return _err(action, "NO_DESKTOP",
                    "no interactive desktop/virtual screen is available", status=503)
    captured, err = _call_backend(action, backend.capture_screen,
                                  rect["x"], rect["y"], rect["width"], rect["height"])
    if err is not None:
        return err
    try:
        if isinstance(captured, dict):
            width = _as_int(captured.get("width"))
            height = _as_int(captured.get("height"))
            bgra = captured.get("data") or captured.get("bgra") or b""
        else:
            width, height, bgra = captured
        png = _encode_png_bgra(int(width), int(height), bytes(bgra))
    except Exception as exc:
        return _err(action, "CAPTURE_FAILED", f"screenshot encoding failed: {exc}", status=503)
    image_b64 = base64.b64encode(png).decode("ascii")
    return _ok(action,
               data={"width": int(width), "height": int(height), "mimeType": "image/png",
                     "region": rect},
               imageBase64=image_b64,
               width=int(width), height=int(height), mimeType="image/png")


def _do_active_window(backend: Any, action: str) -> Dict[str, Any]:
    fg_raw, err = _call_backend(action, backend.foreground_window)
    if err is not None:
        return err
    fg = _normalize_window(fg_raw) if fg_raw else None
    if fg is None:
        return _err(action, "NO_FOREGROUND_WINDOW",
                    "no foreground window (locked desktop, secure desktop, or no interactive session)",
                    status=503)
    return _ok(action, data=_public_window(fg))


def _do_list_windows(backend: Any, action: str) -> Dict[str, Any]:
    live, err = _call_backend(action, backend.list_windows)
    if err is not None:
        return err
    windows = []
    for raw in live or []:
        norm = _normalize_window(raw)
        if norm and norm["visible"]:
            windows.append(_public_window(norm))
    return _ok(action, data={"windows": windows})


def _do_move(payload: Dict[str, Any], backend: Any, action: str) -> Dict[str, Any]:
    window, err = _gate_mutating(payload, backend, action)
    if err is not None:
        return err
    point, err = _resolve_point(payload, backend, action, window, required=True)
    if err is not None:
        return err
    err = _check_window_at_point(backend, action, window, point)
    if err is not None:
        return err
    virt, err = _call_backend(action, backend.virtual_screen)
    if err is not None:
        return err
    virt_rect = _rect(virt) if isinstance(virt, dict) else None
    if virt_rect is None:
        return _err(action, "NO_DESKTOP", "no virtual screen is available for absolute pointer input",
                    status=503)
    err = _send(backend, action, [_mouse_move_event(point[0], point[1], virt_rect)])
    if err is not None:
        return err
    err = _verify_pointer(backend, action, point)
    if err is not None:
        return err
    data = {"x": point[0], "y": point[1], "windowId": window["windowId"], "pid": window["pid"]}
    return _ok(action, data=data, windowId=window["windowId"], pid=window["pid"])


def _do_click(payload: Dict[str, Any], backend: Any, action: str, *, double: bool) -> Dict[str, Any]:
    button = str(payload.get("button") or "left").strip().lower()
    if button not in ("left", "right", "middle"):
        return _err(action, "INVALID_BUTTON", f"unsupported button '{button}' (left|right|middle)")
    window, err = _gate_mutating(payload, backend, action)
    if err is not None:
        return err
    if payload.get("x") is None and payload.get("y") is None \
            and payload.get("centerX") is None and payload.get("centerY") is None:
        cursor, err = _call_backend(action, backend.get_cursor_pos)
        if err is not None:
            return err
        if not cursor:
            return _err(action, "COORDINATES_REQUIRED",
                        "x and y coordinates are required (cursor position unavailable)")
        rect = _target_rect(window)
        if rect is None or not _point_inside(int(cursor[0]), int(cursor[1]), rect):
            return _err(action, "POINT_OUTSIDE_TARGET_WINDOW",
                        "current cursor position is outside the attested window; refusing click",
                        status=403)
        point = (int(cursor[0]), int(cursor[1]))
        # Cursor position is already physical screen space.
        space_payload = dict(payload, x=point[0], y=point[1], coordSpace="screen")
    else:
        space_payload = payload
        point, err = _resolve_point(payload, backend, action, window, required=True)
        if err is not None:
            return err
    err = _check_window_at_point(backend, action, window, point)
    if err is not None:
        return err
    virt, err = _call_backend(action, backend.virtual_screen)
    if err is not None:
        return err
    virt_rect = _rect(virt) if isinstance(virt, dict) else None
    if virt_rect is None:
        return _err(action, "NO_DESKTOP", "no virtual screen is available for absolute pointer input",
                    status=503)
    err = _send(backend, action, [_mouse_move_event(point[0], point[1], virt_rect)])
    if err is not None:
        return err
    err = _verify_pointer(backend, action, point)
    if err is not None:
        return err
    fresh, fresh_point, err = _revalidate_before_send(
        space_payload, backend, action, window, point=point, need_point=True)
    if err is not None:
        return err
    err = _send(backend, action, _button_events(button, double=double))
    if err is not None:
        return err
    data = {"x": fresh_point[0], "y": fresh_point[1], "button": button, "double": double,
            "windowId": fresh["windowId"], "pid": fresh["pid"]}
    return _ok(action, data=data, windowId=fresh["windowId"], pid=fresh["pid"])


def _do_type(payload: Dict[str, Any], backend: Any, action: str) -> Dict[str, Any]:
    text = payload.get("text")
    if not isinstance(text, str) or not text:
        return _err(action, "TEXT_REQUIRED", "text is required")
    if len(text) > _MAX_TYPE_CHARS:
        return _err(action, "TEXT_TOO_LONG", f"text exceeds {_MAX_TYPE_CHARS} characters")
    window, err = _gate_mutating(payload, backend, action)
    if err is not None:
        return err
    fresh, _, err = _revalidate_before_send(payload, backend, action, window, need_point=False)
    if err is not None:
        return err
    events = _text_events(text)
    # Send in bounded batches; never echo the text back in any result.
    # Attested window + foreground are revalidated between batches so a
    # focus steal mid-type stops instead of typing into another window.
    batches = [events[i:i + 512] for i in range(0, len(events), 512)]
    for index, batch in enumerate(batches):
        if index:
            fresh, err = _resolve_attested_window(payload, backend, action)
            if err is not None:
                return err
            err = _check_foreground(backend, action, fresh)
            if err is not None:
                return err
        err = _send(backend, action, batch)
        if err is not None:
            return err
    data = {"length": len(text), "windowId": fresh["windowId"], "pid": fresh["pid"]}
    return _ok(action, data=data, windowId=fresh["windowId"], pid=fresh["pid"])


def _do_key(payload: Dict[str, Any], backend: Any, action: str) -> Dict[str, Any]:
    try:
        modifier_vks, main_vk = _parse_key_spec(payload.get("key"), payload.get("modifiers"))
    except _BlockedShortcutError as exc:
        return _err(action, "SYSTEM_SHORTCUT_BLOCKED", str(exc), status=403)
    except ValueError as exc:
        return _err(action, "INVALID_KEY", str(exc))
    window, err = _gate_mutating(payload, backend, action)
    if err is not None:
        return err
    fresh, _, err = _revalidate_before_send(payload, backend, action, window, need_point=False)
    if err is not None:
        return err
    err = _send(backend, action, _key_events(modifier_vks, main_vk))
    if err is not None:
        return err
    data = {"key": str(payload.get("key")), "windowId": fresh["windowId"], "pid": fresh["pid"]}
    return _ok(action, data=data, windowId=fresh["windowId"], pid=fresh["pid"])


def _do_scroll(payload: Dict[str, Any], backend: Any, action: str) -> Dict[str, Any]:
    dx_raw = payload.get("dx", payload.get("deltaX", 0))
    dy_raw = payload.get("dy", payload.get("deltaY", 0))
    dx, dy = _as_int(dx_raw), _as_int(dy_raw)
    if dx is None or dy is None:
        return _err(action, "INVALID_SCROLL", "dx/dy (or deltaX/deltaY) must be numbers")
    window, err = _gate_mutating(payload, backend, action)
    if err is not None:
        return err
    vert_notches = _scroll_notches(dy)
    horiz_notches = _scroll_notches(dx)
    data: Dict[str, Any] = {
        "dx": dx, "dy": dy,
        "verticalNotches": vert_notches, "horizontalNotches": horiz_notches,
        "directionY": "down" if dy > 0 else ("up" if dy < 0 else "none"),
        "windowId": window["windowId"], "pid": window["pid"],
    }
    if dx == 0 and dy == 0:
        return _ok(action, data=data, windowId=window["windowId"], pid=window["pid"])
    has_point = payload.get("x") is not None or payload.get("centerX") is not None
    point = None
    virt_rect = None
    if has_point:
        point, err = _resolve_point(payload, backend, action, window, required=True)
        if err is not None:
            return err
        virt, err = _call_backend(action, backend.virtual_screen)
        if err is not None:
            return err
        virt_rect = _rect(virt) if isinstance(virt, dict) else None
        if virt_rect is None:
            return _err(action, "NO_DESKTOP", "no virtual screen is available for absolute pointer input",
                        status=503)
        err = _check_window_at_point(backend, action, window, point)
        if err is not None:
            return err
        err = _send(backend, action, [_mouse_move_event(point[0], point[1], virt_rect)])
        if err is not None:
            return err
        err = _verify_pointer(backend, action, point)
        if err is not None:
            return err
        fresh, fresh_point, err = _revalidate_before_send(
            payload, backend, action, window, point=point, need_point=True)
        if err is not None:
            return err
        window, point = fresh, fresh_point
        data["x"], data["y"] = point
        data["windowId"], data["pid"] = window["windowId"], window["pid"]
    else:
        fresh, _, err = _revalidate_before_send(payload, backend, action, window, need_point=False)
        if err is not None:
            return err
        window = fresh
    events: List[Dict[str, Any]] = []
    if horiz_notches:
        events.append({"kind": "mouse_wheel", "horizontal": True,
                       "data": horiz_notches * _WHEEL_DELTA if dx > 0 else -horiz_notches * _WHEEL_DELTA})
    if vert_notches:
        # Windows MOUSEEVENTF_WHEEL: positive = up.  Payload positive dy = down.
        events.append({"kind": "mouse_wheel", "horizontal": False,
                       "data": -vert_notches * _WHEEL_DELTA if dy > 0 else vert_notches * _WHEEL_DELTA})
    err = _send(backend, action, events)
    if err is not None:
        return err
    return _ok(action, data=data, windowId=window["windowId"], pid=window["pid"])


def perform(payload: Dict[str, Any], backend: Optional[Any] = None) -> Dict[str, Any]:
    """Execute one dispatcher payload.  Never raises; always returns a dict."""
    if not isinstance(payload, dict):
        return _err(None, "INVALID_PAYLOAD", "payload must be an object")
    action_raw = payload.get("action")
    action = str(action_raw).strip().lower() if isinstance(action_raw, str) else ""
    # Consent gate first, for every action dispatched through perform().
    # (capabilities() above is the pure, ungated discovery entry point.)
    if payload.get("hostControlAllowed") is not True:
        result = _err(action or None, "HOST_CONTROL_DISABLED", _HOST_PERMISSION_ERROR, status=403)
        return result
    if not action:
        return _err(None, "ACTION_REQUIRED", "action is required")
    if action not in ACTIONS:
        return _err(action, "UNKNOWN_ACTION",
                    f"unknown or unsupported action '{action}'; supported: {', '.join(ACTIONS)}")

    # On a non-Windows host with the real (non-injected) backend, the
    # capabilities action still returns pure metadata (tools all False);
    # every desktop action fails below with PLATFORM_UNSUPPORTED from the
    # backend, with no OS calls attempted.
    backend = _resolve_backend(backend)

    try:
        if action == "capabilities":
            caps = capabilities(backend)
            caps["action"] = "capabilities"
            return caps
        if action == "screenshot":
            return _do_screenshot(payload, backend, action)
        if action == "active_window":
            return _do_active_window(backend, action)
        if action == "list_windows":
            return _do_list_windows(backend, action)
        if action == "move":
            return _do_move(payload, backend, action)
        if action == "click":
            return _do_click(payload, backend, action, double=False)
        if action == "double_click":
            return _do_click(payload, backend, action, double=True)
        if action == "type":
            return _do_type(payload, backend, action)
        if action == "key":
            return _do_key(payload, backend, action)
        if action == "scroll":
            return _do_scroll(payload, backend, action)
    except Exception as exc:  # perform() must never raise into the dispatcher
        return _err(action, "BACKEND_ERROR", f"{type(exc).__name__}: {exc}", status=503)
    return _err(action, "UNKNOWN_ACTION", f"unknown action '{action}'")


if __name__ == "__main__":
    import json

    print(json.dumps(capabilities(), indent=2))