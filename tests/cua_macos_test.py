"""Mock-only tests for backend/mark_cua_macos.py.

Runs on Linux: a FakeBackend records every capture/input call instead of
touching any OS API, so no real screenshot, pointer, keyboard or
permission prompt can happen here. Run with:

    python3 tests/cua_macos_test.py
"""

import base64
import binascii
import struct
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

import mark_cua_macos as macos  # noqa: E402


def make_png(width, height):
    """Minimal PNG (signature + IHDR + IEND) -- enough for IHDR parsing."""
    def chunk(tag, payload):
        crc = binascii.crc32(tag + payload) & 0xFFFFFFFF
        return struct.pack(">I", len(payload)) + tag + payload + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IEND", b"")


DISPLAY = {"id": 1, "x": 0, "y": 0, "width": 1440, "height": 900,
           "scaleFactor": 2.0, "main": True}
WINDOW_FRONT = {"windowId": 101, "pid": 4242, "title": "Mark",
                "appName": "Mark", "bundleId": "app.mark",
                "x": 0, "y": 0, "width": 800, "height": 600,
                "bounds": {"x": 0, "y": 0, "width": 800, "height": 600},
                "layer": 0, "isOnScreen": True}
WINDOW_BACK = {"windowId": 102, "pid": 777, "title": "Other",
               "appName": "Other", "bundleId": "app.other",
               "x": 800, "y": 0, "width": 400, "height": 600,
               "bounds": {"x": 800, "y": 0, "width": 400, "height": 600},
               "layer": 0, "isOnScreen": True}
WINDOW_OVERLAY = {"windowId": 103, "pid": 4242, "title": "Palette",
                  "appName": "Mark", "bundleId": "app.mark",
                  "x": 0, "y": 0, "width": 200, "height": 200,
                  "bounds": {"x": 0, "y": 0, "width": 200, "height": 200},
                  "layer": 3, "isOnScreen": True}

TSV = (
    "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n"
    "5\t1\t1\t1\t1\t1\t20\t40\t60\t20\t96\tHello\n"
    "5\t1\t1\t1\t1\t2\t100\t40\t60\t20\t40\tWorld\n"
)


class FakeBackend:
    """Records calls; never touches a real OS API."""

    def __init__(self):
        self.available = True
        self.accessibility = True
        self.screen_recording = True
        self.tesseract = "/usr/bin/tesseract"
        self.quartz = True
        self.appkit = True
        self.appsvc = True
        self.screencapture = "/usr/sbin/screencapture"
        self.windows = [dict(WINDOW_FRONT), dict(WINDOW_BACK)]
        self.displays = [dict(DISPLAY)]
        self.frontmost_pid = 4242
        self.focused_window_id = 101
        self.capture_bytes = None
        self.click_error = None
        self.calls = []
        self.captures = []

    def is_available(self):
        return self.available

    def tools(self):
        return {
            "platform": "darwin", "quartz": self.quartz, "appkit": self.appkit,
            "applicationServices": self.appsvc,
            "screencapture": self.screencapture,
            "tesseract": self.tesseract,
            "accessibility": self.accessibility,
            "screenRecording": self.screen_recording,
            "displays": [dict(d) for d in self.displays],
        }

    def accessibility_trusted(self):
        return self.accessibility

    def screen_recording_granted(self):
        return self.screen_recording

    def snapshot(self):
        self.calls.append(("snapshot",))
        return {
            "frontmostPid": self.frontmost_pid,
            "focusedWindowId": self.focused_window_id,
            "windows": [dict(w) for w in self.windows],
            "displays": [dict(d) for d in self.displays],
        }

    def capture_png(self, rect, display, region_requested):
        self.captures.append((dict(rect), dict(display), region_requested))
        if self.capture_bytes is not None:
            return self.capture_bytes
        scale = display.get("scaleFactor") or 1.0
        return make_png(int(rect["width"] * scale), int(rect["height"] * scale))

    def ocr_tsv(self, png_bytes):
        self.calls.append(("ocr_tsv", len(png_bytes)))
        return TSV

    def move_pointer(self, x, y):
        self.calls.append(("move", x, y))

    def click(self, x, y, button, count):
        if self.click_error:
            raise self.click_error
        self.calls.append(("click", x, y, button, count))

    def type_text(self, text):
        self.calls.append(("type", text))

    def press_key(self, key_name, modifiers):
        self.calls.append(("key", key_name, modifiers))

    def scroll_at(self, x, y, dx, dy):
        self.calls.append(("scroll", x, y, dx, dy))

    def input_calls(self):
        return [c for c in self.calls if c[0] in ("move", "click", "type", "key", "scroll")]


def attested(action, **extra):
    payload = {
        "action": action,
        "hostControlAllowed": True,
        "targetAttestation": {"windowId": "101", "pid": 4242},
        "windowId": "101",
        "pid": 4242,
    }
    payload.update(extra)
    return payload


def gated(action, **extra):
    payload = {"action": action, "hostControlAllowed": True}
    payload.update(extra)
    return payload



class CapabilitiesTests(unittest.TestCase):
    def test_pure_no_capture_no_input_no_snapshot(self):
        backend = FakeBackend()
        caps = macos.MacOSAdapter(backend).capabilities()
        self.assertTrue(caps["ok"])
        self.assertEqual(caps["platform"], "macos")
        self.assertIn("screenshot", caps["actions"])
        self.assertIn("click", caps["actions"])
        self.assertIn("ocr_screen", caps["actions"])
        self.assertNotIn("list_workspaces", caps["actions"])
        self.assertEqual(caps["tools"]["accessibility"], True)
        self.assertEqual(caps["tools"]["displays"][0]["scaleFactor"], 2.0)
        self.assertEqual(backend.calls, [])
        self.assertEqual(backend.captures, [])

    def test_ocr_action_hidden_without_tesseract(self):
        backend = FakeBackend()
        backend.tesseract = None
        caps = macos.MacOSAdapter(backend).capabilities()
        self.assertNotIn("ocr_screen", caps["actions"])
        self.assertIn("screenshot", caps["actions"])

    def test_unavailable_backend_lists_only_capabilities(self):
        backend = FakeBackend()
        backend.available = False
        caps = macos.MacOSAdapter(backend).capabilities()
        self.assertEqual(caps["actions"], ["capabilities"])
        self.assertFalse(caps["tools"]["available"])

    def test_screen_recording_permission_gates_capture_actions(self):
        backend = FakeBackend()
        backend.screen_recording = False
        caps = macos.MacOSAdapter(backend).capabilities()
        self.assertNotIn("screenshot", caps["actions"])
        self.assertNotIn("ocr_screen", caps["actions"])
        self.assertIn("click", caps["actions"])
        self.assertIn("active_window", caps["actions"])

        backend.screen_recording = None
        caps = macos.MacOSAdapter(backend).capabilities()
        self.assertNotIn("screenshot", caps["actions"])
        self.assertNotIn("ocr_screen", caps["actions"])

    def test_accessibility_permission_gates_input_actions(self):
        for trusted in (False, None):
            backend = FakeBackend()
            backend.accessibility = trusted
            caps = macos.MacOSAdapter(backend).capabilities()
            for action in ("move", "click", "double_click", "type", "key", "scroll"):
                self.assertNotIn(action, caps["actions"], (trusted, action))
            self.assertIn("screenshot", caps["actions"])
            self.assertIn("list_windows", caps["actions"])

    def test_missing_quartz_module_advertises_nothing_and_fails_closed(self):
        backend = FakeBackend()
        backend.quartz = False
        adapter = macos.MacOSAdapter(backend)
        caps = adapter.capabilities()
        self.assertEqual(caps["actions"], ["capabilities"])
        self.assertFalse(caps["tools"]["available"])
        result = adapter.perform(gated("screenshot"))
        self.assertFalse(result["ok"])
        self.assertIn("Quartz module unavailable", result["error"])
        self.assertEqual(backend.captures, [])


class GateTests(unittest.TestCase):
    def setUp(self):
        self.backend = FakeBackend()
        self.adapter = macos.MacOSAdapter(self.backend)

    def test_host_control_required_exactly_true(self):
        for payload in (
            {"action": "screenshot"},
            {"action": "screenshot", "hostControlAllowed": False},
            {"action": "screenshot", "hostControlAllowed": 1},
            {"action": "click", "x": 1, "y": 1},
            {"action": "capabilities"},
        ):
            result = self.adapter.perform(payload)
            self.assertFalse(result["ok"], payload)
            self.assertIn("Host computer control is disabled", result["error"])
        self.assertEqual(self.backend.calls, [])
        self.assertEqual(self.backend.captures, [])

    def test_perform_capabilities_action(self):
        result = self.adapter.perform({"action": "capabilities", "hostControlAllowed": True})
        self.assertTrue(result["ok"])
        self.assertEqual(result["platform"], "macos")

    def test_unknown_and_unsupported_actions(self):
        for action in ("launch_app", "focus_window", "close_window", "blind_inject", "explode"):
            result = self.adapter.perform({"action": action, "hostControlAllowed": True})
            self.assertFalse(result["ok"], action)
        self.assertEqual(self.backend.input_calls(), [])

    def test_list_workspaces_recognized_but_unsupported(self):
        result = self.adapter.perform(gated("list_workspaces"))
        self.assertFalse(result["ok"])
        self.assertIn("Spaces", result["error"])

    def test_malformed_payloads_never_raise(self):
        for payload in (None, [], "x", {}, {"action": None, "hostControlAllowed": True}):
            result = self.adapter.perform(payload)
            self.assertFalse(result["ok"], payload)


class ScreenshotTests(unittest.TestCase):
    def setUp(self):
        self.backend = FakeBackend()
        self.adapter = macos.MacOSAdapter(self.backend)

    def test_region_retina_pixel_dimensions(self):
        result = self.adapter.perform(gated(
            "screenshot", region={"x": 10, "y": 20, "width": 100, "height": 50}))
        self.assertTrue(result["ok"], result)
        self.assertEqual((result["width"], result["height"]), (200, 100))
        png = base64.b64decode(result["imageBase64"])
        self.assertTrue(png.startswith(b"\x89PNG"))
        self.assertEqual(result["data"]["scaleFactor"], 2.0)
        self.assertEqual(result["data"]["region"], {"x": 10, "y": 20, "width": 100, "height": 50})
        rect, _display, requested = self.backend.captures[0]
        self.assertTrue(requested)
        self.assertEqual(rect, {"x": 10.0, "y": 20.0, "width": 100.0, "height": 50.0})

    def test_full_screen_uses_main_display_bounds(self):
        result = self.adapter.perform(gated("screenshot"))
        self.assertTrue(result["ok"], result)
        self.assertEqual((result["width"], result["height"]), (2880, 1800))
        rect, _d, requested = self.backend.captures[0]
        self.assertFalse(requested)
        self.assertEqual(rect["width"], 1440.0)

    def test_partially_offscreen_region_is_clamped(self):
        result = self.adapter.perform(gated(
            "screenshot", region={"x": -50, "y": 0, "width": 100, "height": 40}))
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["data"]["region"]["x"], 0)
        self.assertEqual(result["data"]["region"]["width"], 50)

    def test_region_outside_displays_refused(self):
        result = self.adapter.perform(gated(
            "screenshot", region={"x": 5000, "y": 0, "width": 100, "height": 40}))
        self.assertFalse(result["ok"])
        self.assertEqual(self.backend.captures, [])

    def test_screen_recording_required_without_prompt(self):
        self.backend.screen_recording = False
        result = self.adapter.perform(gated("screenshot"))
        self.assertFalse(result["ok"])
        self.assertIn("Screen Recording", result["error"])
        self.assertEqual(self.backend.captures, [])

        self.backend.screen_recording = None
        result = self.adapter.perform(gated("screenshot"))
        self.assertFalse(result["ok"])
        self.assertIn("unknown", result["error"])
        self.assertEqual(self.backend.captures, [])

    def test_non_png_capture_refused(self):
        self.backend.capture_bytes = b"not a png at all"
        result = self.adapter.perform(gated("screenshot"))
        self.assertFalse(result["ok"])
        self.assertIn("not a PNG", result["error"])



class OcrTests(unittest.TestCase):
    def test_ocr_converts_pixels_to_logical_points(self):
        backend = FakeBackend()
        result = macos.MacOSAdapter(backend).perform(gated(
            "ocr_screen", region={"x": 10, "y": 20, "width": 200, "height": 100}))
        self.assertTrue(result["ok"], result)
        matches = result["data"]["matches"]
        # TSV is in PNG pixels at scale 2: left=20 -> x=10+10=20 points.
        self.assertEqual(matches[0]["text"], "Hello")
        self.assertEqual(matches[0]["x"], 20.0)
        self.assertEqual(matches[0]["y"], 40.0)
        self.assertEqual(result["data"]["totalTokens"], 2)

    def test_ocr_query_filter(self):
        backend = FakeBackend()
        result = macos.MacOSAdapter(backend).perform(gated("ocr_screen", query="wor"))
        self.assertTrue(result["ok"], result)
        self.assertEqual([m["text"] for m in result["data"]["matches"]], ["World"])

    def test_ocr_without_tesseract_errors(self):
        backend = FakeBackend()
        backend.tesseract = None
        result = macos.MacOSAdapter(backend).perform(gated("ocr_screen"))
        self.assertFalse(result["ok"])
        self.assertIn("tesseract", result["error"])


class WindowListingTests(unittest.TestCase):
    def setUp(self):
        self.backend = FakeBackend()
        self.adapter = macos.MacOSAdapter(self.backend)

    def test_active_window_shape(self):
        result = self.adapter.perform(gated("active_window"))
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["data"]["windowId"], "101")
        self.assertIsInstance(result["data"]["windowId"], str)
        self.assertEqual(result["data"]["pid"], 4242)
        self.assertIsInstance(result["data"]["pid"], int)

    def test_list_windows_shape(self):
        result = self.adapter.perform(gated("list_windows"))
        self.assertTrue(result["ok"], result)
        windows = result["data"]["windows"]
        self.assertEqual([w["windowId"] for w in windows], ["101", "102"])
        self.assertEqual(windows[1]["pid"], 777)

    def test_active_window_none_found(self):
        self.backend.windows = []
        result = self.adapter.perform(gated("active_window"))
        self.assertFalse(result["ok"])


class MutatingGateTests(unittest.TestCase):
    def setUp(self):
        self.backend = FakeBackend()
        self.adapter = macos.MacOSAdapter(self.backend)

    def click(self, **extra):
        payload = attested("click", x=100, y=100)
        payload.update(extra)
        return self.adapter.perform(payload)

    def test_click_success_records_exact_input(self):
        result = self.click()
        self.assertTrue(result["ok"], result)
        self.assertEqual(self.backend.input_calls(), [("click", 100.0, 100.0, "left", 1)])
        self.assertEqual(result["data"]["windowId"], "101")
        self.assertEqual(result["data"]["pid"], 4242)

    def test_double_click_count_two(self):
        result = self.adapter.perform(attested("double_click", x=5, y=5))
        self.assertTrue(result["ok"], result)
        self.assertEqual(self.backend.input_calls(), [("click", 5.0, 5.0, "left", 2)])

    def test_missing_attestation_refused(self):
        payload = {"action": "click", "hostControlAllowed": True, "x": 100, "y": 100}
        result = self.adapter.perform(payload)
        self.assertFalse(result["ok"])
        self.assertIn("targetAttestation", result["error"])
        self.assertEqual(self.backend.input_calls(), [])

    def test_malformed_attestation_refused(self):
        payload = attested("click", x=100, y=100)
        payload["targetAttestation"] = {"windowId": "101", "pid": True}
        result = self.adapter.perform(payload)
        self.assertFalse(result["ok"])
        self.assertEqual(self.backend.input_calls(), [])

    def test_top_level_copy_mismatch_refused(self):
        result = self.click(pid=999)
        self.assertFalse(result["ok"])
        self.assertIn("does not match", result["error"])
        result = self.click(windowId="102")
        self.assertFalse(result["ok"])
        self.assertEqual(self.backend.input_calls(), [])

    def test_stale_window_or_pid_refused(self):
        payload = attested("click", x=100, y=100)
        payload["targetAttestation"] = {"windowId": "999", "pid": 4242}
        payload["windowId"] = "999"
        result = self.adapter.perform(payload)
        self.assertFalse(result["ok"])
        self.assertIn("not found on-screen", result["error"])

        payload = attested("click", x=100, y=100)
        payload["targetAttestation"] = {"windowId": "101", "pid": 555}
        payload["pid"] = 555
        result = self.adapter.perform(payload)
        self.assertFalse(result["ok"])
        self.assertIn("owner pid", result["error"])
        self.assertEqual(self.backend.input_calls(), [])

    def test_not_frontmost_refused(self):
        self.backend.frontmost_pid = 777
        result = self.click()
        self.assertFalse(result["ok"])
        self.assertIn("not frontmost", result["error"])

        self.backend.frontmost_pid = 4242
        self.backend.windows = [dict(WINDOW_BACK), dict(WINDOW_FRONT)]
        result = self.click()
        self.assertFalse(result["ok"])
        self.assertIn("frontmost window", result["error"])
        self.assertEqual(self.backend.input_calls(), [])

    def test_focused_window_mismatch_refused(self):
        self.backend.focused_window_id = 102
        result = self.click()
        self.assertFalse(result["ok"])
        self.assertIn("focus", result["error"])
        self.assertEqual(self.backend.input_calls(), [])

    def test_accessibility_required(self):
        self.backend.accessibility = False
        result = self.click()
        self.assertFalse(result["ok"])
        self.assertIn("Accessibility", result["error"])
        self.backend.accessibility = None
        result = self.click()
        self.assertFalse(result["ok"])
        self.assertIn("unknown", result["error"])
        self.assertEqual(self.backend.input_calls(), [])

    def test_geometry_outside_window_refused(self):
        result = self.click(x=900, y=100)
        self.assertFalse(result["ok"])
        self.assertIn("outside the attested window", result["error"])
        result = self.click(y="north")
        self.assertFalse(result["ok"])
        self.assertEqual(self.backend.input_calls(), [])

    def test_move_success_and_missing_coords(self):
        result = self.adapter.perform(attested("move", x=10, y=10))
        self.assertTrue(result["ok"], result)
        self.assertEqual(self.backend.input_calls(), [("move", 10.0, 10.0)])
        result = self.adapter.perform(attested("move", x=10))
        self.assertFalse(result["ok"])

    def test_backend_error_is_returned_not_raised(self):
        self.backend.click_error = RuntimeError("cgevent boom")
        result = self.click()
        self.assertFalse(result["ok"])
        self.assertIn("cgevent boom", result["error"])

    def test_overlay_covering_point_refused(self):
        self.backend.windows = [dict(WINDOW_OVERLAY), dict(WINDOW_FRONT), dict(WINDOW_BACK)]
        result = self.click()
        self.assertFalse(result["ok"])
        self.assertIn("overlay", result["error"])
        self.assertEqual(self.backend.input_calls(), [])

    def test_overlay_not_covering_point_allows_click(self):
        overlay = dict(WINDOW_OVERLAY)
        overlay.update({"x": 600, "y": 450, "width": 100, "height": 100})
        overlay["bounds"] = {"x": 600, "y": 450, "width": 100, "height": 100}
        self.backend.windows = [overlay, dict(WINDOW_FRONT), dict(WINDOW_BACK)]
        result = self.click()
        self.assertTrue(result["ok"], result)
        self.assertEqual(len(self.backend.input_calls()), 1)

    def test_overlay_preceding_blocks_type(self):
        self.backend.windows = [dict(WINDOW_OVERLAY), dict(WINDOW_FRONT)]
        result = self.adapter.perform(attested("type", text="hi"))
        self.assertFalse(result["ok"])
        self.assertIn("overlay", result["error"])
        self.assertEqual(self.backend.input_calls(), [])

    def test_focused_identity_missing_refused(self):
        self.backend.focused_window_id = None
        result = self.click()
        self.assertFalse(result["ok"])
        self.assertIn("focused window identity", result["error"])
        self.assertEqual(self.backend.input_calls(), [])

    def test_no_display_geometry_refused(self):
        self.backend.displays = []
        result = self.click()
        self.assertFalse(result["ok"])
        self.assertIn("display geometry", result["error"])
        self.assertEqual(self.backend.input_calls(), [])

    def test_missing_attestation_identity_fields_refused(self):
        for att in ({}, {"windowId": "101"}, {"pid": 4242},
                    {"windowId": "", "pid": 4242}, {"windowId": "101", "pid": "x"}):
            payload = attested("click", x=100, y=100)
            payload["targetAttestation"] = att
            result = self.adapter.perform(payload)
            self.assertFalse(result["ok"], att)
        self.assertEqual(self.backend.input_calls(), [])

    def test_invalid_window_bounds_refused(self):
        self.backend.windows[0]["width"] = 0
        self.backend.windows[0]["bounds"]["width"] = 0
        result = self.adapter.perform(attested("type", text="hi"))
        self.assertFalse(result["ok"])
        self.assertIn("invalid bounds", result["error"])
        self.assertEqual(self.backend.input_calls(), [])



class TypeKeyScrollTests(unittest.TestCase):
    def setUp(self):
        self.backend = FakeBackend()
        self.adapter = macos.MacOSAdapter(self.backend)

    def test_type_success(self):
        result = self.adapter.perform(attested("type", text="hello mac"))
        self.assertTrue(result["ok"], result)
        self.assertEqual(self.backend.input_calls(), [("type", "hello mac")])
        self.assertEqual(result["data"]["length"], 9)

    def test_type_empty_or_missing_refused(self):
        for payload in (attested("type", text=""), attested("type")):
            result = self.adapter.perform(payload)
            self.assertFalse(result["ok"])
        self.assertEqual(self.backend.input_calls(), [])

    def test_key_modifiers_normalized(self):
        result = self.adapter.perform(attested("key", key="command+k"))
        self.assertTrue(result["ok"], result)
        result = self.adapter.perform(attested("key", key="ctrl+alt+delete"))
        self.assertTrue(result["ok"], result)
        self.assertEqual(self.backend.input_calls(), [
            ("key", "k", ("cmd",)),
            ("key", "delete", ("ctrl", "alt")),
        ])

    def test_key_unknown_refused_before_input(self):
        for key in ("banana", "hyper+x", ""):
            result = self.adapter.perform(attested("key", key=key))
            self.assertFalse(result["ok"], key)
        self.assertEqual(self.backend.input_calls(), [])

    def test_system_shortcuts_blocked_before_input(self):
        for key in ("cmd+q", "cmd+tab", "cmd+space", "cmd+shift+4",
                    "ctrl+cmd+q", "alt+command+escape", "ctrl+up",
                    "ctrl+command+down"):
            result = self.adapter.perform(attested("key", key=key))
            self.assertFalse(result["ok"], key)
            self.assertIn("system shortcut", result["error"], key)
        self.assertEqual(self.backend.input_calls(), [])

    def test_type_control_characters_refused(self):
        for text in ("a\x01b", "a\x7fb", "esc\x1b["):
            result = self.adapter.perform(attested("type", text=text))
            self.assertFalse(result["ok"], repr(text))
            self.assertIn("control characters", result["error"])
        self.assertEqual(self.backend.input_calls(), [])

    def test_scroll_deltaY_alias_and_centre_fallback(self):
        result = self.adapter.perform(attested("scroll", deltaY=400))
        self.assertTrue(result["ok"], result)
        self.assertEqual(self.backend.input_calls(), [("scroll", 400.0, 300.0, 0, 400)])

    def test_scroll_dx_dy_at_point(self):
        result = self.adapter.perform(attested("scroll", x=100, y=120, dx=-2, dy=3))
        self.assertTrue(result["ok"], result)
        self.assertEqual(self.backend.input_calls(), [("scroll", 100.0, 120.0, -2, 3)])

    def test_scroll_default_delta_keeps_bridge_default(self):
        result = self.adapter.perform(attested("scroll"))
        self.assertTrue(result["ok"], result)
        self.assertEqual(self.backend.input_calls(), [("scroll", 400.0, 300.0, 0, -3)])

    def test_scroll_point_outside_window_refused(self):
        result = self.adapter.perform(attested("scroll", x=900, y=10, dy=10))
        self.assertFalse(result["ok"])
        self.assertEqual(self.backend.input_calls(), [])


class _FakeQuartz:
    """Minimal recording stand-in for the Quartz module (keyboard only)."""

    kCGHIDEventTap = 0

    def __init__(self):
        self.events = []

    def CGEventSourceCreate(self, kind):
        return "src"

    def CGEventCreateKeyboardEvent(self, src, code, down):
        return {"code": code, "down": bool(down), "flags": 0}

    def CGEventSetFlags(self, ev, flags):
        ev["flags"] = flags

    def CGEventPost(self, tap, ev):
        self.events.append(dict(ev))


def _bare_backend(quartz):
    backend = object.__new__(macos._MacOSBackend)
    backend._quartz = quartz
    backend._appkit = None
    backend._appsvc = None
    return backend


class BackendKeyReleaseTests(unittest.TestCase):
    def test_press_key_releases_even_when_hold_is_interrupted(self):
        backend = _bare_backend(_FakeQuartz())
        with patch.object(macos.time, "sleep", side_effect=RuntimeError("halt")):
            with self.assertRaises(RuntimeError):
                backend.press_key("k", ("cmd",))
        downs = [e for e in backend._quartz.events if e["down"]]
        ups = [e for e in backend._quartz.events if not e["down"]]
        self.assertEqual(len(downs), 1)
        self.assertEqual(len(ups), 1)
        self.assertEqual(ups[0]["code"], downs[0]["code"])
        self.assertEqual(ups[0]["flags"], downs[0]["flags"])

    def test_press_key_normal_down_up_sequence(self):
        backend = _bare_backend(_FakeQuartz())
        with patch.object(macos.time, "sleep", return_value=None):
            backend.press_key("k", ("cmd",))
        events = backend._quartz.events
        self.assertEqual([e["down"] for e in events], [True, False])
        self.assertNotEqual(events[0]["flags"], 0)
        self.assertEqual(events[1]["flags"], events[0]["flags"])


class ScreencaptureFallbackTests(unittest.TestCase):
    def test_region_arg_uses_logical_points_not_pixels(self):
        arg = macos._screencapture_region_arg(
            {"x": 10.4, "y": 20.6, "width": 99.6, "height": 50.2})
        self.assertEqual(arg, "10,21,100,50")

    def test_fallback_argv_uses_logical_points_on_retina(self):
        backend = _bare_backend(None)
        seen = {}

        def fake_run(args, **kwargs):
            seen["args"] = list(args)
            seen["kwargs"] = kwargs
            Path(args[-1]).write_bytes(make_png(100, 50))
            return SimpleNamespace(returncode=0, stderr="")

        display = {"id": 1, "x": 0, "y": 0, "width": 1440, "height": 900,
                   "scaleFactor": 2.0, "main": True}
        with patch.object(macos, "_find_tool", return_value="/usr/sbin/screencapture"), \
                patch.object(macos.subprocess, "run", fake_run):
            data = backend.capture_png(
                {"x": 10.0, "y": 20.0, "width": 100.0, "height": 50.0}, display, True)
        self.assertTrue(data.startswith(b"\x89PNG"))
        args = seen["args"]
        self.assertEqual(args[args.index("-R") + 1], "10,20,100,50")
        self.assertNotIn("shell", seen["kwargs"])


class RealBackendOnLinuxTests(unittest.TestCase):
    """Module-level API against the real backend: must fail closed, never
    capture or post input, on this non-macOS host."""

    @unittest.skipIf(sys.platform == "darwin", "real-backend expectations are for non-macOS hosts")
    def test_module_capabilities_shape(self):
        caps = macos.capabilities()
        self.assertTrue(caps["ok"])
        self.assertEqual(caps["platform"], "macos")
        self.assertEqual(caps["actions"], ["capabilities"])
        self.assertEqual(caps["tools"]["platform"], "linux")
        self.assertFalse(caps["tools"]["available"])

    @unittest.skipIf(sys.platform == "darwin", "real-backend expectations are for non-macOS hosts")
    def test_module_perform_fails_closed_without_input(self):
        result = macos.perform(gated("screenshot"))
        self.assertFalse(result["ok"])
        self.assertIn("unavailable", result["error"])
        result = macos.perform(attested("click", x=1, y=1))
        self.assertFalse(result["ok"])
        self.assertIn("unavailable", result["error"])


if __name__ == "__main__":
    unittest.main(verbosity=2)

