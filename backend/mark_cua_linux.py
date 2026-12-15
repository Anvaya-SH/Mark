#!/usr/bin/env python3
"""Linux platform support for Mark Computer Use (dispatcher-aligned).

Interface:
    capabilities() -> {"ok": True, "platform": "linux", "actions": [...], "tools": {...}}
    perform(payload: dict) -> {"ok": bool, "error"?: str, "data"?: ..., "imageBase64"?: str, "width"?: int, "height"?: int}

capabilities() is pure discovery (which/exists/glob only): it never
captures the screen, sends input, or installs anything, and reports
tool presence as booleans.

perform() requires payload["hostControlAllowed"] is True for every
action except the read-only "capabilities" action (mirrors the bridge
gate in backend/computer_use_bridge.py).  Supported actions, and no
others: capabilities, screenshot, ocr_screen, active_window,
list_windows, list_workspaces, move, click, double_click, type, key,
scroll (dx/dy).

Mutating/input actions (move, click, double_click, type, key, scroll)
additionally require the dispatcher-verified, Node-signed target:
payload["targetAttestation"] = {"windowId": <str>, "pid": <int>},
copied to top-level payload["windowId"]/<["pid"] when present.
perform() rechecks that exact target against a live OS window listing
(id + pid must match the same window) before any input is sent, and
refuses on any mismatch, absence, or unverifiable listing (fail
closed).  No focus stealing: every input action requires the attested
window to already be the live foreground/focused window in the OS
listing; if it is not focused, or focus cannot be verified, input is
refused and its focus is never changed.  Pixel input additionally
requires a verified delivery channel and a point verified to belong
to the attested window: inside its bounds and inside no other listed
window (overlay/other-window check, fail-closed on unknown geometry).
Verified channels are only X11 xdotool (server-owned absolute
coords), Hyprland movecursor, and sway seat cursor warp.  Niri pixel
input is prohibited in this adapter: Niri exposes no verified warp
or capture attestation here, and a ydotool calibration is not capture
attestation, so calibration never enables Niri pixel events.
ydotool absolute moves are never sent.  Typed text is sent only as a
single argv element after "--" (never via a shell), control sequences
are rejected, and key chords are allowlisted (no Super/Meta global
shortcuts, no Alt-Tab/F4, no Ctrl-Alt chords, no leading-dash or
option-like keys).

Backends by session: Niri/Hyprland/sway (wlroots) via their IPC tools
plus grim/wtype/ydotool; X11 (any desktop) via xdotool/wmctrl plus
maim/scrot/gnome-screenshot; KDE Wayland screenshot via spectacle
only; GNOME Wayland reports unsupported for capture/window/input
(Mutter exposes no wlr-screencopy, virtual keyboard, or public
window-listing API used here).  Unsupported cases fail with an
actionable error string.  This module installs nothing and bypasses
no permission/portal flow.  External effects go through module-level
_run_cmd/_popen so tests mock subprocess/backends; import is inert.
"""

from __future__ import annotations

import base64
import csv
import glob
import io
import json
import math
import os
import re
import shlex
import shutil
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

__all__ = ["capabilities", "perform"]

HOST_PERMISSION_ERROR = (
    "Host computer control is disabled - enable explicit permission in Settings > Computer Use"
)

# Dispatcher actions only, in contract order. "capabilities" is read-only.
ACTIONS = [
    "capabilities",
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
]
_MUTATING = ("move", "click", "double_click", "type", "key", "scroll")

_TOOL_NAMES = [
    "niri", "hyprctl", "swaymsg", "wmctrl", "xdotool",
    "grim", "spectacle", "maim", "scrot", "gnome-screenshot",
    "ydotool", "ydotoold", "wtype", "tesseract",
]
_TOOL_FALLBACKS = {name: "/usr/bin/" + name for name in _TOOL_NAMES}

_MAX_COORD = 20000
_MAX_TEXT_LEN = 10000
_MAX_KEY_LEN = 200


# ---------------------------------------------------------------- primitives
def _is_linux():
    return sys.platform.startswith("linux")


def _find_binary(name, fallback=None):
    found = shutil.which(name)
    if found:
        return found
    if fallback and os.path.exists(fallback) and os.access(fallback, os.X_OK):
        return fallback
    return None


def _exists(path):
    return os.path.exists(path)


def _is_dir(path):
    return os.path.isdir(path)


def _listdir(path):
    try:
        return sorted(os.listdir(path))
    except OSError:
        return []


def _glob(pattern):
    return sorted(glob.glob(pattern))


def _is_writable(path):
    return os.access(path, os.W_OK)


def _sleep(seconds):
    time.sleep(seconds)


class _Completed:
    __slots__ = ("returncode", "stdout", "stderr")

    def __init__(self, returncode, stdout="", stderr=""):
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


def _run_cmd(args, env=None, input_text=None, timeout=10.0):
    try:
        res = subprocess.run(
            [str(a) for a in args], env=env, input=input_text,
            capture_output=True, text=True, timeout=timeout, check=False,
        )
        return _Completed(res.returncode, res.stdout or "", res.stderr or "")
    except subprocess.TimeoutExpired:
        return _Completed(-1, "", "command timed out: " + (str(args[0]) if args else ""))
    except OSError as exc:
        return _Completed(127, "", str(exc))


def _popen(args, env=None):
    return subprocess.Popen(
        [str(a) for a in args], env=env, stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL, start_new_session=True,
    )


def _tool(name):
    return _find_binary(name, _TOOL_FALLBACKS.get(name))


def _ok(data=None, **extra):
    out = {"ok": True}
    if data is not None:
        out["data"] = data
    for key in ("imageBase64", "width", "height"):
        if key in extra and extra[key] is not None:
            out[key] = extra[key]
    return out


def _fail(error):
    return {"ok": False, "error": str(error)}


# ---------------------------------------------------------------- discovery
def _runtime_dir(env):
    if env.get("XDG_RUNTIME_DIR"):
        return env["XDG_RUNTIME_DIR"]
    try:
        uid = os.getuid()
    except AttributeError:
        uid = 1000
    return "/run/user/" + str(uid)


def _build_env():
    env = dict(os.environ)
    runtime = _runtime_dir(env)
    env["XDG_RUNTIME_DIR"] = runtime
    if not env.get("WAYLAND_DISPLAY"):
        for candidate in ("wayland-1", "wayland-0"):
            if _exists(os.path.join(runtime, candidate)):
                env["WAYLAND_DISPLAY"] = candidate
                break
    if not env.get("NIRI_SOCKET"):
        socks = _glob(os.path.join(runtime, "niri.*.sock"))
        if socks:
            env["NIRI_SOCKET"] = socks[0]
    if not env.get("HYPRLAND_INSTANCE_SIGNATURE"):
        for base in (os.path.join(runtime, "hypr"), "/tmp/hypr"):
            if _is_dir(base):
                entries = [d for d in _listdir(base) if _is_dir(os.path.join(base, d))]
                if entries:
                    env["HYPRLAND_INSTANCE_SIGNATURE"] = entries[0]
                    break
    if not env.get("SWAYSOCK"):
        socks = _glob(os.path.join(runtime, "sway-ipc.*.sock"))
        if socks:
            env["SWAYSOCK"] = socks[0]
    if not env.get("YDOTOOL_SOCKET"):
        for sock in (os.path.join(runtime, ".ydotool_socket"), "/tmp/.ydotool_socket"):
            if _exists(sock):
                env["YDOTOOL_SOCKET"] = sock
                break
    return env


def _classify_desktop(env):
    probe = " ".join(str(env.get(k) or "") for k in
                     ("XDG_CURRENT_DESKTOP", "DESKTOP_SESSION", "XDG_SESSION_DESKTOP")).lower()
    if "hyprland" in probe:
        return "hyprland"
    if "niri" in probe:
        return "niri"
    if "sway" in probe:
        return "sway"
    if "cosmic" in probe:
        return "cosmic"
    if "kde" in probe or "plasma" in probe or env.get("KDE_FULL_SESSION"):
        return "kde"
    if "gnome" in probe or env.get("GNOME_DESKTOP_SESSION_ID"):
        return "gnome"
    if "xfce" in probe:
        return "xfce"
    return "unknown"


# No calibration-based pixel path exists: a calibration constant is not
# capture/target attestation, so it can never enable pixel input.


def _discover():
    env = _build_env()
    tools = {name: _tool(name) for name in _TOOL_NAMES}
    raw_session = str(env.get("XDG_SESSION_TYPE") or "").strip().lower()
    if raw_session in ("wayland", "x11", "tty"):
        session_type = raw_session
    elif env.get("WAYLAND_DISPLAY"):
        session_type = "wayland"
    elif env.get("DISPLAY"):
        session_type = "x11"
    else:
        session_type = "unknown"
    desktop = _classify_desktop(env)
    if env.get("NIRI_SOCKET") or (desktop == "niri" and tools.get("niri")):
        compositor = "niri"
    elif env.get("HYPRLAND_INSTANCE_SIGNATURE") or (desktop == "hyprland" and tools.get("hyprctl")):
        compositor = "hyprland"
    elif env.get("SWAYSOCK") or (desktop == "sway" and tools.get("swaymsg")):
        compositor = "sway"
    elif session_type == "wayland" and desktop == "kde":
        compositor = "kde"
    elif session_type == "wayland" and desktop == "gnome":
        compositor = "gnome"
    elif session_type == "x11":
        compositor = "x11"
    elif session_type == "wayland":
        compositor = "wayland"
    else:
        compositor = "unknown"
    return {
        "env": env, "session_type": session_type, "desktop": desktop,
        "compositor": compositor, "tools": tools,
        "wayland": bool(env.get("WAYLAND_DISPLAY")), "display": bool(env.get("DISPLAY")),
        "uinput_writable": _exists("/dev/uinput") and _is_writable("/dev/uinput"),
        "runtime_dir": env["XDG_RUNTIME_DIR"],
    }


def _screenshot_backend(disc):
    """Returns (backend_name_or_None, supports_region)."""
    tools, comp, st = disc["tools"], disc["compositor"], disc["session_type"]
    if st == "wayland" and comp != "gnome" and tools.get("grim"):
        return "grim", True
    if comp == "kde" and tools.get("spectacle"):
        return "spectacle", False
    if st == "x11":
        if tools.get("maim"):
            return "maim", True
        if tools.get("scrot"):
            return "scrot", True
        if tools.get("gnome-screenshot"):
            return "gnome-screenshot", False
    return None, False


def _window_backend(disc):
    tools, comp, st = disc["tools"], disc["compositor"], disc["session_type"]
    if comp == "niri" and tools.get("niri"):
        return "niri"
    if comp == "hyprland" and tools.get("hyprctl"):
        return "hyprctl"
    if comp == "sway" and tools.get("swaymsg"):
        return "swaymsg"
    if st == "x11" and tools.get("wmctrl"):
        return "x11-wmctrl"
    if st == "x11" and tools.get("xdotool"):
        return "x11-xdotool"
    return None


def _pixel_channels(disc):
    """(move_channel, click_channel) with verified mapping only."""
    tools, comp, st = disc["tools"], disc["compositor"], disc["session_type"]
    if st == "x11" and tools.get("xdotool"):
        return "xdotool", "xdotool"
    if comp == "hyprland" and tools.get("hyprctl"):
        return "hyprctl", ("ydotool" if tools.get("ydotool") else None)
    if comp == "sway" and tools.get("swaymsg"):
        return "swaymsg", ("ydotool" if tools.get("ydotool") else None)
    # Niri and every other Wayland compositor: no verified pixel channel.
    # (ydotool absolute moves are never used; calibration is not attestation.)
    return None, None


def _keyboard_backends(disc):
    tools, comp, st = disc["tools"], disc["compositor"], disc["session_type"]
    if st == "x11" and tools.get("xdotool"):
        return "xdotool", "xdotool"
    if comp == "gnome" and st == "wayland":
        return None, None
    if tools.get("wtype"):
        return "wtype", "wtype"
    if tools.get("ydotool"):
        return "ydotool", None
    return None, None


def capabilities():
    """Pure discovery: no capture, no input, no installs."""
    if not _is_linux():
        return {"ok": False, "platform": sys.platform, "actions": [],
                "tools": {name: False for name in _TOOL_NAMES}}
    disc = _discover()
    tools_bool = {name: bool(disc["tools"].get(name)) for name in _TOOL_NAMES}
    shot, _region = _screenshot_backend(disc)
    win = _window_backend(disc)
    move_ch, click_ch = _pixel_channels(disc)
    type_ch, key_ch = _keyboard_backends(disc)
    supported = ["capabilities"]
    if shot:
        supported.append("screenshot")
        if disc["tools"].get("tesseract"):
            supported.append("ocr_screen")
    if win:
        supported += ["active_window", "list_windows", "list_workspaces"]
        if move_ch:
            supported.append("move")
        if move_ch and click_ch:
            supported += ["click", "double_click"]
        if move_ch and click_ch:
            supported.append("scroll")
        if type_ch:
            supported.append("type")
        if key_ch:
            supported.append("key")
    actions = [a for a in ACTIONS if a in supported]
    return {"ok": True, "platform": "linux", "actions": actions, "tools": tools_bool}


# ---------------------------------------------------------------- validation
def _coerce_int(value, lo, hi):
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        num = float(value)
    elif isinstance(value, str) and re.fullmatch(r"-?\d+(?:\.\d+)?", value.strip()):
        num = float(value.strip())
    else:
        return None
    if not math.isfinite(num) or num < lo or num > hi:
        return None
    return int(round(num))


def _coerce_point(payload):
    x = _coerce_int(payload.get("x"), 0, _MAX_COORD)
    y = _coerce_int(payload.get("y"), 0, _MAX_COORD)
    if x is None or y is None:
        return None
    return x, y


def _coerce_region(region):
    if region is None:
        return None
    if not isinstance(region, dict):
        return False
    vals = [_coerce_int(region.get("x"), 0, _MAX_COORD), _coerce_int(region.get("y"), 0, _MAX_COORD),
            _coerce_int(region.get("width"), 1, _MAX_COORD), _coerce_int(region.get("height"), 1, _MAX_COORD)]
    if any(v is None for v in vals):
        return False
    return {"x": vals[0], "y": vals[1], "width": vals[2], "height": vals[3]}


def _num(value):
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)) and math.isfinite(float(value)):
        return int(value)
    if isinstance(value, str) and re.fullmatch(r"-?\d+", value.strip()):
        return int(value.strip())
    return None


def _norm_xid(value):
    text = str(value).strip().lower()
    if re.fullmatch(r"0x[0-9a-f]+", text):
        return hex(int(text, 16))
    if re.fullmatch(r"\d+", text):
        return hex(int(text))
    return text


def _id_equal(a, b):
    if a is None or b is None:
        return False
    sa, sb = str(a).strip(), str(b).strip()
    if sa == sb:
        return True
    return _norm_xid(sa) == _norm_xid(sb)


# ---------------------------------------------------------------- windows
def _normalize_window(raw, workspace=None):
    wid = raw.get("address", raw.get("id", raw.get("con_id", raw.get("windowId", raw.get("window_id")))))
    app = raw.get("app_id", raw.get("appId", raw.get("class", raw.get("wm_class", raw.get("wmClass", "")))))
    if not app and isinstance(raw.get("window_properties"), dict):
        app = raw["window_properties"].get("class", "")
    x = _num(raw.get("x")); y = _num(raw.get("y"))
    w = _num(raw.get("width")); h = _num(raw.get("height"))
    if isinstance(raw.get("at"), (list, tuple)) and len(raw["at"]) >= 2:
        x, y = _num(raw["at"][0]), _num(raw["at"][1])
    if isinstance(raw.get("size"), (list, tuple)) and len(raw["size"]) >= 2:
        w, h = _num(raw["size"][0]), _num(raw["size"][1])
    layout = raw.get("layout") if isinstance(raw.get("layout"), dict) else {}
    if (x is None or y is None) and isinstance(layout.get("window_pos"), (list, tuple)) and len(layout["window_pos"]) >= 2:
        x, y = _num(layout["window_pos"][0]), _num(layout["window_pos"][1])
    if (w is None or h is None) and isinstance(layout.get("window_size"), (list, tuple)) and len(layout["window_size"]) >= 2:
        w, h = _num(layout["window_size"][0]), _num(layout["window_size"][1])
    rect = raw.get("rect") if isinstance(raw.get("rect"), dict) else {}
    x = _num(rect.get("x")) if x is None else x
    y = _num(rect.get("y")) if y is None else y
    w = _num(rect.get("width")) if w is None else w
    h = _num(rect.get("height")) if h is None else h
    ws = workspace
    if ws is None:
        raw_ws = raw.get("workspace", raw.get("workspace_id"))
        ws = raw_ws.get("name", raw_ws.get("id")) if isinstance(raw_ws, dict) else raw_ws
    focused = raw.get("focused")
    return {
        "id": str(wid) if wid is not None else None,
        "pid": _num(raw.get("pid")),
        "app_id": str(app or ""),
        "title": str(raw.get("title", raw.get("name", "")) or ""),
        "x": x, "y": y, "width": w, "height": h,
        "focused": focused if isinstance(focused, bool) else None,
        "workspace": ws,
    }


def _public_window(win):
    out = {"windowId": str(win.get("id")) if win.get("id") is not None else ""}
    if isinstance(win.get("pid"), int):
        out["pid"] = int(win["pid"])
    out["appId"] = win.get("app_id") or ""
    out["title"] = win.get("title") or ""
    out["x"] = win.get("x"); out["y"] = win.get("y")
    out["width"] = win.get("width"); out["height"] = win.get("height")
    out["focused"] = win.get("focused")
    out["workspace"] = win.get("workspace")
    return out


def _run_json(args, disc, timeout=5.0):
    res = _run_cmd(args, env=disc["env"], timeout=timeout)
    if res.returncode != 0:
        return None, res
    text = (res.stdout or "").strip()
    try:
        return (json.loads(text) if text else None), res
    except json.JSONDecodeError:
        return None, res


def _list_windows(disc, backend, need_focus=False):
    """Returns (raw, windows, error_str_or_None)."""
    tools, env = disc["tools"], disc["env"]
    if backend == "niri":
        data, res = _run_json([tools["niri"], "msg", "--json", "windows"], disc)
        if data is None:
            return None, [], (res.stderr or res.stdout or "niri msg windows failed").strip()
        wins = [_normalize_window(w) for w in data if isinstance(w, dict)] if isinstance(data, list) else []
        if need_focus:
            fdata, _r = _run_json([tools["niri"], "msg", "--json", "focused-window"], disc)
            fid = str(fdata["id"]) if isinstance(fdata, dict) and fdata.get("id") is not None else None
            for w in wins:
                w["focused"] = (str(w.get("id")) == fid) if fid is not None else None
        return data, wins, None
    if backend == "hyprctl":
        data, res = _run_json([tools["hyprctl"], "clients", "-j"], disc)
        if data is None:
            return None, [], (res.stderr or res.stdout or "hyprctl clients failed").strip()
        wins = [_normalize_window(w) for w in data if isinstance(w, dict)] if isinstance(data, list) else []
        return data, wins, None
    if backend == "swaymsg":
        data, res = _run_json([tools["swaymsg"], "-t", "get_tree"], disc)
        if data is None:
            return None, [], (res.stderr or res.stdout or "swaymsg get_tree failed").strip()
        wins = []
        def walk(node, ws_name):
            if not isinstance(node, dict):
                return
            cur = node.get("name", ws_name) if node.get("type") == "workspace" else ws_name
            if "app_id" in node or "window_properties" in node or node.get("window") is not None:
                wins.append(_normalize_window(node, workspace=cur))
                return
            for child in node.get("nodes") or []:
                walk(child, cur)
        walk(data, None)
        return data, wins, None
    if backend == "x11-wmctrl":
        res = _run_cmd([tools["wmctrl"], "-lGxp"], env=env, timeout=5.0)
        if res.returncode != 0:
            return None, [], (res.stderr or res.stdout or "wmctrl -lGxp failed").strip()
        wins = []
        for line in (res.stdout or "").splitlines():
            parts = line.split(None, 8)
            if len(parts) < 9:
                continue
            wid, desk, x, y, w, h, pid, cls, title = parts[:9]
            wins.append({"id": wid.lower(), "pid": _num(pid), "app_id": cls, "title": title,
                         "x": _num(x), "y": _num(y), "width": _num(w), "height": _num(h),
                         "focused": None, "workspace": _num(desk)})
        if need_focus and tools.get("xdotool"):
            fres = _run_cmd([tools["xdotool"], "getactivewindow"], env=env, timeout=5.0)
            if fres.returncode == 0 and (fres.stdout or "").strip():
                fid = _norm_xid(fres.stdout.strip())
                for w in wins:
                    w["focused"] = (_norm_xid(str(w.get("id"))) == fid)
        return res.stdout.strip(), wins, None
    if backend == "x11-xdotool":
        res = _run_cmd([tools["xdotool"], "search", "--all", "--onlyvisible", "."], env=env, timeout=5.0)
        if res.returncode != 0:
            return None, [], (res.stderr or res.stdout or "xdotool search failed").strip()
        wins = []
        for line in (res.stdout or "").splitlines():
            wid = _norm_xid(line.strip())
            if not wid:
                continue
            def out_of(cmd):
                r = _run_cmd(cmd, env=env, timeout=5.0)
                return (r.stdout or "").strip() if r.returncode == 0 else ""
            geo = out_of([tools["xdotool"], "getwindowgeometry", wid])
            m = re.search(r"Geometry:\s*(\d+)x(\d+)", geo)
            p = re.search(r"Position:\s*(-?\d+),(-?\d+)", geo)
            wins.append({
                "id": wid, "pid": _num(out_of([tools["xdotool"], "getwindowpid", wid])),
                "app_id": out_of([tools["xdotool"], "getwindowclassname", wid]),
                "title": out_of([tools["xdotool"], "getwindowname", wid]),
                "x": int(p.group(1)) if p else None, "y": int(p.group(2)) if p else None,
                "width": int(m.group(1)) if m else None, "height": int(m.group(2)) if m else None,
                "focused": None, "workspace": None,
            })
        if need_focus:
            fres = _run_cmd([tools["xdotool"], "getactivewindow"], env=env, timeout=5.0)
            if fres.returncode == 0 and (fres.stdout or "").strip():
                fid = _norm_xid(fres.stdout.strip())
                for w in wins:
                    w["focused"] = (_norm_xid(str(w.get("id"))) == fid)
        return res.stdout.strip(), wins, None
    return None, [], "unsupported window backend: " + str(backend)


# Focus is never stolen or changed by this module: there is deliberately
# no focus-a-window helper. Input requires the attested window to already
# be the live foreground/focused window (see _recheck_attested).

def _attestation(payload):
    """Validate dispatcher attestation shape. Returns (windowId_str, pid_int, error)."""
    att = payload.get("targetAttestation")
    if not isinstance(att, dict):
        return None, None, ("targetAttestation {windowId:string, pid:int} is required for input actions; "
                            "input refused (no unverified target)")
    wid = att.get("windowId")
    pid = att.get("pid")
    if not isinstance(wid, str) or not wid.strip():
        return None, None, "targetAttestation.windowId must be a non-empty string; input refused"
    if isinstance(pid, bool) or not isinstance(pid, int) or pid <= 0:
        return None, None, "targetAttestation.pid must be a positive int; input refused"
    if "windowId" in payload and payload.get("windowId") is not None:
        top = payload.get("windowId")
        if not isinstance(top, str) or not _id_equal(top, wid):
            return None, None, "top-level windowId does not match targetAttestation.windowId; input refused"
    if "pid" in payload and payload.get("pid") is not None:
        top_pid = payload.get("pid")
        if isinstance(top_pid, bool) or not isinstance(top_pid, int) or top_pid != pid:
            return None, None, "top-level pid does not match targetAttestation.pid; input refused"
    return wid.strip(), int(pid), None


def _recheck_attested(disc, backend, payload, action):
    """Exact live-foreground recheck. Returns (window, wins, error_str).

    The attested id+pid must match the same window in the current OS
    listing AND that window must already be the live foreground/focused
    window. Focus is never stolen or changed: an unfocused or
    focus-unverifiable attested window is refused fail-closed.
    """
    wid, pid, aerr = _attestation(payload)
    if aerr:
        return None, [], aerr
    _raw, wins, lerr = _list_windows(disc, backend, need_focus=True)
    if lerr:
        return None, [], ("cannot verify attested target against the OS window listing (" + lerr +
                      "); input refused - check the compositor session/tools, then retry")
    matches = [w for w in wins if _id_equal(w.get("id"), wid)]
    if not matches:
        return None, wins, ("attested windowId " + wid + " was not found in the current OS window listing; "
                      "input refused - re-verify the target (active_window/list_windows) and retry")
    win = next((w for w in matches if w.get("pid") == pid), None)
    if win is None:
        return None, wins, ("attested target pid mismatch for windowId " + wid +
                      " (OS listing reports a different pid); input refused")
    if win.get("focused") is None:
        return None, wins, ("cannot verify live foreground identity: the OS listing does not report "
                            "focus for the attested window; input refused fail-closed - use a listing "
                            "with focus (Niri/Hyprland/sway, X11+xdotool)")
    if win.get("focused") is not True:
        return None, wins, ("attested window is not the live foreground/focused window; input refused "
                            "(focus is never stolen by this module - focus the attested window first, "
                            "then retry)")
    return win, wins, None


def _point_check(disc, win, wins, x, y):
    """Verify the point belongs solely to the attested window.

    Error_str_or_None. Unknown geometry anywhere (target or any other
    listed window) fails closed, as does a point inside the target
    bounds but also inside any other listed window (overlay/other
    window covering the point must never receive the event).
    """
    wx, wy, ww, wh = win.get("x"), win.get("y"), win.get("width"), win.get("height")
    if None in (wx, wy, ww, wh) or ww <= 0 or wh <= 0:
        return ("cannot verify the point belongs to the attested window: its bounds are unavailable "
                "from this compositor; pixel input refused fail-closed")
    if not (wx <= x < wx + ww and wy <= y < wy + wh):
        return ("target point (%d,%d) is outside the attested window bounds (%d,%d %dx%d); input refused"
                % (x, y, wx, wy, ww, wh))
    for other in wins or []:
        if _id_equal(other.get("id"), win.get("id")) and other.get("pid") == win.get("pid"):
            continue
        ox, oy = other.get("x"), other.get("y")
        ow, oh = other.get("width"), other.get("height")
        if None in (ox, oy, ow, oh) or ow <= 0 or oh <= 0:
            return ("cannot verify the point belongs solely to the attested window: another listed "
                    "window has unknown bounds; pixel input refused fail-closed")
        if ox <= x < ox + ow and oy <= y < oy + oh:
            label = other.get("title") or other.get("app_id") or other.get("id")
            return ("target point (%d,%d) is also inside another window (%s) that may cover the "
                    "attested window (overlay/other window); pixel input refused fail-closed"
                    % (x, y, label))
    return None


def _attested_data(win):
    return {"windowId": str(win.get("id")), "pid": win.get("pid")}


# ---------------------------------------------------------------- input primitives
def _ensure_ydotool_socket(disc):
    env = disc["env"]
    existing = env.get("YDOTOOL_SOCKET")
    if existing and _exists(existing):
        return existing
    runtime_sock = os.path.join(disc["runtime_dir"], ".ydotool_socket")
    if _exists(runtime_sock):
        return runtime_sock
    ydotoold = disc["tools"].get("ydotoold")
    if not ydotoold or not disc["uinput_writable"]:
        return None
    try:
        _popen([ydotoold, "--socket-path", runtime_sock, "--socket-perm", "0600"], env=env)
    except OSError:
        return None
    for _i in range(20):
        if _exists(runtime_sock):
            return runtime_sock
        _sleep(0.05)
    return runtime_sock if _exists(runtime_sock) else None


def _pixel_move(disc, channel, x, y):
    tools, env = disc["tools"], disc["env"]
    if channel == "hyprctl":
        res = _run_cmd([tools["hyprctl"], "dispatch", "movecursor", str(x), str(y)], env=env, timeout=5.0)
    elif channel == "swaymsg":
        res = _run_cmd([tools["swaymsg"], "seat * cursor set %d %d" % (x, y)], env=env, timeout=5.0)
    elif channel == "xdotool":
        res = _run_cmd([tools["xdotool"], "mousemove", "--sync", str(x), str(y)], env=env, timeout=8.0)
    else:
        return False, "no verified pointer-move channel for this session"
    if res.returncode != 0:
        return False, (res.stderr or res.stdout or "pointer move failed").strip()
    return True, ""


def _pixel_click(disc, channel, button, double):
    tools, env = disc["tools"], disc["env"]
    if channel == "xdotool":
        num = {"left": "1", "right": "3", "middle": "2"}.get(button, "1")
        cmd = [tools["xdotool"], "click"]
        if double:
            cmd += ["--repeat", "2"]
        cmd.append(num)
        res = _run_cmd(cmd, env=env, timeout=8.0)
    elif channel == "ydotool":
        _ensure_ydotool_socket(disc)
        code = {"left": "0xC0", "right": "0xC1", "middle": "0xC2"}.get(button, "0xC0")
        cmd = [tools["ydotool"], "click"]
        if double:
            cmd += ["-r", "2", "-D", "45"]
        cmd.append(code)
        res = _run_cmd(cmd, env=env, timeout=8.0)
    else:
        return False, "no verified click channel for this session"
    if res.returncode != 0:
        return False, (res.stderr or res.stdout or "click failed").strip()
    return True, ""


_WTYPE_KEYS = {"enter": "Return", "return": "Return", "esc": "Escape", "escape": "Escape",
               "tab": "Tab", "backspace": "BackSpace", "space": "space", "up": "Up",
               "down": "Down", "left": "Left", "right": "Right", "home": "Home",
               "end": "End", "pageup": "Page_Up", "pagedown": "Page_Down", "delete": "Delete"}
_WTYPE_MODS = {"ctrl": "ctrl", "control": "ctrl", "alt": "alt", "shift": "shift"}


def _do_type(disc, channel, text):
    tools, env = disc["tools"], disc["env"]
    if channel == "wtype":
        res = _run_cmd([tools["wtype"], "--", text], env=env, timeout=10.0)
    elif channel == "xdotool":
        res = _run_cmd([tools["xdotool"], "type", "--clearmodifiers", "--delay", "12", "--", text],
                       env=env, timeout=15.0)
    elif channel == "ydotool":
        _ensure_ydotool_socket(disc)
        res = _run_cmd([tools["ydotool"], "type", "--", text], env=env, timeout=10.0)
    else:
        return False, "no keyboard type channel for this session"
    if res.returncode != 0:
        return False, (res.stderr or res.stdout or "type failed").strip()
    return True, ""


def _do_key(disc, channel, key):
    tools, env = disc["tools"], disc["env"]
    if channel == "xdotool":
        # key arrives already allowlist-normalized: modifiers lower-case,
        # main keysym in canonical case (never lowercased here).
        parts = ["ctrl" if p.strip().lower() == "control" else p.strip()
                 for p in key.split("+") if p.strip()]
        res = _run_cmd([tools["xdotool"], "key", "--clearmodifiers", "+".join(parts)], env=env, timeout=5.0)
    elif channel == "wtype":
        parts = [p.strip() for p in key.split("+") if p.strip()]
        if len(parts) > 1:
            cmd = [tools["wtype"]]; mods = []
            for m in parts[:-1]:
                mapped = _WTYPE_MODS.get(m.lower(), m.lower()); mods.append(mapped)
                cmd += ["-M", mapped]
            main = parts[-1]
            cmd += ["-k", _WTYPE_KEYS.get(main.lower(), main)]
            for mapped in reversed(mods):
                cmd += ["-m", mapped]
            res = _run_cmd(cmd, env=env, timeout=5.0)
        else:
            res = _run_cmd([tools["wtype"], "-k", _WTYPE_KEYS.get(key.strip().lower(), key.strip())],
                           env=env, timeout=5.0)
    elif channel == "ydotool":
        return False, "ydotool key-by-name is unsupported (use wtype on Wayland or xdotool on X11)"
    else:
        return False, "no keyboard key channel for this session"
    if res.returncode != 0:
        return False, (res.stderr or res.stdout or "key failed").strip()
    return True, ""


# ---------------------------------------------------------------- capture
def _parse_png_dimensions(data):
    if len(data) >= 24 and data[:8] == b"\x89PNG\r\n\x1a\n" and data[12:16] == b"IHDR":
        w, h = struct.unpack(">II", data[16:24])
        return int(w), int(h)
    return None, None


def _temp_png(prefix):
    fd, path = tempfile.mkstemp(prefix=prefix, suffix=".png")
    os.close(fd)
    return path


def _capture_png(disc, backend, region):
    tools, env = disc["tools"], disc["env"]
    tmp = _temp_png("mark-cua-linux-shot-")
    try:
        if backend == "grim":
            cmd = [tools["grim"], "-t", "png"]
            if region:
                cmd += ["-g", "%d,%d %dx%d" % (region["x"], region["y"], region["width"], region["height"])]
            cmd.append(tmp)
        elif backend == "spectacle":
            cmd = [tools["spectacle"], "--background", "--nonotify", "-o", tmp]
        elif backend == "maim":
            cmd = [tools["maim"]]
            if region:
                cmd += ["-g", "%dx%d+%d+%d" % (region["width"], region["height"], region["x"], region["y"])]
            cmd.append(tmp)
        elif backend == "scrot":
            cmd = [tools["scrot"]]
            if region:
                cmd += ["-a", "%d,%d,%d,%d" % (region["x"], region["y"], region["width"], region["height"])]
            cmd.append(tmp)
        elif backend == "gnome-screenshot":
            cmd = [tools["gnome-screenshot"], "-f", tmp]
        else:
            return None, "no screenshot backend for this session"
        res = _run_cmd(cmd, env=env, timeout=10.0)
        if res.returncode != 0:
            return None, "%s failed (exit %d): %s" % (backend, res.returncode, (res.stderr or "").strip())
        if not Path(tmp).exists():
            return None, backend + " produced no output file"
        data = Path(tmp).read_bytes()
        if not data:
            return None, backend + " produced an empty capture"
        if _parse_png_dimensions(data)[0] is None:
            return None, backend + " output is not a PNG image"
        return data, None
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def _unsupported_shot(disc):
    comp, st = disc["compositor"], disc["session_type"]
    if comp == "gnome" and st == "wayland":
        return ("screenshot is unsupported on GNOME Wayland (Mutter exposes no wlr-screencopy for grim); "
                "use an X11 session (maim/scrot) or a wlroots compositor (Niri/Hyprland/sway) with grim")
    if st == "x11":
        return "no X11 screenshot tool found (install maim, scrot, or gnome-screenshot)"
    if st == "wayland":
        return "no Wayland screenshot tool found (install grim for wlroots sessions)"
    return "no display session detected (WAYLAND_DISPLAY/DISPLAY unset); run the backend inside the desktop session"


def _unsupported_windows(disc):
    comp, st = disc["compositor"], disc["session_type"]
    if comp == "gnome" and st == "wayland":
        return ("window listing is unsupported on GNOME Wayland (no public Mutter listing API); "
                "use an X11 session with xdotool+wmctrl, or Niri/Hyprland/sway")
    if comp == "kde" and st == "wayland":
        return ("window listing is unsupported on KDE Wayland (no public KWin listing API used here); "
                "use an X11 session with xdotool+wmctrl, or Niri/Hyprland/sway")
    if st == "x11":
        return "window listing needs wmctrl or xdotool on X11 (install xdotool+wmctrl)"
    if st == "wayland":
        return "window listing needs Niri, Hyprland (hyprctl), or sway (swaymsg) IPC on Wayland"
    return "no desktop session detected; run the backend inside the Wayland/X11 session"


def _unsupported_pixel(disc):
    comp, st = disc["compositor"], disc["session_type"]
    if comp == "niri":
        return ("pixel input is unsupported on Niri in this adapter: Niri exposes no verified warp or "
                "capture attestation here, and a ydotool calibration is not capture attestation, so "
                "calibrated/unverified Niri pixel events are prohibited and never advertised. Use "
                "Hyprland/sway warp or an X11 session for OS pixel input, or browser CDP input for "
                "Mark browser content. Keyboard input to the already-focused attested window via "
                "wtype remains available on Niri.")
    if st == "x11":
        return "pixel input needs xdotool on X11 (install xdotool)"
    return ("no verified pixel channel for this session; use X11+xdotool or Hyprland/sway compositor "
            "warp - unverified Wayland pixel input (including calibrated ydotool) is refused")


# ---------------------------------------------------------------- handlers
def _handle_screenshot(payload, disc):
    backend, region_ok = _screenshot_backend(disc)
    if not backend:
        return _fail(_unsupported_shot(disc))
    region = _coerce_region(payload.get("region"))
    if region is False:
        return _fail("region must be {x,y,width,height} with non-negative integers")
    if region and not region_ok:
        return _fail("region capture is unsupported by the " + backend +
                     " backend; request a fullscreen capture or use grim (wlroots) / maim / scrot (X11)")
    data, err = _capture_png(disc, backend, region)
    if err or data is None:
        return _fail(err or "screenshot capture failed")
    w, h = _parse_png_dimensions(data)
    return _ok(imageBase64=base64.b64encode(data).decode("ascii"), width=w, height=h)


def _handle_ocr(payload, disc):
    backend, region_ok = _screenshot_backend(disc)
    if not backend:
        return _fail(_unsupported_shot(disc))
    if not disc["tools"].get("tesseract"):
        return _fail("ocr_screen needs tesseract (install tesseract) plus a screenshot backend")
    region = _coerce_region(payload.get("region"))
    if region is False:
        return _fail("region must be {x,y,width,height} with non-negative integers")
    if region and not region_ok:
        return _fail("region capture is unsupported by the " + backend + " backend; request a fullscreen OCR")
    data, err = _capture_png(disc, backend, region)
    if err or data is None:
        return _fail(err or "failed to capture screenshot for OCR")
    tmp = _temp_png("mark-cua-linux-ocr-")
    try:
        Path(tmp).write_bytes(data)
        res = _run_cmd([disc["tools"]["tesseract"], tmp, "stdout", "--psm", "11", "tsv"],
                       env=disc["env"], timeout=15.0)
        if res.returncode != 0:
            return _fail((res.stderr or "tesseract failed").strip())
        off_x = region["x"] if region else 0
        off_y = region["y"] if region else 0
        elements = []
        for row in csv.DictReader(io.StringIO(res.stdout or ""), delimiter="\t"):
            txt = (row.get("text") or "").strip()
            if not txt:
                continue
            try:
                conf = float(row.get("conf") or -1)
                left = int(row.get("left") or 0) + off_x
                top = int(row.get("top") or 0) + off_y
                width = int(row.get("width") or 0)
                height = int(row.get("height") or 0)
            except ValueError:
                continue
            if conf < 25 or width <= 0 or height <= 0:
                continue
            elements.append({"text": txt, "x": left, "y": top, "width": width, "height": height,
                             "centerX": left + width // 2, "centerY": top + height // 2,
                             "confidence": round(conf, 1)})
        q = str(payload.get("query") or payload.get("text") or "").strip().lower()
        matches = [e for e in elements if q in e["text"].lower()] if q else elements[:120]
        return _ok(data={"totalTokens": len(elements), "matches": matches[:80],
                         "textPreview": " ".join(e["text"] for e in elements[:120])})
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def _handle_active_window(payload, disc, backend):
    tools, env = disc["tools"], disc["env"]
    if backend == "niri":
        data, res = _run_json([tools["niri"], "msg", "--json", "focused-window"], disc)
        if data is None:
            return _fail((res.stderr or res.stdout or "niri focused-window failed").strip())
        win = _normalize_window(data) if isinstance(data, dict) else None
        if win is None:
            return _fail("no focused window reported by niri")
        win["focused"] = True
        return _ok(data=_public_window(win))
    if backend == "hyprctl":
        data, res = _run_json([tools["hyprctl"], "activewindow", "-j"], disc)
        if data is None:
            return _fail((res.stderr or res.stdout or "hyprctl activewindow failed").strip())
        win = _normalize_window(data) if isinstance(data, dict) else None
        if win is None:
            return _fail("no active window reported by hyprctl")
        win["focused"] = True
        return _ok(data=_public_window(win))
    if backend in ("swaymsg", "x11-wmctrl", "x11-xdotool"):
        _raw, wins, lerr = _list_windows(disc, backend, need_focus=True)
        if lerr:
            return _fail(lerr)
        win = next((w for w in wins if w.get("focused") is True), None)
        if win is None:
            if backend == "swaymsg":
                return _fail("no focused window reported by swaymsg")
            return _fail("cannot determine the active X11 window (needs xdotool getactivewindow focus reporting)")
        return _ok(data=_public_window(win))
    return _fail(_unsupported_windows(disc))


def _handle_list_workspaces(payload, disc, backend):
    tools, env = disc["tools"], disc["env"]
    if backend == "niri":
        data, res = _run_json([tools["niri"], "msg", "--json", "workspaces"], disc)
        if data is None:
            return _fail((res.stderr or res.stdout or "niri workspaces failed").strip())
        return _ok(data=data)
    if backend == "hyprctl":
        data, res = _run_json([tools["hyprctl"], "workspaces", "-j"], disc)
        if data is None:
            return _fail((res.stderr or res.stdout or "hyprctl workspaces failed").strip())
        return _ok(data=data)
    if backend == "swaymsg":
        data, res = _run_json([tools["swaymsg"], "-t", "get_workspaces"], disc)
        if data is None:
            return _fail((res.stderr or res.stdout or "swaymsg get_workspaces failed").strip())
        return _ok(data=data)
    if tools.get("wmctrl"):
        res = _run_cmd([tools["wmctrl"], "-d"], env=env, timeout=5.0)
        if res.returncode != 0:
            return _fail((res.stderr or res.stdout or "wmctrl -d failed").strip())
        workspaces = []
        for line in (res.stdout or "").splitlines():
            m = re.match(r"(\d+)\s+(\S+)\s+(\S+)\s+(.*)", line.strip())
            if m:
                workspaces.append({"id": int(m.group(1)), "name": m.group(3), "active": "*" in line})
        return _ok(data=workspaces)
    return _fail("listing X11 desktops needs wmctrl (install wmctrl)")


def _handle_pixel(action, payload, disc, backend):
    move_ch, click_ch = _pixel_channels(disc)
    if action == "move" and not move_ch:
        return _fail(_unsupported_pixel(disc))
    if action in ("click", "double_click") and not (move_ch and click_ch):
        return _fail(_unsupported_pixel(disc))
    point = _coerce_point(payload)
    if point is None:
        return _fail("x and y coordinates are required for pixel input (integers inside the attested window)")
    x, y = point
    button = str(payload.get("button") or "left").lower()
    if action in ("click", "double_click") and button not in ("left", "right", "middle"):
        return _fail("button must be left, right, or middle")
    win, wins, rerr = _recheck_attested(disc, backend, payload, action)
    if rerr:
        return _fail(rerr)
    perr = _point_check(disc, win, wins, x, y)
    if perr:
        return _fail(perr)
    ok, merr = _pixel_move(disc, move_ch, x, y)
    if not ok:
        return _fail(merr)
    data = _attested_data(win)
    data.update({"action": action, "x": x, "y": y})
    if action == "move":
        return _ok(data=data)
    _sleep(0.04)
    ok, cerr = _pixel_click(disc, click_ch, button, double=(action == "double_click"))
    if not ok:
        return _fail(cerr)
    data.update({"button": button, "double": action == "double_click"})
    return _ok(data=data)


def _handle_type(payload, disc, backend):
    type_ch, _k = _keyboard_backends(disc)
    if not type_ch:
        return _fail("keyboard typing is unsupported on this session (install wtype on Wayland or xdotool on X11; "
                     "GNOME Wayland has no virtual-keyboard API used here)")
    text = payload.get("text")
    if not isinstance(text, str) or not text or len(text) > _MAX_TEXT_LEN:
        return _fail("text is required (max %d chars)" % _MAX_TEXT_LEN)
    # Typed text is sent as one argv element after "--" (no shell), but
    # control sequences are never typed: newline/CR/ESC etc. would act as
    # Enter/Escape/shortcuts in whatever has focus. Use key actions for
    # Return/Tab instead. Tab is the only permitted control (focus nav
    # inside the already-focused attested window).
    if any((ord(c) < 0x20 and c != "\t") or ord(c) == 0x7F for c in text):
        return _fail("text contains control characters (including newline/CR/ESC); control sequences "
                     "are not sent via type - use the key action for Return/Tab")
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        return _fail("text is not valid UTF-8; type refused")
    win, wins, rerr = _recheck_attested(disc, backend, payload, "type")
    if rerr:
        return _fail(rerr)
    ok, terr = _do_type(disc, type_ch, text)
    if not ok:
        return _fail(terr)
    data = _attested_data(win)
    data.update({"action": "type", "length": len(text)})
    return _ok(data=data)


_KEY_NAMED = {
    "enter": "Return", "return": "Return", "esc": "Escape", "escape": "Escape",
    "tab": "Tab", "backspace": "BackSpace", "delete": "Delete", "insert": "Insert",
    "home": "Home", "end": "End", "pageup": "Page_Up", "page_up": "Page_Up",
    "pagedown": "Page_Down", "page_down": "Page_Down", "up": "Up", "down": "Down",
    "left": "Left", "right": "Right", "space": "space",
}
_KEY_GLOBAL_MODS = ("super", "meta", "logo", "win", "cmd", "command")
_KEY_ALLOWED_MODS = {"ctrl": "ctrl", "control": "ctrl", "shift": "shift", "alt": "alt"}


def _parse_key(raw):
    """Allowlist a key chord. Returns (mods, canonical_main, error_or_None).

    Fail-closed: only ctrl/shift/alt modifiers (max 2), a single
    alphanumeric, F1-F12, or a named navigation key.  OS-global chords
    (any Super/Meta, Ctrl+Alt, Alt+Shift, Alt+Tab/F4/Escape/Space,
    Ctrl+Shift+Escape) and option-like/leading-dash keys are refused;
    punctuation keys are refused here (use type for literal text).
    """
    if not isinstance(raw, str) or not raw.strip() or len(raw) > _MAX_KEY_LEN:
        return None, None, "key is required"
    if any(c in raw for c in ("\x00", "\n", "\r")):
        return None, None, "key contains unsupported characters"
    parts = raw.strip().split("+")
    if len(parts) > 3 or any((not p) or p != p.strip() for p in parts):
        return None, None, "key combination is malformed or too long (max 2 modifiers)"
    mods = []
    for part in parts[:-1]:
        low = part.lower()
        if low in _KEY_GLOBAL_MODS:
            return None, None, ("global shortcut chords (%s+...) are refused; key input refused" % low)
        if low not in _KEY_ALLOWED_MODS:
            return None, None, "unsupported modifier in key chord; key refused fail-closed"
        mapped = _KEY_ALLOWED_MODS[low]
        if mapped in mods:
            return None, None, "duplicate modifier in key chord; key refused"
        mods.append(mapped)
    main_raw = parts[-1]
    low_main = main_raw.lower()
    fmatch = re.fullmatch(r"[fF]([1-9]|1[0-2])", main_raw)
    if low_main in _KEY_NAMED:
        main = _KEY_NAMED[low_main]
    elif fmatch:
        main = "F" + fmatch.group(1)
    elif re.fullmatch(r"[a-zA-Z0-9]", main_raw):
        main = main_raw
    else:
        return None, None, ("unsupported key %r; only single alphanumeric, F1-F12, and named "
                            "navigation keys are allowed (punctuation/leading-dash keys refused)" % main_raw)
    if "ctrl" in mods and "alt" in mods:
        return None, None, "Ctrl+Alt global shortcut chords are refused; key input refused"
    if "alt" in mods and "shift" in mods:
        return None, None, "Alt+Shift global/layout shortcut chords are refused; key input refused"
    if "alt" in mods and main in ("Tab", "F4", "Escape", "space"):
        return None, None, "Alt+%s is an OS-global switcher/menu chord; key input refused" % main
    if set(mods) == {"ctrl", "shift"} and main == "Escape":
        return None, None, "Ctrl+Shift+Escape is an OS-global chord; key input refused"
    return mods, main, None


def _handle_key(payload, disc, backend):
    _t, key_ch = _keyboard_backends(disc)
    if not key_ch:
        return _fail("key input is unsupported on this session (install wtype on Wayland or xdotool on X11; "
                     "GNOME Wayland has no virtual-keyboard API used here)")
    mods, main, kparse_err = _parse_key(payload.get("key"))
    if kparse_err:
        return _fail(kparse_err)
    normalized = "+".join(list(mods) + [main])
    win, wins, rerr = _recheck_attested(disc, backend, payload, "key")
    if rerr:
        return _fail(rerr)
    ok, kerr = _do_key(disc, key_ch, normalized)
    if not ok:
        return _fail(kerr)
    data = _attested_data(win)
    data.update({"action": "key", "key": normalized})
    return _ok(data=data)


def _handle_scroll(payload, disc, backend):
    move_ch, click_ch = _pixel_channels(disc)
    # Scroll always needs a verified point inside the live-foreground
    # attested window: a wheel event goes to the window under the pointer,
    # so coord-less (focus-only) scrolling can never be verified here.
    if not (move_ch and click_ch):
        return _fail(_unsupported_pixel(disc))
    raw_dy = payload.get("dy", payload.get("deltaY", -3))
    if raw_dy is None:
        raw_dy = -3
    dy = _coerce_int(raw_dy, -100, 100)
    dx = _coerce_int(payload.get("dx", 0), -100, 100)
    if dy is None or dx is None:
        return _fail("dx/dy must be integers in [-100, 100]")
    point = _coerce_point(payload)
    if point is None:
        return _fail("x and y coordinates are required for scroll (coord-less wheel input is refused: "
                     "the wheel target cannot be verified without a point)")
    win, wins, rerr = _recheck_attested(disc, backend, payload, "scroll")
    if rerr:
        return _fail(rerr)
    perr = _point_check(disc, win, wins, point[0], point[1])
    if perr:
        return _fail(perr)
    ok, merr = _pixel_move(disc, move_ch, point[0], point[1])
    if not ok:
        return _fail(merr)
    tools, env = disc["tools"], disc["env"]
    if click_ch == "xdotool":
        btn = "4" if dy < 0 else "5"
        repeats = max(1, min(12, abs(dy) if dy != 0 else 1))
        res = _run_cmd([tools["xdotool"], "click", "--repeat", str(repeats), btn], env=env, timeout=8.0)
    else:
        _ensure_ydotool_socket(disc)
        res = _run_cmd([tools["ydotool"], "mousemove", "-w", "--", str(dx), str(dy)], env=env, timeout=8.0)
    if res.returncode != 0:
        return _fail((res.stderr or res.stdout or "scroll failed").strip())
    data = _attested_data(win)
    data.update({"action": "scroll", "dx": dx, "dy": dy, "x": point[0], "y": point[1]})
    return _ok(data=data)


# ---------------------------------------------------------------- public
def perform(payload):
    """Run one dispatcher action. Never raises; see module docstring gates."""
    try:
        if not isinstance(payload, dict):
            return _fail("payload must be an object")
        action = str(payload.get("action") or "").strip().lower()
        if action == "capabilities":
            return capabilities()
        if not action:
            return _fail("action is required")
        if "mode" in payload and payload.get("mode") is not None:
            mode = str(payload.get("mode")).strip().lower()
            if mode not in ("host", "linux", "cua", ""):
                return _fail("mode '" + mode + "' is not handled by mark_cua_linux (expected host/linux/cua)")
        if payload.get("hostControlAllowed") is not True:
            return _fail(HOST_PERMISSION_ERROR)
        if action not in ACTIONS:
            return _fail("Unknown host action: " + action)
        if not _is_linux():
            return _fail("mark_cua_linux only supports Linux sessions")
        disc = _discover()
        if action == "screenshot":
            return _handle_screenshot(payload, disc)
        if action == "ocr_screen":
            return _handle_ocr(payload, disc)
        backend = _window_backend(disc)
        if not backend:
            return _fail(_unsupported_windows(disc))
        if action == "list_windows":
            _raw, wins, lerr = _list_windows(disc, backend)
            if lerr:
                return _fail(lerr)
            return _ok(data=[_public_window(w) for w in wins])
        if action == "active_window":
            return _handle_active_window(payload, disc, backend)
        if action == "list_workspaces":
            return _handle_list_workspaces(payload, disc, backend)
        if action in ("move", "click", "double_click"):
            return _handle_pixel(action, payload, disc, backend)
        if action == "type":
            return _handle_type(payload, disc, backend)
        if action == "key":
            return _handle_key(payload, disc, backend)
        if action == "scroll":
            return _handle_scroll(payload, disc, backend)
        return _fail("Unknown host action: " + action)
    except Exception as exc:
        return _fail(str(exc))