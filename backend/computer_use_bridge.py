#!/usr/bin/env python3
"""
Mark Computer Use & Interconnected Browser Bridge (Anvaya.sh).

Supports three explicitly gated operating scopes:
1. 'microvm': Safe default sandboxed Docker Micro-VM (delegated by Node backend).
2. 'browser-cdp': Interconnected agent-controlled Chromium via documented CDP
   (--remote-debugging-port, isolated user-data-dir ~/.config/mark-agent-browser,
   or user-authorized CDP endpoint). Never reads/decrypts locked browser DBs.
3. 'host': Whole-computer Wayland (Niri / Hyprland) host control, STRICTLY gated on
   payload['hostControlAllowed'] is True.
"""

from __future__ import annotations

import argparse
import base64
import csv
import glob
import io
import json
import os
import shlex
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple


DEFAULT_CDP_PORT = 9222
DEFAULT_CDP_URL = f"http://127.0.0.1:{DEFAULT_CDP_PORT}"
AGENT_BROWSER_DATA_DIR = str(Path.home() / ".config" / "mark-agent-browser")
HOST_PERMISSION_ERROR = (
    "Host computer control is disabled — enable explicit permission in Settings > Computer Use"
)


def _find_binary(name: str, fallback: Optional[str] = None) -> Optional[str]:
    found = shutil.which(name)
    if found:
        return found
    if fallback and os.path.exists(fallback) and os.access(fallback, os.X_OK):
        return fallback
    return None


def _build_wayland_env() -> Dict[str, str]:
    """Build environment with auto-detected Wayland, Niri, Hyprland, and ydotool sockets."""
    env = os.environ.copy()
    if sys.platform != "linux":
        return env
    uid = os.getuid()
    runtime_dir = env.get("XDG_RUNTIME_DIR") or f"/run/user/{uid}"
    env["XDG_RUNTIME_DIR"] = runtime_dir

    if not env.get("WAYLAND_DISPLAY"):
        for candidate in ("wayland-1", "wayland-0"):
            if os.path.exists(os.path.join(runtime_dir, candidate)):
                env["WAYLAND_DISPLAY"] = candidate
                break

    if not env.get("NIRI_SOCKET"):
        niri_socks = sorted(glob.glob(os.path.join(runtime_dir, "niri.*.sock")))
        if niri_socks:
            env["NIRI_SOCKET"] = niri_socks[0]

    if not env.get("HYPRLAND_INSTANCE_SIGNATURE"):
        for base in (os.path.join(runtime_dir, "hypr"), "/tmp/hypr"):
            if os.path.isdir(base):
                entries = sorted(
                    d for d in os.listdir(base) if os.path.isdir(os.path.join(base, d))
                )
                if entries:
                    env["HYPRLAND_INSTANCE_SIGNATURE"] = entries[0]
                    break

    if not env.get("YDOTOOL_SOCKET"):
        for sock in (
            os.path.join(runtime_dir, ".ydotool_socket"),
            "/tmp/.ydotool_socket",
        ):
            if os.path.exists(sock):
                env["YDOTOOL_SOCKET"] = sock
                break

    return env


def _ensure_ydotoold_socket(env: Dict[str, str]) -> Optional[str]:
    """Lazy-start user-owned ydotoold if /dev/uinput is writable and socket is missing."""
    existing = env.get("YDOTOOL_SOCKET")
    if existing and os.path.exists(existing):
        return existing

    runtime_sock = os.path.join(env.get("XDG_RUNTIME_DIR", "/tmp"), ".ydotool_socket")
    if os.path.exists(runtime_sock):
        env["YDOTOOL_SOCKET"] = runtime_sock
        return runtime_sock

    ydotoold = _find_binary("ydotoold", "/usr/bin/ydotoold")
    if not ydotoold:
        return None
    if not os.path.exists("/dev/uinput") or not os.access("/dev/uinput", os.W_OK):
        return None

    subprocess.Popen(
        [ydotoold, "--socket-path", runtime_sock, "--socket-perm", "0600"],
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    deadline = time.monotonic() + 1.5
    while time.monotonic() < deadline:
        if os.path.exists(runtime_sock):
            env["YDOTOOL_SOCKET"] = runtime_sock
            return runtime_sock
        time.sleep(0.05)
    return None


def _run_cmd(
    args: List[str],
    *,
    env: Optional[Dict[str, str]] = None,
    input_text: Optional[str] = None,
    timeout: float = 10.0,
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        args,
        env=env or _build_wayland_env(),
        input=input_text,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


def _http_get_json(url: str, timeout: float = 2.0) -> Any:
    req = urllib.request.Request(url, method="GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw_bytes = resp.read(5 * 1024 * 1024 + 1)
        if len(raw_bytes) > 5 * 1024 * 1024:
            raise ValueError("CDP response exceeds 5MiB cap")
        raw = raw_bytes.decode("utf-8", errors="replace")
        return json.loads(raw)


def _http_put_json(url: str, timeout: float = 2.0) -> Any:
    req = urllib.request.Request(url, method="PUT")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw_bytes = resp.read(5 * 1024 * 1024 + 1)
        if len(raw_bytes) > 5 * 1024 * 1024:
            raise ValueError("CDP response exceeds 5MiB cap")
        raw = raw_bytes.decode("utf-8", errors="replace")
        return json.loads(raw) if raw.strip() else {}


def _normalize_cdp_url(cdp_url: Optional[str]) -> str:
    url = (cdp_url or DEFAULT_CDP_URL).strip().rstrip("/")
    if not url.startswith(("http://", "https://")):
        url = f"http://{url}"
    return url


def get_browser_status(cdp_url: Optional[str] = None, mode: str = "browser-cdp") -> Dict[str, Any]:
    """Query documented CDP HTTP endpoints (/json/version, /json/list)."""
    base = _normalize_cdp_url(cdp_url)
    try:
        version_info = _http_get_json(f"{base}/json/version", timeout=1.5)
        targets = _http_get_json(f"{base}/json/list", timeout=1.5)
        tabs = [
            {
                "id": str(t.get("id", "")),
                "title": str(t.get("title", "")),
                "url": str(t.get("url", "")),
                "type": str(t.get("type", "page")),
            }
            for t in (targets if isinstance(targets, list) else [])
            if t.get("type", "page") == "page"
        ]
        return {
            "ok": True,
            "connected": True,
            "cdpUrl": base,
            "mode": mode,
            "browserVersion": version_info.get("Browser", "Chromium"),
            "tabs": tabs,
        }
    except Exception as exc:
        return {
            "ok": False,
            "connected": False,
            "cdpUrl": base,
            "mode": mode,
            "browserVersion": None,
            "tabs": [],
            "detail": str(exc),
        }


def launch_connected_browser(
    cdp_port: int = DEFAULT_CDP_PORT,
    user_data_dir: str = AGENT_BROWSER_DATA_DIR,
    start_url: Optional[str] = None,
    headed: bool = False,
) -> Dict[str, Any]:
    """
    Launch a sanctioned agent-controlled Chromium instance with --remote-debugging-port
    and an isolated agent profile directory. Never touches default user profile DBs.
    """
    port = int(cdp_port or DEFAULT_CDP_PORT)
    cdp_url = f"http://127.0.0.1:{port}"
    existing = get_browser_status(cdp_url, mode="browser-cdp")
    if existing.get("connected"):
        return {**existing, "alreadyRunning": True}

    chromium_bin = _find_binary("chromium", "/usr/bin/chromium") or _find_binary(
        "google-chrome", "/usr/bin/google-chrome"
    )
    if not chromium_bin:
        return {
            "ok": False,
            "connected": False,
            "cdpUrl": cdp_url,
            "error": "Chromium binary not found on host",
        }

    data_dir = os.path.abspath(os.path.expanduser(user_data_dir or AGENT_BROWSER_DATA_DIR))
    os.makedirs(data_dir, exist_ok=True)

    cmd = [
        chromium_bin,
        f"--remote-debugging-port={port}",
        f"--user-data-dir={data_dir}",
        "--no-first-run",
        "--no-default-browser-check",
    ]
    cmd += ["--force-renderer-accessibility"]
    if not headed:
        # Invisible agent browser (own profile, never the user's Chrome).
        # Headless stealth set: kills navigator.webdriver, realistic size/lang.
        # (The AutomationControlled blink flag is safe here — no infobar in
        # headless mode; it only shows when a real window is on screen.)
        cmd += [
            "--headless=new",
            "--window-size=1366,768",
            "--lang=en-US",
            "--accept-lang=en-US,en",
            "--disable-blink-features=AutomationControlled",
            "--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36",
            # Real GPU WebGL instead of SwiftShader (a classic bot tell).
            "--use-angle=gl-egl",
        ]
        extra = os.environ.get("MARK_AGENT_BROWSER_EXTRA_FLAGS", "")
        cmd += [f.strip() for f in extra.split(",") if f.strip()]
    else:
        cmd += ["--window-size=1280,800"]
    if start_url and isinstance(start_url, str) and start_url.startswith(("http://", "https://")):
        cmd.append(start_url)

    env = _build_wayland_env()
    subprocess.Popen(
        cmd,
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )

    deadline = time.monotonic() + 15.0
    while time.monotonic() < deadline:
        status = get_browser_status(cdp_url, mode="browser-cdp")
        if status.get("connected"):
            return {**status, "launched": True}
        time.sleep(0.25)

    return {
        "ok": False,
        "connected": False,
        "cdpUrl": cdp_url,
        "error": "Timed out waiting for Chromium CDP endpoint to become ready",
    }


def handle_browser_cdp(payload: Dict[str, Any]) -> Dict[str, Any]:
    """Dispatch lightweight CDP HTTP control operations from Python."""
    action = str(payload.get("action") or "status").strip().lower()
    cdp_url = _normalize_cdp_url(payload.get("cdpUrl"))

    if action in ("status", "list_tabs"):
        return get_browser_status(cdp_url, mode=str(payload.get("mode") or "browser-cdp"))

    if action == "launch":
        port = int(payload.get("cdpPort") or DEFAULT_CDP_PORT)
        return launch_connected_browser(
            cdp_port=port,
            user_data_dir=str(payload.get("userDataDir") or AGENT_BROWSER_DATA_DIR),
            start_url=payload.get("url"),
            headed=bool(payload.get("headed")),
        )

    if action == "open_tab":
        target_url = str(payload.get("url") or "about:blank")
        encoded = urllib.parse.quote(target_url, safe=":/?&=#%+~")
        try:
            tab = _http_put_json(f"{cdp_url}/json/new?{encoded}", timeout=3.0)
            return {"ok": True, "action": "open_tab", "cdpUrl": cdp_url, "tab": tab}
        except Exception as exc:
            return {"ok": False, "action": "open_tab", "cdpUrl": cdp_url, "error": str(exc)}

    return {
        "ok": False,
        "error": f"Unsupported Python CDP action '{action}'; use Node Playwright bridge for DOM actions",
    }


def _parse_png_dimensions(data: bytes) -> Tuple[Optional[int], Optional[int]]:
    if len(data) >= 24 and data[:8] == b"\x89PNG\r\n\x1a\n" and data[12:16] == b"IHDR":
        w, h = struct.unpack(">II", data[16:24])
        return int(w), int(h)
    return None, None


def _capture_host_png_bytes(region: Optional[Dict[str, Any]] = None) -> Tuple[Optional[bytes], Optional[str]]:
    grim = _find_binary("grim", "/usr/bin/grim")
    if not grim:
        return None, "grim binary not found (/usr/bin/grim)"

    fd, tmp_path = tempfile.mkstemp(prefix="mark-host-shot-", suffix=".png")
    os.close(fd)
    try:
        cmd = [grim, "-t", "png"]
        if isinstance(region, dict):
            rx = int(region.get("x") or 0)
            ry = int(region.get("y") or 0)
            rw = int(region.get("width") or 0)
            rh = int(region.get("height") or 0)
            if rw > 0 and rh > 0:
                cmd.extend(["-g", f"{rx},{ry} {rw}x{rh}"])
        cmd.append(tmp_path)
        res = _run_cmd(cmd, timeout=8.0)
        if res.returncode != 0 or not os.path.exists(tmp_path):
            return None, f"grim failed (exit {res.returncode}): {(res.stderr or '').strip()}"
        return Path(tmp_path).read_bytes(), None
    finally:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass


def _host_screenshot(region: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    data, err = _capture_host_png_bytes(region=region)
    if err or data is None:
        return {"ok": False, "error": err or "Screenshot capture failed"}
    w, h = _parse_png_dimensions(data)
    b64 = base64.b64encode(data).decode("ascii")
    return {
        "ok": True,
        "action": "screenshot",
        "mimeType": "image/png",
        "width": w,
        "height": h,
        "bytes": len(data),
        "imageBase64": b64,
        "dataUrl": f"data:image/png;base64,{b64}",
    }


def _host_ocr_screen(region: Optional[Dict[str, Any]] = None, query: Optional[str] = None) -> Dict[str, Any]:
    """Capture screen via grim and ground UI text targets with Tesseract TSV bounding boxes."""
    tesseract = _find_binary("tesseract", "/usr/bin/tesseract")
    if not tesseract:
        return {"ok": False, "error": "tesseract OCR binary not found (/usr/bin/tesseract)"}
    data, err = _capture_host_png_bytes(region=region)
    if err or data is None:
        return {"ok": False, "error": err or "Failed to capture screenshot for OCR"}

    fd, tmp_path = tempfile.mkstemp(prefix="mark-ocr-", suffix=".png")
    os.close(fd)
    try:
        Path(tmp_path).write_bytes(data)
        res = _run_cmd([tesseract, tmp_path, "stdout", "--psm", "11", "tsv"], timeout=12.0)
        if res.returncode != 0:
            return {"ok": False, "error": (res.stderr or "tesseract failed").strip()}

        offset_x = int(region.get("x") or 0) if isinstance(region, dict) else 0
        offset_y = int(region.get("y") or 0) if isinstance(region, dict) else 0
        elements: List[Dict[str, Any]] = []
        reader = csv.DictReader(io.StringIO(res.stdout), delimiter="\t")
        for row in reader:
            txt = (row.get("text") or "").strip()
            if not txt:
                continue
            try:
                conf = float(row.get("conf") or -1)
                left = int(row.get("left") or 0) + offset_x
                top = int(row.get("top") or 0) + offset_y
                width = int(row.get("width") or 0)
                height = int(row.get("height") or 0)
            except ValueError:
                continue
            if conf < 25 or width <= 0 or height <= 0:
                continue
            elements.append({
                "text": txt,
                "x": left,
                "y": top,
                "width": width,
                "height": height,
                "centerX": left + width // 2,
                "centerY": top + height // 2,
                "confidence": round(conf, 1),
            })

        q_clean = (query or "").strip().lower()
        matches = (
            [el for el in elements if q_clean in el["text"].lower()]
            if q_clean
            else elements[:120]
        )
        return {
            "ok": True,
            "action": "ocr_screen",
            "totalTokens": len(elements),
            "matches": matches[:80],
            "textPreview": " ".join(e["text"] for e in elements[:120]),
        }
    finally:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass


def _niri_msg(args: List[str], json_output: bool = True) -> Dict[str, Any]:
    niri = _find_binary("niri", "/usr/bin/niri")
    if not niri:
        return {"ok": False, "error": "niri binary not found (/usr/bin/niri)"}
    env = _build_wayland_env()
    cmd = [niri, "msg"]
    if json_output:
        cmd.append("--json")
    cmd.extend(args)
    res = _run_cmd(cmd, env=env, timeout=5.0)
    if res.returncode != 0:
        return {"ok": False, "error": (res.stderr or res.stdout or f"niri msg exited {res.returncode}").strip()}
    out = res.stdout.strip()
    if json_output and out:
        try:
            return {"ok": True, "data": json.loads(out), "compositor": "niri"}
        except json.JSONDecodeError:
            pass
    return {"ok": True, "output": out, "compositor": "niri"}


def _host_hyprctl(args: List[str]) -> Dict[str, Any]:
    hyprctl = _find_binary("hyprctl", "/usr/bin/hyprctl")
    if not hyprctl:
        return {"ok": False, "error": "hyprctl binary not found (/usr/bin/hyprctl)"}
    res = _run_cmd([hyprctl, *args], timeout=5.0)
    if res.returncode != 0:
        return {
            "ok": False,
            "error": (res.stderr or res.stdout or f"hyprctl exited {res.returncode}").strip(),
        }
    out = res.stdout.strip()
    if args and args[-1] == "-j":
        try:
            return {"ok": True, "data": json.loads(out), "compositor": "hyprland"}
        except json.JSONDecodeError:
            pass
    return {"ok": True, "output": out, "compositor": "hyprland"}


def _compositor_is_niri() -> bool:
    env = _build_wayland_env()
    if env.get("NIRI_SOCKET") or "niri" in (env.get("XDG_CURRENT_DESKTOP") or "").lower():
        return bool(_find_binary("niri", "/usr/bin/niri"))
    return False


def _host_mouse_move(x: int, y: int) -> Dict[str, Any]:
    env = _build_wayland_env()
    _ensure_ydotoold_socket(env)
    ydotool = _find_binary("ydotool", "/usr/bin/ydotool")
    if ydotool:
        res = _run_cmd([ydotool, "mousemove", "-a", "-x", str(int(x)), "-y", str(int(y))], env=env)
        if res.returncode == 0:
            return {"ok": True, "x": int(x), "y": int(y), "tool": "ydotool"}
    if not _compositor_is_niri():
        hypr = _host_hyprctl(["dispatch", "movecursor", str(int(x)), str(int(y))])
        if hypr.get("ok"):
            return {"ok": True, "x": int(x), "y": int(y), "tool": "hyprctl"}
    return {"ok": False, "error": "ydotoold unavailable for pointer move (check /dev/uinput permissions)"}


def _host_click(x: Optional[int], y: Optional[int], button: str = "left", double: bool = False) -> Dict[str, Any]:
    if x is not None and y is not None:
        mv = _host_mouse_move(int(x), int(y))
        if not mv.get("ok"):
            return mv
        time.sleep(0.04)

    env = _build_wayland_env()
    _ensure_ydotoold_socket(env)
    ydotool = _find_binary("ydotool", "/usr/bin/ydotool")
    if not ydotool:
        return {"ok": False, "error": "ydotool binary not found (/usr/bin/ydotool)"}

    btn_map = {"left": "0xC0", "right": "0xC1", "middle": "0xC2"}
    code = btn_map.get(button.lower(), "0xC0")
    cmd = [ydotool, "click"]
    if double:
        cmd.extend(["-r", "2", "-D", "45"])
    cmd.append(code)
    res = _run_cmd(cmd, env=env)
    if res.returncode != 0:
        return {"ok": False, "error": (res.stderr or res.stdout or "ydotool click failed").strip()}
    return {"ok": True, "button": button, "double": double, "x": x, "y": y}


def _host_type(text: str) -> Dict[str, Any]:
    if not text:
        return {"ok": False, "error": "text is required"}
    env = _build_wayland_env()
    wtype = _find_binary("wtype", "/usr/bin/wtype")
    if wtype:
        # Pass text via stdin pipe (`-`) when supported or safe args; fallback gracefully
        res = _run_cmd([wtype, "--", text], env=env, timeout=10.0)
        if res.returncode == 0:
            return {"ok": True, "length": len(text), "tool": "wtype"}
    _ensure_ydotoold_socket(env)
    ydotool = _find_binary("ydotool", "/usr/bin/ydotool")
    if ydotool:
        res = _run_cmd([ydotool, "type", "--", text], env=env, timeout=10.0)
        if res.returncode == 0:
            return {"ok": True, "length": len(text), "tool": "ydotool"}
    return {"ok": False, "error": "Neither wtype nor ydotool succeeded for typing"}


def _normalize_wtype_key(raw_key: str) -> str:
    aliases = {
        "enter": "Return",
        "return": "Return",
        "esc": "Escape",
        "escape": "Escape",
        "tab": "Tab",
        "backspace": "BackSpace",
        "space": "space",
        "up": "Up",
        "down": "Down",
        "left": "Left",
        "right": "Right",
        "home": "Home",
        "end": "End",
        "pageup": "Page_Up",
        "pagedown": "Page_Down",
        "delete": "Delete",
    }
    return aliases.get(raw_key.strip().lower(), raw_key.strip())


def _host_key(key: str) -> Dict[str, Any]:
    if not key:
        return {"ok": False, "error": "key is required"}
    env = _build_wayland_env()
    wtype = _find_binary("wtype", "/usr/bin/wtype")
    if wtype:
        parts = [p.strip() for p in key.split("+") if p.strip()]
        if len(parts) > 1:
            mods = []
            mod_map = {"ctrl": "ctrl", "control": "ctrl", "alt": "alt", "shift": "shift", "super": "logo", "meta": "logo", "logo": "logo"}
            main_key = _normalize_wtype_key(parts[-1])
            cmd = [wtype]
            for m in parts[:-1]:
                mapped = mod_map.get(m.lower(), m.lower())
                mods.append(mapped)
                cmd.extend(["-M", mapped])
            cmd.extend(["-k", main_key])
            for mapped in reversed(mods):
                cmd.extend(["-m", mapped])
            res = _run_cmd(cmd, env=env, timeout=5.0)
            if res.returncode == 0:
                return {"ok": True, "key": key, "tool": "wtype"}
        else:
            res = _run_cmd([wtype, "-k", _normalize_wtype_key(key)], env=env, timeout=5.0)
            if res.returncode == 0:
                return {"ok": True, "key": key, "tool": "wtype"}
    return {"ok": False, "error": f"Failed to press key '{key}' via wtype"}


def _host_scroll(dx: int = 0, dy: int = -3) -> Dict[str, Any]:
    env = _build_wayland_env()
    _ensure_ydotoold_socket(env)
    ydotool = _find_binary("ydotool", "/usr/bin/ydotool")
    if not ydotool:
        return {"ok": False, "error": "ydotool binary not found (/usr/bin/ydotool)"}
    res = _run_cmd([ydotool, "mousemove", "-w", "--", str(int(dx)), str(int(dy))], env=env)
    if res.returncode != 0:
        return {"ok": False, "error": (res.stderr or res.stdout or "ydotool scroll failed").strip()}
    return {"ok": True, "dx": int(dx), "dy": int(dy)}


def _host_blind_inject(
    login_id: Optional[str] = None,
    password: Optional[str] = None,
    totp_code: Optional[str] = None,
    submit: bool = False,
) -> Dict[str, Any]:
    """
    Model-blind Wayland desktop secret injection. Never logs or returns secret bytes.
    Uses wl-copy --paste-once + Ctrl+V + immediate clipboard clear (so secret never hits argv/ps),
    falling back cleanly to wtype key events only if wl-copy unavailable.
    """
    env = _build_wayland_env()
    wl_copy = _find_binary("wl-copy", "/usr/bin/wl-copy")

    def _inject_one(secret_val: str) -> Tuple[bool, str]:
        if wl_copy:
            clip = _run_cmd([wl_copy, "--paste-once"], env=env, input_text=secret_val, timeout=4.0)
            if clip.returncode == 0:
                time.sleep(0.05)
                paste_res = _host_key("ctrl+v")
                time.sleep(0.08)
                _run_cmd([wl_copy, "--clear"], env=env, timeout=2.0)
                if paste_res.get("ok"):
                    return True, "wl-copy-paste-once"
        typed = _host_type(secret_val)
        return bool(typed.get("ok")), str(typed.get("tool") or "wtype")

    filled: List[str] = []
    method = "none"
    try:
        if login_id:
            ok_u, method = _inject_one(login_id)
            if not ok_u:
                return {"ok": False, "error": "Failed to inject login identifier on desktop host"}
            filled.append("login_id")
            if password or totp_code:
                _host_key("Tab")
                time.sleep(0.06)

        if password:
            ok_p, method = _inject_one(password)
            if not ok_p:
                return {"ok": False, "error": "Failed to inject password on desktop host"}
            filled.append("password")

        if totp_code:
            ok_t, method = _inject_one(totp_code)
            if not ok_t:
                return {"ok": False, "error": "Failed to inject TOTP code on desktop host"}
            filled.append("totp")

        if submit and filled:
            time.sleep(0.06)
            _host_key("Return")
    finally:
        if wl_copy:
            _run_cmd([wl_copy, "--clear"], env=env, timeout=2.0)
        login_id = None
        password = None
        totp_code = None

    return {"ok": bool(filled), "filledFields": filled, "method": method, "submitted": bool(submit and filled)}


def handle_computer_use(payload: Dict[str, Any]) -> Dict[str, Any]:
    """
    Execute a computer-use action with strict scope & permission enforcement.
    """
    mode = str(payload.get("mode") or "microvm").strip().lower()
    action = str(payload.get("action") or "").strip().lower()

    if mode == "browser-cdp":
        return handle_browser_cdp(payload)

    if mode != "host":
        return {
            "ok": False,
            "error": f"Mode '{mode}' should be handled by Node Micro-VM/CDP supervisor",
        }

    # STRICT PERMISSION GATE for whole-computer host control
    if payload.get("hostControlAllowed") is not True:
        return {
            "ok": False,
            "status": 403,
            "code": "HOST_CONTROL_DISABLED",
            "error": HOST_PERMISSION_ERROR,
        }

    if not action:
        return {"ok": False, "status": 400, "error": "action is required"}

    is_niri = _compositor_is_niri()

    if action == "screenshot":
        return _host_screenshot(region=payload.get("region"))
    if action == "ocr_screen":
        return _host_ocr_screen(region=payload.get("region"), query=payload.get("query") or payload.get("text"))
    if action == "active_window":
        res = _niri_msg(["focused-window"]) if is_niri else _host_hyprctl(["activewindow", "-j"])
        return {"action": "active_window", **res}
    if action == "list_windows":
        res = _niri_msg(["windows"]) if is_niri else _host_hyprctl(["clients", "-j"])
        return {"action": "list_windows", **res}
    if action == "list_workspaces":
        res = _niri_msg(["workspaces"]) if is_niri else _host_hyprctl(["workspaces", "-j"])
        return {"action": "list_workspaces", **res}
    if action == "focus_workspace":
        ws = str(payload.get("workspace") or payload.get("target") or "").strip()
        if not ws:
            return {"ok": False, "status": 400, "error": "workspace index or name is required"}
        res = _niri_msg(["action", "focus-workspace", ws], json_output=False) if is_niri else _host_hyprctl(["dispatch", "workspace", ws])
        return {"action": "focus_workspace", "workspace": ws, **res}
    if action == "focus_window":
        target = str(payload.get("target") or payload.get("window") or "").strip()
        if not target or "\n" in target or "\x00" in target:
            return {"ok": False, "status": 400, "error": "Valid target window selector required"}
        if is_niri:
            win_id: Optional[int] = int(target) if target.isdigit() else None
            if win_id is None:
                listed = _niri_msg(["windows"])
                wins = listed.get("data") if isinstance(listed.get("data"), list) else []
                needle = target.lower()
                for w in wins:
                    title = str(w.get("title") or "").lower()
                    app_id = str(w.get("app_id") or "").lower()
                    if needle in title or needle in app_id:
                        win_id = int(w["id"])
                        break
            if win_id is None:
                return {"ok": False, "status": 404, "action": "focus_window", "error": f"No Niri window matching '{target}'"}
            res = _niri_msg(["action", "focus-window", "--id", str(win_id)], json_output=False)
            return {"action": "focus_window", "target": target, "windowId": win_id, **res}
        res = _host_hyprctl(["dispatch", "focuswindow", target])
        return {"action": "focus_window", "target": target, **res}
    if action == "close_window":
        target_id = str(payload.get("windowId") or payload.get("target") or "").strip()
        if is_niri:
            cmd_args = ["action", "close-window"] + (["--id", target_id] if target_id.isdigit() else [])
            res = _niri_msg(cmd_args, json_output=False)
            return {"action": "close_window", **res}
        res = _host_hyprctl(["dispatch", "killactive", ""])
        return {"action": "close_window", **res}
    if action == "launch_app":
        command = str(payload.get("command") or payload.get("app") or "").strip()
        workspace = str(payload.get("workspace") or "").strip()
        if not command or "\x00" in command:
            return {"ok": False, "status": 400, "error": "Valid application command required"}
        parts = shlex.split(command)
        if not parts:
            return {"ok": False, "status": 400, "error": "Empty command"}
        if is_niri:
            if workspace:
                _niri_msg(["action", "focus-workspace", workspace], json_output=False)
            niri_spawn = _niri_msg(["action", "spawn", "--", *parts], json_output=False)
            if niri_spawn.get("ok"):
                return {"ok": True, "action": "launch_app", "command": command, "workspace": workspace or None, "via": "niri"}
        else:
            hypr = _host_hyprctl(["dispatch", "exec", command])
            if hypr.get("ok"):
                return {"ok": True, "action": "launch_app", "command": command, "via": "hyprctl"}
        subprocess.Popen(
            parts,
            env=_build_wayland_env(),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        return {"ok": True, "action": "launch_app", "command": command, "via": "popen"}
    if action == "move":
        if payload.get("x") is None or payload.get("y") is None:
            return {"ok": False, "status": 400, "error": "x and y coordinates are required"}
        return {"action": "move", **_host_mouse_move(int(payload["x"]), int(payload["y"]))}
    if action == "click":
        return {
            "action": "click",
            **_host_click(
                payload.get("x"),
                payload.get("y"),
                button=str(payload.get("button") or "left"),
                double=False,
            ),
        }
    if action == "double_click":
        return {
            "action": "double_click",
            **_host_click(
                payload.get("x"),
                payload.get("y"),
                button=str(payload.get("button") or "left"),
                double=True,
            ),
        }
    if action == "type":
        return {"action": "type", **_host_type(str(payload.get("text") or ""))}
    if action == "key":
        return {"action": "key", **_host_key(str(payload.get("key") or ""))}
    if action == "scroll":
        return {
            "action": "scroll",
            **_host_scroll(int(payload.get("dx") or 0), int(payload.get("dy") or -3)),
        }
    if action == "blind_inject":
        if payload.get("_blindAuthorized") is not True:
            return {"ok": False, "status": 403, "error": "Blind secret injection requires server Vault authorization"}
        return {
            "action": "blind_inject",
            **_host_blind_inject(
                login_id=payload.get("loginId"),
                password=payload.get("password"),
                totp_code=payload.get("totpCode"),
                submit=bool(payload.get("submit")),
            ),
        }

    return {"ok": False, "status": 400, "error": f"Unknown host action: {action}"}


def self_check() -> Dict[str, Any]:
    env = _build_wayland_env()
    tools = {
        "niri": _find_binary("niri", "/usr/bin/niri"),
        "grim": _find_binary("grim", "/usr/bin/grim"),
        "hyprctl": _find_binary("hyprctl", "/usr/bin/hyprctl"),
        "ydotool": _find_binary("ydotool", "/usr/bin/ydotool"),
        "wtype": _find_binary("wtype", "/usr/bin/wtype"),
        "wl-copy": _find_binary("wl-copy", "/usr/bin/wl-copy"),
        "tesseract": _find_binary("tesseract", "/usr/bin/tesseract"),
        "bwrap": _find_binary("bwrap", "/usr/bin/bwrap"),
        "secret-tool": _find_binary("secret-tool", "/usr/bin/secret-tool"),
        "chromium": _find_binary("chromium", "/usr/bin/chromium"),
        "zen-browser": _find_binary("zen-browser", "/usr/bin/zen-browser"),
    }
    return {
        "ok": True,
        "bridge": "mark-computer-use-bridge",
        "institute": "Anvaya.sh",
        "compositor": "niri" if _compositor_is_niri() else ("hyprland" if env.get("HYPRLAND_INSTANCE_SIGNATURE") else "wayland"),
        "tools": tools,
        "waylandDisplay": env.get("WAYLAND_DISPLAY"),
        "niriSocket": env.get("NIRI_SOCKET"),
        "hyprlandSignaturePresent": bool(env.get("HYPRLAND_INSTANCE_SIGNATURE")),
        "ydotoolSocket": env.get("YDOTOOL_SOCKET"),
        "agentBrowserDataDir": AGENT_BROWSER_DATA_DIR,
    }


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Mark Computer Use & Browser CDP Bridge")
    parser.add_argument("--check", action="store_true", help="Verify tools and exit 0")
    parser.add_argument("--json", type=str, help="JSON payload string to execute")
    parser.add_argument("--stdin", action="store_true", help="Read JSON payload from stdin")
    parser.add_argument("--cdp", action="store_true", help="Route payload to handle_browser_cdp")
    args = parser.parse_args(argv)

    if args.check:
        print(json.dumps(self_check(), indent=2))
        return 0

    raw = args.json
    if args.stdin or raw is None:
        raw = sys.stdin.read()

    try:
        payload = json.loads(raw) if raw and raw.strip() else {}
    except json.JSONDecodeError as exc:
        print(json.dumps({"ok": False, "status": 400, "error": f"Invalid JSON: {exc}"}))
        return 1

    result = handle_browser_cdp(payload) if args.cdp else handle_computer_use(payload)
    print(json.dumps(result))
    return 0 if result.get("ok") else 0


if __name__ == "__main__":
    raise SystemExit(main())
