"""Isolated tests for backend/mark_cua_linux.py (dispatcher /cua contract).

No real OS input, captures, or installs: subprocess, binary lookup,
filesystem probes and ydotoold spawning are all faked at the module's
own wrapper seams (_run_cmd/_popen/_find_binary/_exists/...).  Run:
    PYTHONDONTWRITEBYTECODE=1 python3 tests/cua_linux_test.py
"""

import fnmatch
import json
import os
import struct
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
import mark_cua_linux as cua  # noqa: E402


def png_bytes(width=800, height=600):
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + struct.pack(">I", len(ihdr)) + b"IHDR" + ihdr + b"\x00\x00\x00\x00")


TSV = (
    "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n"
    "5\t1\t1\t1\t1\t1\t10\t20\t50\t20\t90\tMark\n"
    "5\t1\t1\t1\t1\t2\t70\t20\t40\t20\t10\tNoisy\n"
    "5\t1\t1\t1\t1\t3\t120\t20\t60\t20\t88\tHello\n"
)


class FakeRunner:
    def __init__(self):
        self.calls = []  # (args, input_text)
        self.fail = set()
        self.fail_getactive = False
        self.niri_windows = []
        self.niri_workspaces = []
        self.niri_focused = None
        self.hypr_clients = []
        self.hypr_workspaces = []
        self.sway_tree = None
        self.sway_workspaces = []
        self.wmctrl_lines = ""
        self.wmctrl_desktops = ""
        self.x11_windows = {}  # hex id -> {title,class,pid,x,y,w,h}
        self.x11_active_hex = None
        self.tesseract_tsv = TSV

    def __call__(self, args, env=None, input_text=None, timeout=10.0):
        args = [str(a) for a in args]
        self.calls.append((args, input_text))
        base = os.path.basename(args[0]) if args else ""
        if base in self.fail:
            return SimpleNamespace(returncode=1, stdout="", stderr="fake failure: " + base)
        return self._dispatch(base, args)

    def _ok(self, stdout=""):
        return SimpleNamespace(returncode=0, stdout=stdout, stderr="")

    def _dispatch(self, base, args):
        if base in ("grim", "spectacle", "maim", "scrot", "gnome-screenshot"):
            for a in args:
                if a.endswith(".png"):
                    Path(a).write_bytes(png_bytes())
            return self._ok()
        if base == "tesseract":
            return self._ok(self.tesseract_tsv)
        if base == "niri":
            if "windows" in args:
                return self._ok(json.dumps(self.niri_windows))
            if "focused-window" in args:
                win = next((w for w in self.niri_windows if str(w.get("id")) == str(self.niri_focused)), {})
                return self._ok(json.dumps(win))
            if "workspaces" in args:
                return self._ok(json.dumps(self.niri_workspaces))
            if "focus-window" in args:
                idx = args.index("--id")
                self.niri_focused = int(args[idx + 1])
                return self._ok()
            return self._ok()
        if base == "hyprctl":
            if args[1:2] == ["clients"]:
                return self._ok(json.dumps(self.hypr_clients))
            if args[1:2] == ["activewindow"]:
                win = next((w for w in self.hypr_clients if w.get("focused")), {})
                return self._ok(json.dumps(win))
            if args[1:2] == ["workspaces"]:
                return self._ok(json.dumps(self.hypr_workspaces))
            if len(args) > 1 and args[1] == "dispatch" and len(args) > 3 and args[2] == "focuswindow":
                addr = args[3].split(":", 1)[-1]
                for c in self.hypr_clients:
                    c["focused"] = str(c.get("address")) == addr
                return self._ok()
            return self._ok()
        if base == "swaymsg":
            if "get_tree" in args:
                return self._ok(json.dumps(self.sway_tree))
            if "get_workspaces" in args:
                return self._ok(json.dumps(self.sway_workspaces))
            joined = " ".join(args[1:])
            if "focus" in joined and "con_id=" in joined:
                cid = joined.split("con_id=")[1].split("]")[0].strip()
                def set_focus(node):
                    if isinstance(node, dict):
                        if "app_id" in node or "window_properties" in node:
                            node["focused"] = str(node.get("id")) == cid
                        for ch in node.get("nodes") or []:
                            set_focus(ch)
                set_focus(self.sway_tree)
                return self._ok()
            return self._ok()
        if base == "wmctrl":
            if "-lGxp" in args:
                return self._ok(self.wmctrl_lines)
            if "-d" in args:
                return self._ok(self.wmctrl_desktops)
            if "-a" in args:
                self.x11_active_hex = args[-1].lower()
                return self._ok()
            return self._ok()
        if base == "xdotool":
            if args[1:2] == ["getactivewindow"]:
                if self.fail_getactive or not self.x11_active_hex:
                    return SimpleNamespace(returncode=1, stdout="", stderr="no active window")
                return self._ok(str(int(self.x11_active_hex, 16)))
            if args[1:2] == ["search"]:
                return self._ok("\n".join(str(int(k, 16)) for k in sorted(self.x11_windows)))
            def xwin(wid):
                want = int(str(wid), 16) if str(wid).lower().startswith("0x") else int(str(wid))
                for key, val in self.x11_windows.items():
                    if int(key, 16) == want:
                        return val
                raise KeyError(wid)
            if args[1:2] == ["getwindowname"]:
                return self._ok(xwin(args[2])["title"])
            if args[1:2] == ["getwindowclassname"]:
                return self._ok(xwin(args[2])["class"])
            if args[1:2] == ["getwindowpid"]:
                return self._ok(str(xwin(args[2])["pid"]))
            if args[1:2] == ["getwindowgeometry"]:
                w = xwin(args[2])
                return self._ok("Window %s\n  Position: %d,%d\n  Geometry: %dx%d\n" %
                                (args[2], w["x"], w["y"], w["w"], w["h"]))
            if args[1:2] == ["windowactivate"]:
                self.x11_active_hex = args[2].lower()
                return self._ok()
            return self._ok()
        return self._ok()

    def argv(self):
        return [a for a, _t in self.calls]

    def has_call(self, *needles):
        return any(all(n in " ".join(a) for n in needles) for a in self.argv())

    def index_of(self, *needles):
        for i, a in enumerate(self.argv()):
            if all(n in " ".join(a) for n in needles):
                return i
        return -1


class CuaLinuxCase(unittest.TestCase):
    def setUp(self):
        self.runner = FakeRunner()
        self.tools = set()
        self.files = set()
        self.dirs = set()
        self.writable = set()
        self.popen_calls = []
        self._patches = [
            patch.object(cua, "_run_cmd", self.runner),
            patch.object(cua, "_find_binary",
                         lambda name, fallback=None: ("/usr/bin/" + name) if name in self.tools else None),
            patch.object(cua, "_exists", lambda p: p in self.files or p in self.dirs),
            patch.object(cua, "_is_dir", lambda p: p in self.dirs),
            patch.object(cua, "_listdir",
                         lambda p: sorted(os.path.basename(d) for d in self.dirs if os.path.dirname(d) == p)),
            patch.object(cua, "_glob", lambda pat: sorted(f for f in self.files if fnmatch.fnmatch(f, pat))),
            patch.object(cua, "_is_writable", lambda p: p in self.writable),
            patch.object(cua, "_sleep", lambda s: None),
            patch.object(cua, "_popen", lambda args, env=None: self.popen_calls.append(list(args)) or SimpleNamespace()),
            patch.dict(os.environ, {}, clear=True),
        ]
        for p in self._patches:
            p.start()

    def tearDown(self):
        for p in reversed(self._patches):
            p.stop()

    def set_env(self, **env):
        os.environ.clear()
        os.environ.update(env)

    # ---- scenarios -------------------------------------------------
    def niri(self, calibration=None):
        env = {"XDG_RUNTIME_DIR": "/run/user/1000", "XDG_SESSION_TYPE": "wayland",
               "WAYLAND_DISPLAY": "wayland-1", "XDG_CURRENT_DESKTOP": "niri"}
        if calibration:
            env["MARK_CURSOR_CALIBRATION"] = json.dumps(calibration)
        self.set_env(**env)
        self.tools = {"niri", "grim", "wtype", "ydotool", "ydotoold", "tesseract"}
        self.files = {"/run/user/1000/niri.1.sock", "/run/user/1000/wayland-1",
                      "/run/user/1000/.ydotool_socket", "/dev/uinput"}
        self.writable = {"/dev/uinput"}
        self.runner.niri_windows = [
            {"id": 7, "pid": 4242, "app_id": "chromium", "title": "Mark",
             "layout": {"window_pos": [100, 50], "window_size": [800, 600]}},
            {"id": 8, "pid": 999, "app_id": "org.example.other", "title": "Other",
             "layout": {"window_pos": [900, 50], "window_size": [400, 400]}},
        ]
        self.runner.niri_workspaces = [{"id": 1, "name": "1", "is_focused": True}]
        self.runner.niri_focused = 7

    def hyprland(self):
        self.set_env(XDG_RUNTIME_DIR="/run/user/1000", XDG_SESSION_TYPE="wayland",
                     WAYLAND_DISPLAY="wayland-1", XDG_CURRENT_DESKTOP="Hyprland",
                     HYPRLAND_INSTANCE_SIGNATURE="sig1")
        self.tools = {"hyprctl", "grim", "wtype", "ydotool", "tesseract"}
        self.files = {"/run/user/1000/wayland-1", "/run/user/1000/.ydotool_socket"}
        self.runner.hypr_clients = [
            {"address": "0xabc", "pid": 4242, "class": "chromium", "title": "Mark",
             "at": [100, 50], "size": [800, 600], "focused": True, "workspace": {"id": 1}},
            {"address": "0xdef", "pid": 999, "class": "kitty", "title": "Term",
             "at": [950, 50], "size": [400, 400], "focused": False, "workspace": {"id": 1}},
        ]
        self.runner.hypr_workspaces = [{"id": 1, "name": "1"}]

    def sway(self):
        self.set_env(XDG_RUNTIME_DIR="/run/user/1000", XDG_SESSION_TYPE="wayland",
                     WAYLAND_DISPLAY="wayland-1", XDG_CURRENT_DESKTOP="sway",
                     SWAYSOCK="/run/user/1000/sway-ipc.1000.1.sock")
        self.tools = {"swaymsg", "grim", "wtype", "ydotool", "tesseract"}
        self.files = {"/run/user/1000/wayland-1", "/run/user/1000/sway-ipc.1000.1.sock",
                      "/run/user/1000/.ydotool_socket"}
        self.runner.sway_tree = {"name": "root", "type": "root", "nodes": [
            {"name": "1", "type": "workspace", "nodes": [
                {"id": 11, "name": "Mark", "app_id": "chromium", "pid": 4242, "focused": True,
                 "rect": {"x": 100, "y": 50, "width": 800, "height": 600},
                 "window_properties": {"class": "Chromium"}}]}]}
        self.runner.sway_workspaces = [{"name": "1", "focused": True}]

    def x11(self, with_wmctrl=True):
        self.set_env(XDG_RUNTIME_DIR="/run/user/1000", XDG_SESSION_TYPE="x11",
                     DISPLAY=":0", XDG_CURRENT_DESKTOP="GNOME")
        self.tools = {"xdotool", "maim", "tesseract"} | ({"wmctrl"} if with_wmctrl else set())
        self.runner.wmctrl_lines = (
            "0x03a00007  0 100 50 800 600 4242 chromium host Mark\n"
            "0x03a00009  0 950 50 400 400 999 kitty host Term\n")
        self.runner.wmctrl_desktops = "0  * DG: 1920x1080  VP: 0,0  WA: 0,0  One\n1  - DG: 1920x1080  VP: 0,0  WA: 0,0  Two\n"
        self.runner.x11_windows = {
            "0x03a00007": {"title": "Mark", "class": "chromium", "pid": 4242, "x": 100, "y": 50, "w": 800, "h": 600},
            "0x03a00009": {"title": "Term", "class": "kitty", "pid": 999, "x": 950, "y": 50, "w": 400, "h": 400},
        }
        self.runner.x11_active_hex = "0x03a00007"

    def gnome_wayland(self):
        self.set_env(XDG_RUNTIME_DIR="/run/user/1000", XDG_SESSION_TYPE="wayland",
                     WAYLAND_DISPLAY="wayland-1", XDG_CURRENT_DESKTOP="GNOME")
        self.tools = {"grim", "wtype", "ydotool", "tesseract"}
        self.files = {"/run/user/1000/wayland-1"}

    def kde_wayland(self):
        self.set_env(XDG_RUNTIME_DIR="/run/user/1000", XDG_SESSION_TYPE="wayland",
                     WAYLAND_DISPLAY="wayland-1", XDG_CURRENT_DESKTOP="KDE",
                     KDE_FULL_SESSION="true")
        self.tools = {"spectacle", "tesseract"}
        self.files = {"/run/user/1000/wayland-1"}

    def att(self, wid, pid, **over):
        payload = {"hostControlAllowed": True, "windowId": str(wid), "pid": int(pid),
                   "targetAttestation": {"windowId": str(wid), "pid": int(pid)}}
        payload.update(over)
        return payload

    def assertEnvelope(self, res):
        self.assertIsInstance(res, dict)
        self.assertLessEqual(set(res), {"ok", "error", "data", "imageBase64", "width", "height"})
        if res.get("ok"):
            self.assertNotIn("error", res)
        else:
            self.assertIsInstance(res.get("error"), str)
            self.assertTrue(res["error"])

    def assertNoInput(self):
        argv = self.runner.argv()
        joined = [" ".join(a) for a in argv]
        self.assertFalse(any("ydotool" in j for j in joined), argv)
        self.assertFalse(any("wtype" in j for j in joined), argv)
        self.assertFalse(any("movecursor" in j for j in joined), argv)
        self.assertFalse(any("cursor set" in j for j in joined), argv)
        self.assertFalse(any(j.startswith("/usr/bin/xdotool") and ("mousemove" in j or " click" in j or " type" in j or " key" in j)
                             for j in joined), argv)

    def assertNoFocusSteal(self):
        joined = [" ".join(a) for a in self.runner.argv()]
        for pat in ("focus-window", "focuswindow", "windowactivate", "[con_id=", "-i -a"):
            self.assertFalse(any(pat in j for j in joined), (pat, joined))


class CapabilitiesTests(CuaLinuxCase):
    def test_shape_and_pure_discovery(self):
        self.niri()
        caps = cua.capabilities()
        self.assertEqual(set(caps), {"ok", "platform", "actions", "tools"})
        self.assertIs(caps["ok"], True)
        self.assertEqual(caps["platform"], "linux")
        self.assertIsInstance(caps["actions"], list)
        self.assertTrue(all(isinstance(a, str) for a in caps["actions"]))
        self.assertTrue(all(isinstance(v, bool) for v in caps["tools"].values()))
        self.assertEqual(self.runner.calls, [])  # pure: no capture/input/runner at all

    def test_niri_actions_no_uncalibrated_pixel(self):
        self.niri()
        actions = cua.capabilities()["actions"]
        for expected in ("capabilities", "screenshot", "ocr_screen", "active_window",
                         "list_windows", "list_workspaces", "type", "key"):
            self.assertIn(expected, actions)
        for refused in ("move", "click", "double_click", "scroll"):
            self.assertNotIn(refused, actions)

    def test_niri_calibration_does_not_enable_pixel(self):
        # Calibration is not capture attestation: Niri pixel stays
        # prohibited and unadvertised even with MARK_CURSOR_CALIBRATION set.
        self.niri(calibration={"sx": 2, "ox": 41, "sy": 2, "oy": 25})
        actions = cua.capabilities()["actions"]
        for refused in ("move", "click", "double_click", "scroll"):
            self.assertNotIn(refused, actions)

    def test_hyprland_and_sway_pixel_actions(self):
        self.hyprland()
        actions = cua.capabilities()["actions"]
        self.assertIn("click", actions)
        self.assertIn("move", actions)
        self.sway()
        actions = cua.capabilities()["actions"]
        self.assertIn("click", actions)
        self.assertIn("list_windows", actions)

    def test_x11_gnome_actions(self):
        self.x11()
        actions = cua.capabilities()["actions"]
        for expected in ("screenshot", "list_windows", "active_window", "move",
                         "click", "type", "key", "scroll"):
            self.assertIn(expected, actions)

    def test_gnome_wayland_unsupported(self):
        self.gnome_wayland()
        self.assertEqual(cua.capabilities()["actions"], ["capabilities"])
        res = cua.perform({"action": "screenshot", "hostControlAllowed": True})
        self.assertEnvelope(res)
        self.assertFalse(res["ok"])
        self.assertIn("GNOME", res["error"])
        self.assertEqual(self.runner.calls, [])

    def test_kde_wayland_spectacle_only(self):
        self.kde_wayland()
        actions = cua.capabilities()["actions"]
        self.assertIn("screenshot", actions)
        self.assertIn("ocr_screen", actions)
        self.assertNotIn("list_windows", actions)
        self.assertNotIn("click", actions)

    def test_non_linux(self):
        self.niri()
        with patch.object(cua, "_is_linux", lambda: False):
            caps = cua.capabilities()
            self.assertFalse(caps["ok"])
            self.assertEqual(caps["actions"], [])
            res = cua.perform({"action": "screenshot", "hostControlAllowed": True})
            self.assertEnvelope(res)
            self.assertFalse(res["ok"])
            self.assertIn("Linux", res["error"])
        self.assertEqual(self.runner.calls, [])


class GateAndEnvelopeTests(CuaLinuxCase):
    def test_host_gate_required_for_non_capabilities(self):
        self.niri()
        for payload in ({"action": "screenshot"},
                        {"action": "screenshot", "hostControlAllowed": False},
                        {"action": "list_windows", "hostControlAllowed": 1}):
            res = cua.perform(payload)
            self.assertEnvelope(res)
            self.assertFalse(res["ok"])
            self.assertIn("Host computer control is disabled", res["error"])
        self.assertEqual(self.runner.calls, [])

    def test_capabilities_action_is_readonly_and_ungated(self):
        self.niri()
        res = cua.perform({"action": "capabilities"})
        self.assertEqual(set(res), {"ok", "platform", "actions", "tools"})
        self.assertTrue(res["ok"])
        self.assertEqual(self.runner.calls, [])

    def test_bad_payloads_and_unknown_actions(self):
        self.niri()
        for payload in ("nope", None, {}, {"action": "focus_window", "hostControlAllowed": True},
                        {"action": "launch_app", "hostControlAllowed": True},
                        {"action": "blind_inject", "hostControlAllowed": True},
                        {"action": "screenshot", "hostControlAllowed": True, "mode": "microvm"}):
            res = cua.perform(payload)  # type: ignore[arg-type]
            self.assertEnvelope(res)
            self.assertFalse(res["ok"])
        res = cua.perform({"action": "focus_window", "hostControlAllowed": True})
        self.assertIn("Unknown host action", res["error"])
        self.assertEqual(self.runner.calls, [])


class CaptureTests(CuaLinuxCase):
    def test_screenshot_grim_envelope(self):
        self.niri()
        res = cua.perform({"action": "screenshot", "hostControlAllowed": True})
        self.assertEnvelope(res)
        self.assertTrue(res["ok"])
        self.assertIsInstance(res["width"], int)
        self.assertIsInstance(res["height"], int)
        import base64 as b64mod
        raw = b64mod.b64decode(res["imageBase64"])
        self.assertTrue(raw.startswith(b"\x89PNG\r\n\x1a\n"))
        self.assertTrue(self.runner.has_call("grim"))

    def test_screenshot_grim_region_argv(self):
        self.niri()
        res = cua.perform({"action": "screenshot", "hostControlAllowed": True,
                           "region": {"x": 10, "y": 20, "width": 300, "height": 200}})
        self.assertTrue(res["ok"])
        idx = self.runner.index_of("-g", "10,20 300x200")
        self.assertGreaterEqual(idx, 0)

    def test_screenshot_invalid_region_refused(self):
        self.niri()
        res = cua.perform({"action": "screenshot", "hostControlAllowed": True,
                           "region": {"x": -1, "y": 0, "width": 10, "height": 10}})
        self.assertEnvelope(res)
        self.assertFalse(res["ok"])
        self.assertEqual(self.runner.calls, [])

    def test_screenshot_x11_maim_region(self):
        self.x11()
        res = cua.perform({"action": "screenshot", "hostControlAllowed": True,
                           "region": {"x": 10, "y": 20, "width": 300, "height": 200}})
        self.assertTrue(res["ok"])
        self.assertTrue(self.runner.has_call("maim", "300x200+10+20"))

    def test_screenshot_kde_fullscreen_ok_region_refused(self):
        self.kde_wayland()
        res = cua.perform({"action": "screenshot", "hostControlAllowed": True})
        self.assertTrue(res["ok"])
        self.runner.calls.clear()
        res = cua.perform({"action": "screenshot", "hostControlAllowed": True,
                           "region": {"x": 0, "y": 0, "width": 10, "height": 10}})
        self.assertEnvelope(res)
        self.assertFalse(res["ok"])
        self.assertEqual(self.runner.calls, [])

    def test_ocr_screen(self):
        self.niri()
        res = cua.perform({"action": "ocr_screen", "hostControlAllowed": True})
        self.assertEnvelope(res)
        self.assertTrue(res["ok"])
        self.assertEqual(res["data"]["totalTokens"], 2)
        self.assertEqual(res["data"]["matches"][0]["text"], "Mark")
        self.assertEqual(res["data"]["matches"][0]["centerX"], 35)

    def test_ocr_needs_tesseract(self):
        self.niri()
        self.tools.discard("tesseract")
        res = cua.perform({"action": "ocr_screen", "hostControlAllowed": True})
        self.assertEnvelope(res)
        self.assertFalse(res["ok"])
        self.assertIn("tesseract", res["error"])


class WindowListingTests(CuaLinuxCase):
    def test_list_windows_niri_normalized(self):
        self.niri()
        res = cua.perform({"action": "list_windows", "hostControlAllowed": True})
        self.assertEnvelope(res)
        self.assertTrue(res["ok"])
        win = res["data"][0]
        self.assertEqual(win["windowId"], "7")
        self.assertIsInstance(win["windowId"], str)
        self.assertEqual(win["pid"], 4242)
        self.assertIsInstance(win["pid"], int)
        self.assertEqual(win["x"], 100)
        self.assertEqual(win["width"], 800)

    def test_list_windows_hypr_sway_x11(self):
        self.hyprland()
        res = cua.perform({"action": "list_windows", "hostControlAllowed": True})
        self.assertEqual(res["data"][0]["windowId"], "0xabc")
        self.assertEqual(res["data"][0]["pid"], 4242)
        self.sway()
        res = cua.perform({"action": "list_windows", "hostControlAllowed": True})
        self.assertEqual(res["data"][0]["windowId"], "11")
        self.assertEqual(res["data"][0]["pid"], 4242)
        self.assertTrue(res["data"][0]["focused"])
        self.x11()
        res = cua.perform({"action": "list_windows", "hostControlAllowed": True})
        self.assertEqual(res["data"][0]["windowId"], "0x03a00007")
        self.assertEqual(res["data"][0]["pid"], 4242)

    def test_list_windows_x11_xdotool_only(self):
        self.x11(with_wmctrl=False)
        res = cua.perform({"action": "list_windows", "hostControlAllowed": True})
        self.assertTrue(res["ok"], res)
        mark = [w for w in res["data"] if w["pid"] == 4242][0]
        self.assertEqual(int(mark["windowId"], 16), 0x03A00007)  # canonical hex form
        self.assertEqual(mark["width"], 800)

    def test_active_window_data_shape(self):
        self.niri()
        res = cua.perform({"action": "active_window", "hostControlAllowed": True})
        self.assertEnvelope(res)
        self.assertTrue(res["ok"])
        self.assertEqual(res["data"]["windowId"], "7")
        self.assertIsInstance(res["data"]["windowId"], str)
        self.assertEqual(res["data"]["pid"], 4242)
        self.assertIsInstance(res["data"]["pid"], int)
        self.hyprland()
        self.runner.hypr_clients[0]["focused"] = True
        self.runner.hypr_clients[1]["focused"] = False
        res = cua.perform({"action": "active_window", "hostControlAllowed": True})
        self.assertEqual(res["data"]["windowId"], "0xabc")
        self.assertEqual(res["data"]["pid"], 4242)
        self.x11()
        res = cua.perform({"action": "active_window", "hostControlAllowed": True})
        self.assertEqual(res["data"]["windowId"], "0x03a00007")
        self.assertEqual(res["data"]["pid"], 4242)

    def test_list_workspaces(self):
        self.niri()
        res = cua.perform({"action": "list_workspaces", "hostControlAllowed": True})
        self.assertTrue(res["ok"])
        self.assertEqual(res["data"][0]["name"], "1")
        self.x11()
        res = cua.perform({"action": "list_workspaces", "hostControlAllowed": True})
        self.assertTrue(res["ok"])
        self.assertEqual(len(res["data"]), 2)
        self.assertTrue(res["data"][0]["active"])


class AttestedInputTests(CuaLinuxCase):
    def test_click_hyprland_attested_inside(self):
        self.hyprland()
        res = cua.perform(self.att("0xabc", 4242, action="click", x=200, y=100))
        self.assertEnvelope(res)
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["data"]["windowId"], "0xabc")
        self.assertEqual(res["data"]["pid"], 4242)
        self.assertTrue(self.runner.has_call("dispatch", "movecursor", "200", "100"))
        self.assertTrue(self.runner.has_call("ydotool", "click", "0xC0"))

    def test_move_hyprland_only(self):
        self.hyprland()
        res = cua.perform(self.att("0xabc", 4242, action="move", x=200, y=100))
        self.assertTrue(res["ok"], res)
        self.assertTrue(self.runner.has_call("movecursor"))
        self.assertFalse(any("ydotool" in " ".join(a) for a in self.runner.argv()))

    def test_click_sway_attested(self):
        self.sway()
        res = cua.perform(self.att("11", 4242, action="click", x=200, y=100))
        self.assertTrue(res["ok"], res)
        self.assertTrue(self.runner.has_call("seat * cursor set 200 100"))

    def test_click_missing_attestation_refused_no_calls(self):
        self.hyprland()
        res = cua.perform({"action": "click", "hostControlAllowed": True, "x": 200, "y": 100,
                           "windowId": "0xabc", "pid": 4242})
        self.assertEnvelope(res)
        self.assertFalse(res["ok"])
        self.assertIn("targetAttestation", res["error"])
        self.assertEqual(self.runner.calls, [])

    def test_click_attestation_shape_refused(self):
        self.hyprland()
        for payload in (
            self.att("0xabc", 4242, action="click", x=200, y=100, targetAttestation={"windowId": 123, "pid": 4242}),
            self.att("0xabc", 4242, action="click", x=200, y=100, targetAttestation={"windowId": "0xabc", "pid": "4242"}),
            self.att("0xabc", 4242, action="click", x=200, y=100, targetAttestation={"windowId": "0xabc", "pid": True}),
            {**self.att("0xabc", 4242, action="click", x=200, y=100), "pid": 111},
            self.att("0xabc", 4242, action="click", x=200, y=100, windowId="0xdef"),
        ):
            self.runner.calls.clear()
            res = cua.perform(payload)
            self.assertEnvelope(res)
            self.assertFalse(res["ok"], payload)
            self.assertNoInput()

    def test_click_pid_mismatch_recheck_refused(self):
        self.hyprland()
        res = cua.perform(self.att("0xabc", 9999, action="click", x=200, y=100))
        self.assertEnvelope(res)
        self.assertFalse(res["ok"])
        self.assertIn("pid mismatch", res["error"])
        self.assertNoInput()

    def test_click_window_not_in_listing_refused(self):
        self.hyprland()
        res = cua.perform(self.att("0xdead", 4242, action="click", x=200, y=100))
        self.assertFalse(res["ok"])
        self.assertIn("not found", res["error"])
        self.assertNoInput()

    def test_click_outside_bounds_refused(self):
        self.hyprland()
        res = cua.perform(self.att("0xabc", 4242, action="click", x=50, y=100))
        self.assertFalse(res["ok"])
        self.assertIn("outside", res["error"])
        self.assertNoInput()

    def test_click_invalid_coords_refused_no_calls(self):
        self.hyprland()
        for over in ({"x": True, "y": 100}, {"x": -1, "y": 100}, {"x": "abc", "y": 100},
                     {"x": 200}, {"y": 100}):
            payload = self.att("0xabc", 4242, action="click")
            payload.update(over)
            res = cua.perform(payload)
            self.assertEnvelope(res)
            self.assertFalse(res["ok"], payload)
        self.assertEqual(self.runner.calls, [])

    def test_click_niri_uncalibrated_refused(self):
        self.niri()
        res = cua.perform(self.att("7", 4242, action="click", x=201, y=101))
        self.assertEnvelope(res)
        self.assertFalse(res["ok"])
        self.assertIn("Niri", res["error"])
        self.assertNoInput()

    def test_click_niri_calibrated_still_refused(self):
        # Even with MARK_CURSOR_CALIBRATION, Niri pixel events are prohibited:
        # calibration alone is not capture attestation.
        self.niri(calibration={"sx": 2, "ox": 41, "sy": 2, "oy": 25})
        res = cua.perform(self.att("7", 4242, action="click", x=201, y=101))
        self.assertEnvelope(res)
        self.assertFalse(res["ok"])
        self.assertIn("Niri", res["error"])
        self.assertIn("capture attestation", res["error"])
        self.assertNoInput()
        self.assertNoFocusSteal()

    def test_click_x11_xdotool(self):
        self.x11()
        res = cua.perform(self.att("0x03a00007", 4242, action="click", x=200, y=100))
        self.assertTrue(res["ok"], res)
        self.assertTrue(self.runner.has_call("xdotool", "mousemove", "--sync", "200", "100"))
        self.assertTrue(self.runner.has_call("xdotool", "click", "1"))

    def test_double_click_x11(self):
        self.x11()
        res = cua.perform(self.att("0x03a00007", 4242, action="double_click", x=200, y=100))
        self.assertTrue(res["ok"], res)
        self.assertTrue(self.runner.has_call("click", "--repeat", "2", "1"))

    def test_type_niri_focused_and_unfocused_refused_no_focus_steal(self):
        self.niri()
        res = cua.perform(self.att("7", 4242, action="type", text="hello"))
        self.assertTrue(res["ok"], res)
        self.assertTrue(self.runner.has_call("wtype", "--", "hello"))
        self.runner.calls.clear()
        self.runner.niri_focused = 8  # attested Mark window no longer foreground
        res = cua.perform(self.att("7", 4242, action="type", text="hello"))
        self.assertEnvelope(res)
        self.assertFalse(res["ok"])
        self.assertIn("foreground", res["error"])
        self.assertNoInput()
        self.assertNoFocusSteal()
        self.assertEqual(self.runner.index_of("focus-window"), -1)

    def test_type_unfocused_unverifiable_refused(self):
        self.x11()
        self.runner.fail_getactive = True
        res = cua.perform(self.att("0x03a00007", 4242, action="type", text="hello"))
        self.assertEnvelope(res)
        self.assertFalse(res["ok"])
        self.assertIn("foreground", res["error"])
        self.assertFalse(any("xdotool" in " ".join(a) and "type" in a for a in self.runner.argv()))

    def test_type_x11(self):
        self.x11()
        res = cua.perform(self.att("0x03a00007", 4242, action="type", text="hi"))
        self.assertTrue(res["ok"], res)
        self.assertTrue(self.runner.has_call("xdotool", "type", "--clearmodifiers"))

    def test_key_wtype_modifiers(self):
        self.niri()
        res = cua.perform(self.att("7", 4242, action="key", key="ctrl+v"))
        self.assertTrue(res["ok"], res)
        self.assertTrue(self.runner.has_call("-M", "ctrl", "-k", "v", "-m", "ctrl"))

    def test_key_invalid_refused(self):
        self.niri()
        res = cua.perform(self.att("7", 4242, action="key", key="ctrl;rm -rf"))
        self.assertEnvelope(res)
        self.assertFalse(res["ok"])
        self.assertNoInput()

    def test_scroll_x11_coords_only(self):
        self.x11()
        res = cua.perform(self.att("0x03a00007", 4242, action="scroll", x=200, y=100, dx=0, dy=-3))
        self.assertTrue(res["ok"], res)
        self.assertTrue(self.runner.has_call("click", "--repeat", "3", "4"))
        self.runner.calls.clear()
        # Coord-less scroll is refused even when attested window is focused:
        # the wheel goes to the window under the pointer, unverifiable here.
        res = cua.perform(self.att("0x03a00007", 4242, action="scroll", dx=0, dy=2))
        self.assertEnvelope(res)
        self.assertFalse(res["ok"])
        self.assertIn("x and y", res["error"])
        self.assertNoInput()

    def test_scroll_needs_attestation(self):
        self.x11()
        res = cua.perform({"action": "scroll", "hostControlAllowed": True, "x": 200, "y": 100, "dy": -3})
        self.assertFalse(res["ok"])
        self.assertIn("targetAttestation", res["error"])

    def test_input_tool_failure_envelope(self):
        self.hyprland()
        self.runner.fail = {"ydotool"}
        res = cua.perform(self.att("0xabc", 4242, action="click", x=200, y=100))
        self.assertEnvelope(res)
        self.assertFalse(res["ok"])
        self.assertIn("fake failure: ydotool", res["error"])


    # ---- safety review additions (no focus stealing, foreground +
    # exclusive point, global-shortcut / injection refusals) ----

    def test_click_unfocused_attested_refused_no_focus_steal(self):
        self.hyprland()
        self.runner.hypr_clients[0]["focused"] = False
        self.runner.hypr_clients[1]["focused"] = True
        res = cua.perform(self.att("0xabc", 4242, action="click", x=200, y=100))
        self.assertEnvelope(res)
        self.assertFalse(res["ok"])
        self.assertIn("foreground", res["error"])
        self.assertNoInput()
        self.assertNoFocusSteal()

    def test_move_and_type_unfocused_refused_no_focus_steal(self):
        self.hyprland()
        self.runner.hypr_clients[0]["focused"] = False
        self.runner.hypr_clients[1]["focused"] = True
        for payload in (self.att("0xabc", 4242, action="move", x=200, y=100),
                        self.att("0xabc", 4242, action="type", text="hi"),
                        self.att("0xabc", 4242, action="key", key="Return")):
            self.runner.calls.clear()
            res = cua.perform(payload)
            self.assertEnvelope(res)
            self.assertFalse(res["ok"], payload)
            self.assertIn("foreground", res["error"])
            self.assertNoInput()
            self.assertNoFocusSteal()

    def test_pixel_overlay_other_window_refused(self):
        self.hyprland()
        self.runner.hypr_clients.append(
            {"address": "0x999", "pid": 777, "class": "popup", "title": "Popup",
             "at": [150, 80], "size": [300, 200], "focused": False, "workspace": {"id": 1}})
        res = cua.perform(self.att("0xabc", 4242, action="click", x=200, y=100))
        self.assertEnvelope(res)
        self.assertFalse(res["ok"])
        self.assertIn("another window", res["error"])
        self.assertNoInput()

    def test_pixel_unknown_bounds_refused(self):
        self.hyprland()
        del self.runner.hypr_clients[0]["at"]
        del self.runner.hypr_clients[0]["size"]
        res = cua.perform(self.att("0xabc", 4242, action="click", x=200, y=100))
        self.assertEnvelope(res)
        self.assertFalse(res["ok"])
        self.assertIn("belongs", res["error"])
        self.assertNoInput()

    def test_pixel_other_window_unknown_bounds_refused(self):
        self.hyprland()
        del self.runner.hypr_clients[1]["at"]
        del self.runner.hypr_clients[1]["size"]
        res = cua.perform(self.att("0xabc", 4242, action="click", x=200, y=100))
        self.assertEnvelope(res)
        self.assertFalse(res["ok"])
        self.assertIn("solely", res["error"])
        self.assertNoInput()

    def test_scroll_niri_unsupported_no_pixel(self):
        self.niri()
        res = cua.perform(self.att("7", 4242, action="scroll", x=201, y=101, dx=0, dy=-3))
        self.assertEnvelope(res)
        self.assertFalse(res["ok"])
        self.assertIn("Niri", res["error"])
        self.assertNoInput()
        self.assertNoFocusSteal()

    def test_key_global_shortcuts_refused(self):
        self.niri()
        for key in ("super+l", "meta+r", "logo+l", "win+d", "alt+Tab", "alt+F4",
                    "alt+Escape", "alt+space", "ctrl+alt+t", "ctrl+alt+Delete",
                    "alt+shift+l", "ctrl+shift+Escape", "ctrl", "super",
                    "hyper+x", "ctrl+-", "-rf", "--help", "ctrl+", "alt+F4"):
            self.runner.calls.clear()
            res = cua.perform(self.att("7", 4242, action="key", key=key))
            self.assertEnvelope(res)
            self.assertFalse(res["ok"], key)
            self.assertEqual(self.runner.calls, [], key)

    def test_key_named_and_shift_allowed(self):
        self.niri()
        res = cua.perform(self.att("7", 4242, action="key", key="Return"))
        self.assertTrue(res["ok"], res)
        self.assertTrue(self.runner.has_call("wtype", "-k", "Return"))
        self.runner.calls.clear()
        res = cua.perform(self.att("7", 4242, action="key", key="shift+A"))
        self.assertTrue(res["ok"], res)
        self.assertTrue(self.runner.has_call("-M", "shift", "-k", "A", "-m", "shift"))

    def test_type_control_chars_refused(self):
        self.niri()
        for text in ("hello\nworld", "hello\rworld", "esc\x1b[31m", "bell\x07"):
            self.runner.calls.clear()
            res = cua.perform(self.att("7", 4242, action="type", text=text))
            self.assertEnvelope(res)
            self.assertFalse(res["ok"], repr(text))
            self.assertIn("control", res["error"])
            self.assertEqual(self.runner.calls, [], repr(text))

    def test_type_leading_dash_and_shell_chars_safe_argv(self):
        self.niri()
        text = "-rf; rm -rf / --help $(whoami)"
        res = cua.perform(self.att("7", 4242, action="type", text=text))
        self.assertTrue(res["ok"], res)
        wtype_calls = [a for a in self.runner.argv() if a and a[0].endswith("wtype")]
        self.assertEqual(len(wtype_calls), 1)
        # Single argv element after "--": no shell, no option parsing.
        self.assertEqual(wtype_calls[0], ["/usr/bin/wtype", "--", text])

    def test_type_tab_allowed(self):
        self.niri()
        res = cua.perform(self.att("7", 4242, action="type", text="a\tb"))
        self.assertTrue(res["ok"], res)
        self.assertTrue(self.runner.has_call("wtype", "--", "a\tb"))


if __name__ == "__main__":
    unittest.main()