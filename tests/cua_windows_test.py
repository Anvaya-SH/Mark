"""Mock-only tests for backend/mark_cua_windows.py -- runs on Linux.

No real OS input, no real capture, no package installs: a FakeBackend
records every SendInput batch and returns a tiny synthetic BGRA frame so
the attestation/foreground/geometry gates and the PNG encoder can be
verified deterministically.
"""
import base64
import copy
import struct
import sys
import unittest
import zlib
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
import mark_cua_windows as win

MARK = {
    "hwnd": 1001, "windowId": "1001", "pid": 4242, "title": "Mark",
    "className": "Chrome_WidgetWin_1", "processName": "Mark.exe",
    "rect": {"x": 1000, "y": 100, "width": 800, "height": 600},
    "clientRect": {"x": 1008, "y": 140, "width": 784, "height": 540},
    "visible": True, "iconic": False,
}
OTHER = {
    "hwnd": 2002, "windowId": "2002", "pid": 7777, "title": "Notepad",
    "className": "Notepad", "processName": "notepad.exe",
    "rect": {"x": 0, "y": 0, "width": 400, "height": 300},
    "clientRect": {"x": 0, "y": 0, "width": 400, "height": 300},
    "visible": True, "iconic": False,
}
VIRTUAL = {"x": -1000, "y": 0, "width": 3000, "height": 2000}
# 2x1 BGRA frame: pixel0 B30 G20 R10 -> RGBA(10,20,30); pixel1 -> RGBA(60,50,40)
FRAME = bytes([30, 20, 10, 255, 60, 50, 40, 255])


class FakeBackend:
    available = True

    def __init__(self):
        self.windows = [copy.deepcopy(MARK), copy.deepcopy(OTHER)]
        self.foreground_hwnd = 1001
        self.virtual = dict(VIRTUAL)
        self.dpi = 96
        self.cursor = (1200, 300)
        self.sent = []
        self.captures = []
        self.list_calls = 0
        self.foreground_calls = 0
        self.flip_foreground_after_move = False
        self.capture_error = None
        self.pointer_stuck = False
        self.partial_down_send = False
        self.move_window_after_move = False
        self.foreground_flip_after_sends = None
        self.window_at_point_override = None
        self.send_count = 0
        self._window_shifted = False

    def list_windows(self):
        self.list_calls += 1
        return copy.deepcopy(self.windows)

    def foreground_window(self):
        self.foreground_calls += 1
        for w in self.windows:
            if w["hwnd"] == self.foreground_hwnd:
                return copy.deepcopy(w)
        return None

    def virtual_screen(self):
        return copy.deepcopy(self.virtual) if self.virtual else None

    def capture_screen(self, x, y, w, h):
        self.captures.append((x, y, w, h))
        if self.capture_error:
            raise self.capture_error
        return (w, h, FRAME if (w, h) == (2, 1) else bytes(w * h * 4))

    def send_input(self, events):
        self.send_count += 1
        events = list(events)
        self.sent.append(copy.deepcopy(events))
        for e in events:
            if e.get("kind") == "mouse_move" and not self.pointer_stuck:
                self.cursor = (int(e["x"]), int(e["y"]))
        if self.flip_foreground_after_move and any(e.get("kind") == "mouse_move" for e in events):
            self.foreground_hwnd = 2002
        if self.move_window_after_move and not self._window_shifted and any(e.get("kind") == "mouse_move" for e in events):
            self._window_shifted = True
            for w in self.windows:
                if w["hwnd"] == 1001:
                    w["rect"]["x"] += 50
                    w["clientRect"]["x"] += 50
        if self.foreground_flip_after_sends is not None and self.send_count >= self.foreground_flip_after_sends:
            self.foreground_hwnd = 2002
        if self.partial_down_send and any(e.get("down") for e in events):
            return len(events) - 1
        return len(events)

    def window_at_point(self, x, y):
        if self.window_at_point_override is not None:
            override = self.window_at_point_override
            return override(x, y) if callable(override) else copy.deepcopy(override)
        for w in self.windows:
            r = w.get("clientRect") or w.get("rect")
            if r and r["x"] <= x < r["x"] + r["width"] and r["y"] <= y < r["y"] + r["height"]:
                return copy.deepcopy(w)
        return None

    def get_cursor_pos(self):
        return self.cursor

    def get_dpi_for_window(self, hwnd):
        return self.dpi

    @property
    def flat_events(self):
        return [e for batch in self.sent for e in batch]


def attested(**over):
    payload = {
        "hostControlAllowed": True,
        "targetAttestation": {"windowId": "1001", "pid": 4242},
        "windowId": "1001",
        "pid": 4242,
    }
    payload.update(over)
    return payload


def decode_png_rows(data: bytes):
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    pos = 8
    idat = b""
    dims = None
    while pos < len(data):
        (length,) = struct.unpack(">I", data[pos:pos + 4])
        kind = data[pos + 4:pos + 8]
        body = data[pos + 8:pos + 8 + length]
        if kind == b"IHDR":
            dims = struct.unpack(">II", body[:8])
        elif kind == b"IDAT":
            idat += body
        pos += 12 + length
    return dims, zlib.decompress(idat)


class CapabilitiesTests(unittest.TestCase):
    def test_capabilities_shape_and_purity(self):
        fake = FakeBackend()
        caps = win.capabilities(fake)
        self.assertTrue(caps["ok"])
        self.assertEqual(caps["platform"], "windows")
        self.assertEqual(caps["actions"], win.ACTIONS)
        self.assertEqual(set(caps["actions"]), {
            "capabilities", "screenshot", "active_window", "list_windows",
            "move", "click", "double_click", "type", "key", "scroll",
        })
        self.assertNotIn("ocr_screen", caps["actions"])
        self.assertNotIn("list_workspaces", caps["actions"])
        for tool in ("sendInput", "screenshot", "windowEnumeration"):
            self.assertTrue(caps["tools"][tool], tool)
        self.assertNotIn("ocr", caps["tools"])
        self.assertNotIn("virtualDesktops", caps["tools"])
        # Pure: no capture/input/window calls at all.
        self.assertEqual(fake.sent, [])
        self.assertEqual(fake.captures, [])
        self.assertEqual(fake.list_calls, 0)
        self.assertEqual(fake.foreground_calls, 0)

    def test_perform_capabilities_action(self):
        fake = FakeBackend()
        res = win.perform(attested(action="capabilities"), backend=fake)
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["platform"], "windows")
        self.assertEqual(res["actions"], win.ACTIONS)

    def test_capabilities_on_non_windows_without_backend(self):
        if sys.platform == "win32":
            self.skipTest("non-windows assertion only")
        caps = win.capabilities()
        self.assertTrue(caps["ok"])
        self.assertFalse(caps["tools"]["screenshot"])
        res = win.perform({"hostControlAllowed": True, "action": "screenshot"})
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], "PLATFORM_UNSUPPORTED")


class GateTests(unittest.TestCase):
    def test_host_control_gate_blocks_everything(self):
        for payload in (
            {"action": "click", "x": 1200, "y": 300},
            {"action": "screenshot", "hostControlAllowed": False},
            {"action": "type", "text": "x", "hostControlAllowed": "true"},
            {"action": "capabilities"},
        ):
            fake = FakeBackend()
            res = win.perform(payload, backend=fake)
            self.assertFalse(res["ok"], res)
            self.assertEqual(res["code"], "HOST_CONTROL_DISABLED")
            self.assertEqual(res["status"], 403)
            self.assertEqual(fake.sent, [])
            self.assertEqual(fake.captures, [])
            self.assertEqual(fake.list_calls, 0)

    def test_unknown_and_unimplemented_actions(self):
        for action in ("launch_app", "focus_window", "close_window", "blind_inject",
                       "ocr_screen", "list_workspaces", "explode"):
            fake = FakeBackend()
            res = win.perform(attested(action=action), backend=fake)
            self.assertFalse(res["ok"], res)
            self.assertEqual(res["code"], "UNKNOWN_ACTION")
            self.assertEqual(fake.sent, [])

    def test_malformed_payloads_never_raise(self):
        for payload in (None, [], "x", {"hostControlAllowed": True},
                        {"hostControlAllowed": True, "action": 3}):
            fake = FakeBackend()
            res = win.perform(payload, backend=fake)
            self.assertFalse(res["ok"], res)
            self.assertEqual(fake.sent, [])


class ScreenshotTests(unittest.TestCase):
    def test_screenshot_full_virtual_screen(self):
        fake = FakeBackend()
        fake.capture_error = None
        # Force the 2x1 frame by capturing the virtual screen through a
        # backend that reports a 2x1 virtual screen.
        fake.virtual = {"x": 0, "y": 0, "width": 2, "height": 1}
        res = win.perform({"hostControlAllowed": True, "action": "screenshot"}, backend=fake)
        self.assertTrue(res["ok"], res)
        self.assertNotIn("dataUrl", res)
        self.assertEqual(fake.captures, [(0, 0, 2, 1)])
        self.assertEqual((res["width"], res["height"]), (2, 1))
        png = base64.b64decode(res["imageBase64"])
        dims, raw = decode_png_rows(png)
        self.assertEqual(dims, (2, 1))
        # filter byte 0 + RGBA rows with R/B swapped back from BGRA.
        self.assertEqual(raw, b"\x00" + bytes([10, 20, 30, 255, 40, 50, 60, 255]))

    def test_screenshot_region(self):
        fake = FakeBackend()
        res = win.perform({"hostControlAllowed": True, "action": "screenshot",
                           "region": {"x": -500, "y": 10, "width": 2, "height": 1}}, backend=fake)
        self.assertTrue(res["ok"], res)
        self.assertEqual(fake.captures, [(-500, 10, 2, 1)])

    def test_screenshot_region_outside_screen_rejected_without_capture(self):
        fake = FakeBackend()
        res = win.perform({"hostControlAllowed": True, "action": "screenshot",
                           "region": {"x": 99999, "y": 0, "width": 10, "height": 10}}, backend=fake)
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], "REGION_OUTSIDE_SCREEN")
        self.assertEqual(fake.captures, [])

    def test_screenshot_no_desktop(self):
        fake = FakeBackend()
        fake.virtual = None
        res = win.perform({"hostControlAllowed": True, "action": "screenshot"}, backend=fake)
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], "NO_DESKTOP")
        self.assertEqual(fake.captures, [])

    def test_screenshot_capture_failure_is_clear(self):
        fake = FakeBackend()
        fake.capture_error = win.BackendUnavailableError("no desktop session", code="NO_DESKTOP")
        res = win.perform({"hostControlAllowed": True, "action": "screenshot"}, backend=fake)
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], "NO_DESKTOP")
        self.assertIn("no desktop", res["error"])


class WindowQueryTests(unittest.TestCase):
    def test_active_window_shape(self):
        fake = FakeBackend()
        res = win.perform({"hostControlAllowed": True, "action": "active_window"}, backend=fake)
        self.assertTrue(res["ok"], res)
        self.assertIsInstance(res["data"]["windowId"], str)
        self.assertEqual(res["data"]["windowId"], "1001")
        self.assertIsInstance(res["data"]["pid"], int)
        self.assertEqual(res["data"]["pid"], 4242)
        self.assertEqual(res["data"]["title"], "Mark")

    def test_active_window_none_is_clear_error(self):
        fake = FakeBackend()
        fake.foreground_hwnd = 0
        res = win.perform({"hostControlAllowed": True, "action": "active_window"}, backend=fake)
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], "NO_FOREGROUND_WINDOW")

    def test_list_windows(self):
        fake = FakeBackend()
        res = win.perform({"hostControlAllowed": True, "action": "list_windows"}, backend=fake)
        self.assertTrue(res["ok"], res)
        ids = [w["windowId"] for w in res["data"]["windows"]]
        self.assertEqual(ids, ["1001", "2002"])
        self.assertTrue(all(isinstance(w["pid"], int) for w in res["data"]["windows"]))

    def test_ocr_and_workspaces_are_not_advertised_or_handled(self):
        fake = FakeBackend()
        for action in ("list_workspaces", "ocr_screen"):
            res = win.perform({"hostControlAllowed": True, "action": action}, backend=fake)
            self.assertFalse(res["ok"], res)
            self.assertEqual(res["code"], "UNKNOWN_ACTION")
        self.assertEqual(fake.sent, [])


class AttestationGateTests(unittest.TestCase):
    def assert_no_input(self, fake, res, code):
        self.assertFalse(res["ok"], res)
        self.assertEqual(res["code"], code, res)
        self.assertEqual(fake.sent, [])

    def test_click_without_attestation_sends_nothing(self):
        fake = FakeBackend()
        res = win.perform({"hostControlAllowed": True, "action": "click",
                           "x": 1200, "y": 300}, backend=fake)
        self.assert_no_input(fake, res, "TARGET_ATTESTATION_REQUIRED")

    def test_click_with_incomplete_attestation(self):
        fake = FakeBackend()
        res = win.perform(attested(action="click", x=1200, y=300,
                                   targetAttestation={"windowId": "1001"}), backend=fake)
        self.assert_no_input(fake, res, "TARGET_ATTESTATION_REQUIRED")

    def test_click_stale_window(self):
        fake = FakeBackend()
        res = win.perform(attested(action="click", x=1200, y=300,
                                   targetAttestation={"windowId": "9999", "pid": 4242},
                                   windowId="9999"), backend=fake)
        self.assert_no_input(fake, res, "TARGET_WINDOW_NOT_FOUND")

    def test_click_pid_mismatch_reused_hwnd(self):
        fake = FakeBackend()
        res = win.perform(attested(action="click", x=1200, y=300,
                                   targetAttestation={"windowId": "1001", "pid": 1111}, pid=1111),
                          backend=fake)
        self.assert_no_input(fake, res, "TARGET_PID_MISMATCH")

    def test_click_foreground_is_other_window(self):
        fake = FakeBackend()
        fake.foreground_hwnd = 2002
        res = win.perform(attested(action="click", x=1200, y=300), backend=fake)
        self.assert_no_input(fake, res, "FOREGROUND_MISMATCH")

    def test_click_point_outside_client_rect(self):
        fake = FakeBackend()
        res = win.perform(attested(action="click", x=50, y=50), backend=fake)
        self.assert_no_input(fake, res, "POINT_OUTSIDE_TARGET_WINDOW")

    def test_click_attested_title_mismatch(self):
        fake = FakeBackend()
        att = {"windowId": "1001", "pid": 4242, "title": "Something Else"}
        res = win.perform(attested(action="click", x=1200, y=300, targetAttestation=att),
                          backend=fake)
        self.assert_no_input(fake, res, "TARGET_MISMATCH")

    def test_click_attested_geometry_mismatch(self):
        fake = FakeBackend()
        att = {"windowId": "1001", "pid": 4242,
               "rect": {"x": 0, "y": 0, "width": 10, "height": 10}}
        res = win.perform(attested(action="click", x=1200, y=300, targetAttestation=att),
                          backend=fake)
        self.assert_no_input(fake, res, "TARGET_GEOMETRY_MISMATCH")

    def test_click_top_level_identity_alone_never_accepted(self):
        fake = FakeBackend()
        res = win.perform({"hostControlAllowed": True, "action": "click", "x": 1200, "y": 300,
                           "windowId": "1001", "pid": 4242}, backend=fake)
        self.assert_no_input(fake, res, "TARGET_ATTESTATION_REQUIRED")

    def test_click_top_level_copy_disagreeing_with_attestation(self):
        fake = FakeBackend()
        res = win.perform(attested(action="click", x=1200, y=300, pid=9999), backend=fake)
        self.assert_no_input(fake, res, "TARGET_ATTESTATION_MISMATCH")

    def test_click_overlay_window_at_point_rejected(self):
        fake = FakeBackend()
        fake.window_at_point_override = copy.deepcopy(OTHER)
        res = win.perform(attested(action="click", x=1200, y=300), backend=fake)
        self.assert_no_input(fake, res, "WINDOW_AT_POINT_MISMATCH")

    def test_click_sibling_same_process_window_at_point_rejected(self):
        fake = FakeBackend()
        sibling = copy.deepcopy(MARK)
        sibling["hwnd"], sibling["windowId"] = 3003, "3003"
        fake.window_at_point_override = sibling
        res = win.perform(attested(action="click", x=1200, y=300), backend=fake)
        self.assert_no_input(fake, res, "WINDOW_AT_POINT_MISMATCH")

    def test_click_child_control_at_point_accepted(self):
        fake = FakeBackend()
        child = copy.deepcopy(MARK)
        child["hwnd"], child["windowId"], child["title"] = 3003, "3003", ""
        child["rootWindowId"] = "1001"
        fake.window_at_point_override = child
        res = win.perform(attested(action="click", x=1200, y=300), backend=fake)
        self.assertTrue(res["ok"], res)

    def test_click_window_at_point_unknown_fail_closed(self):
        fake = FakeBackend()
        fake.window_at_point_override = lambda x, y: None
        res = win.perform(attested(action="click", x=1200, y=300), backend=fake)
        self.assert_no_input(fake, res, "WINDOW_AT_POINT_UNKNOWN")

    def test_type_and_key_also_gated(self):
        fake = FakeBackend()
        fake.foreground_hwnd = 2002
        res = win.perform(attested(action="type", text="hello"), backend=fake)
        self.assert_no_input(fake, res, "FOREGROUND_MISMATCH")
        res = win.perform(attested(action="key", key="Enter"), backend=fake)
        self.assert_no_input(fake, res, "FOREGROUND_MISMATCH")


class InputHappyPathTests(unittest.TestCase):
    def test_click_events_and_absolute_mapping(self):
        fake = FakeBackend()
        res = win.perform(attested(action="click", x=1200, y=300), backend=fake)
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["data"]["windowId"], "1001")
        evts = fake.flat_events
        self.assertEqual(evts[0]["kind"], "mouse_move")
        # virtual (-1000,0,3000x2000): nx=(2200*65535)//2999 rounded, ny likewise
        self.assertEqual(evts[0]["dx"], round(2200 * 65535 / 2999))
        self.assertEqual(evts[0]["dy"], round(300 * 65535 / 1999))
        self.assertEqual([(e["button"], e["down"]) for e in evts[1:]],
                         [("left", True), ("left", False)])

    def test_click_hex_window_id_in_attestation(self):
        fake = FakeBackend()
        res = win.perform(attested(action="click", x=1200, y=300,
                                   targetAttestation={"windowId": "0x3e9", "pid": 4242},
                                   windowId="0x3e9"), backend=fake)
        self.assertTrue(res["ok"], res)

    def test_click_window_relative_coords(self):
        fake = FakeBackend()
        # client origin (1008,140); relative (192,160) -> screen (1200,300)
        res = win.perform(attested(action="click", x=192, y=160, coordSpace="window"),
                          backend=fake)
        self.assertTrue(res["ok"], res)
        self.assertEqual((res["data"]["x"], res["data"]["y"]), (1200, 300))

    def test_click_logical_coords_scaled_by_dpi(self):
        fake = FakeBackend()
        fake.dpi = 192
        # logical (600,150) at 200% -> physical (1200,300); virtual origin -1000
        # is added for logical space, so use logical x=1100 -> phys 2200-1000?
        # Our logical mapping: phys = virt.x + logical*scale = -1000 + 2200 = 1200.
        res = win.perform(attested(action="click", x=1100, y=150, coordSpace="logical"),
                          backend=fake)
        self.assertTrue(res["ok"], res)
        self.assertEqual((res["data"]["x"], res["data"]["y"]), (1200, 300))

    def test_click_uses_cursor_pos_when_no_coords(self):
        fake = FakeBackend()
        res = win.perform(attested(action="click"), backend=fake)
        self.assertTrue(res["ok"], res)
        self.assertEqual((res["data"]["x"], res["data"]["y"]), (1200, 300))

    def test_double_click(self):
        fake = FakeBackend()
        res = win.perform(attested(action="double_click", x=1200, y=300), backend=fake)
        self.assertTrue(res["ok"], res)
        buttons = [(e["button"], e["down"]) for e in fake.flat_events if e["kind"] == "mouse_button"]
        self.assertEqual(buttons, [("left", True), ("left", False)] * 2)

    def test_move(self):
        fake = FakeBackend()
        res = win.perform(attested(action="move", x=1300, y=400), backend=fake)
        self.assertTrue(res["ok"], res)
        self.assertEqual([e["kind"] for e in fake.flat_events], ["mouse_move"])

    def test_foreground_steal_after_move_blocks_click_buttons(self):
        fake = FakeBackend()
        fake.flip_foreground_after_move = True
        res = win.perform(attested(action="click", x=1200, y=300), backend=fake)
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], "FOREGROUND_MISMATCH")
        # Only the move was sent; no button events reached the SendInput batch.
        self.assertEqual([e["kind"] for e in fake.flat_events], ["mouse_move"])

    def test_click_pointer_stuck_sends_no_buttons(self):
        fake = FakeBackend()
        fake.pointer_stuck = True
        fake.cursor = (1100, 200)
        res = win.perform(attested(action="click", x=1200, y=300), backend=fake)
        self.assertFalse(res["ok"], res)
        self.assertEqual(res["code"], "POINTER_MOVE_MISMATCH")
        self.assertEqual([e["kind"] for e in fake.flat_events], ["mouse_move"])

    def test_move_pointer_stuck_reported(self):
        fake = FakeBackend()
        fake.pointer_stuck = True
        fake.cursor = (1100, 200)
        res = win.perform(attested(action="move", x=1200, y=300), backend=fake)
        self.assertFalse(res["ok"], res)
        self.assertEqual(res["code"], "POINTER_MOVE_MISMATCH")

    def test_window_moved_during_click_sends_no_buttons(self):
        fake = FakeBackend()
        fake.move_window_after_move = True
        res = win.perform(attested(action="click", x=192, y=160, coordSpace="window"),
                          backend=fake)
        self.assertFalse(res["ok"], res)
        self.assertEqual(res["code"], "TARGET_MOVED_DURING_INPUT")
        self.assertEqual([e["kind"] for e in fake.flat_events], ["mouse_move"])

    def test_system_shortcuts_blocked_without_input(self):
        for key in ("alt+tab", "alt+f4", "alt+esc", "alt+space", "ctrl+esc",
                    "ctrl+shift+esc", "ctrl+alt+delete", "win+r", "meta", "windows+tab"):
            fake = FakeBackend()
            res = win.perform(attested(action="key", key=key), backend=fake)
            self.assertFalse(res["ok"], (key, res))
            self.assertEqual(res["code"], "SYSTEM_SHORTCUT_BLOCKED", (key, res))
            self.assertEqual(fake.sent, [])

    def test_partial_send_triggers_release_batch(self):
        fake = FakeBackend()
        fake.partial_down_send = True
        res = win.perform(attested(action="click", x=1200, y=300), backend=fake)
        self.assertFalse(res["ok"], res)
        self.assertEqual(res["code"], "BACKEND_SEND_FAILED")
        # Last batch is a release-only batch for the held left button.
        self.assertEqual(fake.sent[-1], [{"kind": "mouse_button", "button": "left", "down": False}])

    def test_type_stops_when_foreground_stolen_between_batches(self):
        fake = FakeBackend()
        fake.foreground_flip_after_sends = 1
        res = win.perform(attested(action="type", text="a" * 300), backend=fake)
        self.assertFalse(res["ok"], res)
        self.assertEqual(res["code"], "FOREGROUND_MISMATCH")
        self.assertEqual(len(fake.sent), 1)

    def test_type_unicode_events_and_no_text_echo(self):
        fake = FakeBackend()
        res = win.perform(attested(action="type", text="Hi!"), backend=fake)
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["data"]["length"], 3)
        self.assertNotIn("Hi!", str(res))
        units = [e["unit"] for e in fake.flat_events if e["kind"] == "unicode" and e["down"]]
        self.assertEqual(units, [ord("H"), ord("i"), ord("!")])

    def test_type_newline_is_return_key(self):
        fake = FakeBackend()
        res = win.perform(attested(action="type", text="a\nb"), backend=fake)
        self.assertTrue(res["ok"], res)
        vks = [e["vk"] for e in fake.flat_events if e["kind"] == "key" and e["down"]]
        self.assertEqual(vks, [0x0D])

    def test_type_empty_rejected(self):
        fake = FakeBackend()
        res = win.perform(attested(action="type", text=""), backend=fake)
        self.assertFalse(res["ok"])
        self.assertEqual(fake.sent, [])

    def test_key_ctrl_v(self):
        fake = FakeBackend()
        res = win.perform(attested(action="key", key="ctrl+v"), backend=fake)
        self.assertTrue(res["ok"], res)
        seq = [(e["vk"], e["down"]) for e in fake.flat_events]
        self.assertEqual(seq, [(0x11, True), (0x56, True), (0x56, False), (0x11, False)])

    def test_key_named_and_modifier_list(self):
        fake = FakeBackend()
        res = win.perform(attested(action="key", key="F5"), backend=fake)
        self.assertTrue(res["ok"], res)
        self.assertEqual([e["vk"] for e in fake.flat_events if e["down"]], [0x74])
        fake2 = FakeBackend()
        res = win.perform(attested(action="key", key="t", modifiers=["ctrl", "shift"]),
                          backend=fake2)
        self.assertTrue(res["ok"], res)
        seq = [(e["vk"], e["down"]) for e in fake2.flat_events]
        self.assertEqual(seq, [(0x11, True), (0x10, True), (0x54, True),
                               (0x54, False), (0x10, False), (0x11, False)])

    def test_key_unknown_rejected_without_input(self):
        fake = FakeBackend()
        res = win.perform(attested(action="key", key="hyper+x"), backend=fake)
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], "INVALID_KEY")
        self.assertEqual(fake.sent, [])

    def test_scroll_down_pixels_converted_to_wheel_notches(self):
        fake = FakeBackend()
        res = win.perform(attested(action="scroll", dy=400), backend=fake)
        self.assertTrue(res["ok"], res)
        wheels = [e for e in fake.flat_events if e["kind"] == "mouse_wheel"]
        # positive dy (down) -> Windows negative mouseData; round(400/120)=3
        self.assertEqual(wheels, [{"kind": "mouse_wheel", "horizontal": False, "data": -360}])
        self.assertEqual(res["data"]["directionY"], "down")

    def test_scroll_up_and_horizontal(self):
        fake = FakeBackend()
        res = win.perform(attested(action="scroll", dy=-240, dx=120), backend=fake)
        self.assertTrue(res["ok"], res)
        wheels = [e for e in fake.flat_events if e["kind"] == "mouse_wheel"]
        self.assertIn({"kind": "mouse_wheel", "horizontal": True, "data": 120}, wheels)
        self.assertIn({"kind": "mouse_wheel", "horizontal": False, "data": 240}, wheels)

    def test_scroll_at_point_moves_first_then_wheels(self):
        fake = FakeBackend()
        res = win.perform(attested(action="scroll", x=1200, y=300, dy=120), backend=fake)
        self.assertTrue(res["ok"], res)
        self.assertEqual(fake.flat_events[0]["kind"], "mouse_move")
        self.assertEqual(fake.flat_events[-1]["kind"], "mouse_wheel")

    def test_scroll_zero_is_noop_success_after_gate(self):
        fake = FakeBackend()
        res = win.perform(attested(action="scroll", dy=0, dx=0), backend=fake)
        self.assertTrue(res["ok"], res)
        self.assertEqual(fake.sent, [])


class PureHelperTests(unittest.TestCase):
    def test_absolute_coords_edges(self):
        virt = {"x": -1920, "y": 0, "width": 3840, "height": 1080}
        self.assertEqual(win._to_absolute_coords(-1920, 0, virt), (0, 0))
        self.assertEqual(win._to_absolute_coords(1919, 1079, virt), (65535, 65535))
        single = {"x": 0, "y": 0, "width": 1, "height": 1}
        self.assertEqual(win._to_absolute_coords(0, 0, single), (0, 0))

    def test_png_encoder_rejects_short_buffer(self):
        with self.assertRaises(ValueError):
            win._encode_png_bgra(4, 4, b"\x00" * 8)

    def test_event_builders_balance_every_release(self):
        batches = [
            win._button_events("right", double=True),
            win._key_events([0x11, 0x10], 0x54),
            win._text_events("a\nb\t\u00e9\U0001f600"),
        ]
        for events in batches:
            downs = [e for e in events if e.get("down")]
            ups = [e for e in events if e.get("kind") in ("mouse_button", "key", "unicode") and not e.get("down")]
            self.assertEqual(len(downs), len(ups), events)
            self.assertEqual(sorted(map(repr, ups)), sorted(map(repr, win._release_events(events))), events)
            self.assertTrue(all(not e["down"] for e in win._release_events(events)))

    def test_input_struct_sizes_match_pointer_width(self):
        import ctypes
        is_64 = ctypes.sizeof(ctypes.c_void_p) == 8
        self.assertEqual(ctypes.sizeof(win._INPUT), 40 if is_64 else 28)
        if is_64:
            self.assertEqual(ctypes.sizeof(win._MOUSEINPUT), 32)
            self.assertEqual(ctypes.sizeof(win._KEYBDINPUT), 24)

    def test_module_import_is_portable(self):
        # Importing must not require Windows DLLs (already imported above on
        # this Linux test host) and the default backend must stay inert.
        backend = win.WindowsBackend()
        if sys.platform != "win32":
            self.assertFalse(backend.available)
            with self.assertRaises(win.BackendUnavailableError):
                backend.virtual_screen()
            with self.assertRaises(win.BackendUnavailableError):
                backend.window_at_point(1, 1)


if __name__ == "__main__":
    unittest.main()