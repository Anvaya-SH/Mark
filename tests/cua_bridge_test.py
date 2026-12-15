"""Dispatcher tests for backend/mark_cua.py.

Isolated: a fake platform adapter is injected in-process, signing uses a
test-only secret, and no real input, screenshot, shell, or network call is
ever made. CLI tests only exercise fail-closed paths plus --check parsing.
"""

import copy
import hashlib
import hmac
import json
import os
import subprocess
import sys
import time
import unittest
from pathlib import Path
from unittest.mock import patch

REPO_ROOT = Path(__file__).resolve().parents[1]
BACKEND = REPO_ROOT / "backend"
sys.path.insert(0, str(BACKEND))
import mark_cua  # noqa: E402

TEST_SECRET = "ab" * 32  # 64 hex chars: random-32-byte-hex shape, test-only
ALL_PERFORM = list(mark_cua.PERFORM_ACTIONS)


def sign_attestation(att, secret=TEST_SECRET):
    signed = {k: att[k] for k in ("v", "action", "windowId", "pid", "nonce", "exp")}
    message = json.dumps(
        signed, sort_keys=True, separators=(",", ":"), ensure_ascii=True
    ).encode("utf-8")
    return hmac.new(secret.encode("utf-8"), message, hashlib.sha256).hexdigest()


def node_canonical_bytes(signed):
    """Mirror server/cuaDriver.ts canonicalAttestationJson byte-for-byte."""
    raw = json.dumps(signed, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    bs = chr(92)
    out = []
    for ch in raw:
        code = ord(ch)
        if code <= 0x7F:
            out.append(ch)
        elif code <= 0xFFFF:
            out.append(bs + "u%04x" % code)
        else:
            v = code - 0x10000
            out.append(bs + "u%04x" % (0xD800 + (v >> 10)))
            out.append(bs + "u%04x" % (0xDC00 + (v & 0x3FF)))
    return "".join(out).encode("ascii")


def sign_node_style(att, secret=TEST_SECRET):
    signed = {k: att[k] for k in ("v", "action", "windowId", "pid", "nonce", "exp")}
    return hmac.new(secret.encode("utf-8"), node_canonical_bytes(signed), hashlib.sha256).hexdigest()


def make_attestation(action="click", window_id="42", pid=4242, nonce="nonce-1",
                       exp=None, secret=TEST_SECRET, **overrides):
    att = {
        "v": 1,
        "action": action,
        "windowId": window_id,
        "pid": pid,
        "nonce": nonce,
        "exp": int(time.time()) + 30 if exp is None else exp,
    }
    att.update(overrides)
    att["sig"] = sign_attestation(att, secret)
    return att


class FakePlatform:
    def __init__(self, actions=None, caps=None, result=None, caps_exc=None, perform_exc=None):
        self.actions = list(ALL_PERFORM) if actions is None else list(actions)
        self.caps_result = caps
        self.result = {"ok": True} if result is None else result
        self.caps_exc = caps_exc
        self.perform_exc = perform_exc
        self.capability_calls = 0
        self.perform_calls = []

    def capabilities(self):
        self.capability_calls += 1
        if self.caps_exc is not None:
            raise self.caps_exc
        if self.caps_result is not None:
            return copy.deepcopy(self.caps_result)
        return {"ok": True, "platform": "linux", "actions": list(self.actions), "tools": {"fake": True}}

    def perform(self, payload):
        self.perform_calls.append(copy.deepcopy(payload))
        if self.perform_exc is not None:
            raise self.perform_exc
        return copy.deepcopy(self.result)


class CuaBridgeTests(unittest.TestCase):
    def setUp(self):
        self._old_secret = os.environ.get(mark_cua.ATTESTATION_SECRET_ENV)
        os.environ[mark_cua.ATTESTATION_SECRET_ENV] = TEST_SECRET

    def tearDown(self):
        if self._old_secret is None:
            os.environ.pop(mark_cua.ATTESTATION_SECRET_ENV, None)
        else:
            os.environ[mark_cua.ATTESTATION_SECRET_ENV] = self._old_secret

    def use_fake(self, fake):
        patcher = patch.object(mark_cua, "_load_platform", return_value=fake)
        patcher.start()
        self.addCleanup(patcher.stop)
        return fake

    def use_loader_spy(self):
        spy = patch.object(mark_cua, "_load_platform", side_effect=RuntimeError("must not load"))
        started = spy.start()
        self.addCleanup(spy.stop)
        return started

    # -- platform mapping -------------------------------------------------
    def test_platform_name_mapping(self):
        self.assertEqual(mark_cua._platform_name("linux"), "linux")
        self.assertEqual(mark_cua._platform_name("linux2"), "linux")
        self.assertEqual(mark_cua._platform_name("win32"), "windows")
        self.assertEqual(mark_cua._platform_name("darwin"), "macos")
        self.assertIsNone(mark_cua._platform_name("freebsd"))

    def test_capabilities_unknown_host_fails_closed(self):
        with patch.object(mark_cua, "_platform_name", return_value=None):
            result = mark_cua.dispatch({"action": "capabilities"})
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "UNSUPPORTED_HOST")
        self.assertEqual(result["status"], 501)

    def test_capabilities_filters_to_unified_actions(self):
        fake = self.use_fake(FakePlatform(actions=[
            "scroll", "launch_app", "click", "focus_window", "screenshot", "blind_inject",
        ]))
        result = mark_cua.dispatch({"action": "capabilities"})
        self.assertTrue(result["ok"])
        self.assertEqual(result["action"], "capabilities")
        self.assertEqual(result["platform"], "linux")
        self.assertEqual(result["actions"], ["capabilities", "screenshot", "click", "scroll"])
        self.assertEqual(result["tools"], {"fake": True})
        self.assertEqual(fake.perform_calls, [])

    def test_capabilities_adapter_unavailable(self):
        self.use_fake(FakePlatform(caps_exc=RuntimeError("nope")))
        result = mark_cua.capabilities()
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "PLATFORM_UNAVAILABLE")

    # -- basic shape / mode / action gates --------------------------------
    def test_non_object_and_missing_action_payloads(self):
        spy = self.use_loader_spy()
        for payload in (None, [], "click", 42):
            result = mark_cua.dispatch(payload)
            self.assertEqual(result["code"], "INVALID_PAYLOAD", payload)
        result = mark_cua.dispatch({"mode": "host", "hostControlAllowed": True})
        self.assertEqual(result["code"], "INVALID_PAYLOAD")
        self.assertEqual(spy.call_count, 0)

    def test_unsupported_actions_never_reach_platform(self):
        spy = self.use_loader_spy()
        for action in ("launch_app", "focus_window", "focus_workspace", "close_window",
                       "blind_inject", "browser_action", "open_tab", "explode"):
            result = mark_cua.dispatch({
                "mode": "host", "hostControlAllowed": True, "action": action,
                "targetAttestation": make_attestation(action=action),
            })
            self.assertEqual(result["code"], "UNSUPPORTED_ACTION", action)
            self.assertEqual(result["status"], 400, action)
        self.assertEqual(spy.call_count, 0)

    def test_non_host_mode_rejected(self):
        spy = self.use_loader_spy()
        for mode in (None, "microvm", "browser-cdp"):
            payload = {"action": "screenshot", "hostControlAllowed": True}
            if mode is not None:
                payload["mode"] = mode
            result = mark_cua.dispatch(payload)
            self.assertEqual(result["code"], "UNSUPPORTED_MODE", mode)
        self.assertEqual(spy.call_count, 0)

    def test_host_gate_requires_exact_true(self):
        spy = self.use_loader_spy()
        for value in (False, None, "true", 1):
            payload = {"mode": "host", "action": "screenshot"}
            if value is not None:
                payload["hostControlAllowed"] = value
            result = mark_cua.dispatch(payload)
            self.assertEqual(result["code"], "HOST_CONTROL_DISABLED", value)
            self.assertEqual(result["status"], 403, value)
        self.assertEqual(spy.call_count, 0)

    # -- attestation gates --------------------------------------------------
    def input_payload(self, action="click", **extra):
        payload = {"mode": "host", "hostControlAllowed": True, "action": action}
        payload.update(extra)
        return payload

    def test_input_without_attestation_fails_closed(self):
        spy = self.use_loader_spy()
        for action, extra in (("click", {"x": 1, "y": 2}), ("type", {"text": "hi"}),
                              ("key", {"key": "Return"}), ("scroll", {"dy": -1}),
                              ("move", {"x": 1, "y": 2}), ("double_click", {"x": 1, "y": 2})):
            result = mark_cua.dispatch(self.input_payload(action, **extra))
            self.assertEqual(result["code"], "TARGET_ATTESTATION_REQUIRED", action)
        self.assertEqual(spy.call_count, 0)

    def test_valid_attestation_forwards_verified_identity(self):
        fake = self.use_fake(FakePlatform(result={"ok": True, "button": "left"}))
        att = make_attestation(action="click")
        att["extra"] = "evil"
        payload = self.input_payload(
            "click", x=10, y=20, windowId="spoofed", pid=111, targetAttestation=att,
        )
        result = mark_cua.dispatch(payload)
        self.assertTrue(result["ok"])
        self.assertEqual(len(fake.perform_calls), 1)
        forwarded = fake.perform_calls[0]
        self.assertEqual(forwarded["windowId"], "42")
        self.assertEqual(forwarded["pid"], 4242)
        self.assertEqual(forwarded["targetAttestation"]["windowId"], "42")
        self.assertEqual(forwarded["targetAttestation"]["pid"], 4242)
        self.assertNotIn("extra", forwarded["targetAttestation"])
        self.assertEqual((forwarded["x"], forwarded["y"]), (10, 20))

    def test_all_input_actions_accept_valid_attestation(self):
        fake = self.use_fake(FakePlatform())
        cases = [
            ("move", {"x": 1, "y": 2}),
            ("click", {"x": 1, "y": 2}),
            ("double_click", {}),
            ("type", {"text": "hello"}),
            ("key", {"key": "ctrl+l"}),
            ("scroll", {"deltaY": -3}),
        ]
        for action, extra in cases:
            payload = self.input_payload(action, targetAttestation=make_attestation(action=action), **extra)
            result = mark_cua.dispatch(payload)
            self.assertTrue(result["ok"], (action, result))
        self.assertEqual([c["action"] for c in fake.perform_calls], [a for a, _ in cases])
        scroll_forwarded = fake.perform_calls[-1]
        self.assertEqual(scroll_forwarded["dy"], -3)

    def test_attestation_tampering_fails_closed(self):
        fake = self.use_fake(FakePlatform())
        base = self.input_payload("click", x=1, y=2)

        # Signed for a different action.
        result = mark_cua.dispatch({**base, "targetAttestation": make_attestation(action="type")})
        self.assertEqual(result["code"], "TARGET_ATTESTATION_MISMATCH")

        # Window tampered after signing.
        att = make_attestation(action="click")
        att["windowId"] = "999"
        result = mark_cua.dispatch({**base, "targetAttestation": att})
        self.assertEqual(result["code"], "TARGET_ATTESTATION_INVALID")

        # Pid tampered after signing.
        att = make_attestation(action="click")
        att["pid"] = 7
        result = mark_cua.dispatch({**base, "targetAttestation": att})
        self.assertEqual(result["code"], "TARGET_ATTESTATION_INVALID")

        # Wrong secret.
        result = mark_cua.dispatch({**base, "targetAttestation": make_attestation(action="click", secret="cd" * 32)})
        self.assertEqual(result["code"], "TARGET_ATTESTATION_INVALID")

        # Non-hex sig.
        att = make_attestation(action="click")
        att["sig"] = "not-hex"
        result = mark_cua.dispatch({**base, "targetAttestation": att})
        self.assertEqual(result["code"], "TARGET_ATTESTATION_INVALID")

        self.assertEqual(fake.perform_calls, [])

    def test_attestation_expiry_window(self):
        fake = self.use_fake(FakePlatform())
        base = self.input_payload("click", x=1, y=2)
        past = make_attestation(action="click", exp=int(time.time()) - 5)
        result = mark_cua.dispatch({**base, "targetAttestation": past})
        self.assertEqual(result["code"], "TARGET_ATTESTATION_EXPIRED")
        far = make_attestation(action="click", exp=int(time.time()) + 3600)
        result = mark_cua.dispatch({**base, "targetAttestation": far})
        self.assertEqual(result["code"], "TARGET_ATTESTATION_INVALID")
        self.assertEqual(fake.perform_calls, [])

    def test_attestation_malformed_fields(self):
        fake = self.use_fake(FakePlatform())
        base = self.input_payload("click", x=1, y=2)
        bad_overrides = [
            {"v": 2}, {"windowId": ""}, {"windowId": 42}, {"pid": 0},
            {"pid": -1}, {"pid": True}, {"pid": "4242"}, {"nonce": ""},
            {"nonce": 12}, {"exp": "soon"},
        ]
        for overrides in bad_overrides:
            att = make_attestation(action="click", **overrides)
            result = mark_cua.dispatch({**base, "targetAttestation": att})
            self.assertEqual(result["code"], "TARGET_ATTESTATION_INVALID", overrides)
        result = mark_cua.dispatch({**base, "targetAttestation": "nope"})
        self.assertEqual(result["code"], "TARGET_ATTESTATION_INVALID")
        self.assertEqual(fake.perform_calls, [])

    def test_missing_or_malformed_secret_fails_closed(self):
        fake = self.use_fake(FakePlatform())
        payload = self.input_payload(
            "click", x=1, y=2,
            targetAttestation=make_attestation(action="click"),
        )
        os.environ.pop(mark_cua.ATTESTATION_SECRET_ENV, None)
        result = mark_cua.dispatch(payload)
        self.assertEqual(result["code"], "TARGET_ATTESTATION_UNAVAILABLE")
        os.environ[mark_cua.ATTESTATION_SECRET_ENV] = "too-short"
        result = mark_cua.dispatch(payload)
        self.assertEqual(result["code"], "TARGET_ATTESTATION_UNAVAILABLE")
        self.assertEqual(fake.perform_calls, [])

    # -- payload validation ---------------------------------------------------
    def test_invalid_action_payloads_never_reach_platform(self):
        fake = self.use_fake(FakePlatform())
        cases = [
            ("move", {"x": 1}),
            ("move", {"x": 1.5, "y": 2}),
            ("move", {"x": True, "y": 2}),
            ("click", {"x": 1}),
            ("click", {"x": "1", "y": 2}),
            ("click", {"x": 1, "y": 2, "button": "sideways"}),
            ("type", {"text": ""}),
            ("type", {"text": 5}),
            ("key", {"key": ""}),
            ("key", {"key": "a\nb"}),
            ("scroll", {"dy": "-3"}),
        ]
        for action, extra in cases:
            payload = self.input_payload(action, targetAttestation=make_attestation(action=action), **extra)
            result = mark_cua.dispatch(payload)
            self.assertEqual(result["code"], "INVALID_PAYLOAD", (action, extra))
        self.assertEqual(fake.perform_calls, [])

    def test_screenshot_region_validation_and_identity_stripping(self):
        fake = self.use_fake(FakePlatform(result={"ok": True, "width": 3, "height": 4}))
        bad = {"mode": "host", "hostControlAllowed": True, "action": "screenshot",
               "region": {"x": 0, "y": 0, "width": 0, "height": 10}}
        result = mark_cua.dispatch(bad)
        self.assertEqual(result["code"], "INVALID_PAYLOAD")

        good = {"mode": "host", "hostControlAllowed": True, "action": "screenshot",
                "region": {"x": 0, "y": 0, "width": 10, "height": 10},
                "windowId": "spoofed", "pid": 111,
                "targetAttestation": {"bogus": True}}
        result = mark_cua.dispatch(good)
        self.assertTrue(result["ok"])
        self.assertEqual(result["width"], 3)
        forwarded = fake.perform_calls[0]
        self.assertNotIn("windowId", forwarded)
        self.assertNotIn("pid", forwarded)
        self.assertNotIn("targetAttestation", forwarded)

    # -- platform interaction / normalization ---------------------------------
    def test_platform_must_advertise_action(self):
        fake = self.use_fake(FakePlatform(actions=["screenshot"]))
        payload = self.input_payload(
            "click", x=1, y=2, targetAttestation=make_attestation(action="click"),
        )
        result = mark_cua.dispatch(payload)
        self.assertEqual(result["code"], "UNSUPPORTED_ACTION")
        self.assertEqual(fake.perform_calls, [])

    def test_success_result_normalization(self):
        fake = self.use_fake(FakePlatform(result={
            "ok": True, "width": 800, "height": 600, "imageBase64": "AAAA",
            "code": "STALE", "status": 999,
        }))
        payload = {"mode": "host", "hostControlAllowed": True, "action": "screenshot"}
        result = mark_cua.dispatch(payload)
        self.assertTrue(result["ok"])
        self.assertEqual(result["action"], "screenshot")
        self.assertEqual(result["mode"], "host")
        self.assertEqual(result["platform"], "linux")
        self.assertEqual(result["imageBase64"], "AAAA")
        self.assertNotIn("code", result)
        self.assertNotIn("status", result)

    def test_failure_result_normalization(self):
        fake = self.use_fake(FakePlatform(result={"ok": False, "error": "boom", "status": 502}))
        payload = {"mode": "host", "hostControlAllowed": True, "action": "active_window"}
        result = mark_cua.dispatch(payload)
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "PLATFORM_ERROR")
        self.assertEqual(result["status"], 502)
        self.assertEqual(result["error"], "boom")

        fake2 = self.use_fake(FakePlatform(result={"ok": False}))
        result = mark_cua.dispatch(payload)
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"], "platform action failed")
        self.assertEqual(len(fake2.perform_calls), 1)

    def test_platform_exception_and_non_dict_result(self):
        payload = {"mode": "host", "hostControlAllowed": True, "action": "list_windows"}
        self.use_fake(FakePlatform(perform_exc=RuntimeError("kapow")))
        result = mark_cua.dispatch(payload)
        self.assertEqual(result["code"], "PLATFORM_ERROR")

        self.use_fake(FakePlatform(result=["not", "a", "dict"]))
        result = mark_cua.dispatch(payload)
        self.assertEqual(result["code"], "PLATFORM_ERROR")

    def test_capabilities_failure_blocks_perform(self):
        fake = self.use_fake(FakePlatform(caps={"ok": False, "error": "down"}))
        payload = {"mode": "host", "hostControlAllowed": True, "action": "list_windows"}
        result = mark_cua.dispatch(payload)
        self.assertEqual(result["code"], "PLATFORM_UNAVAILABLE")
        self.assertEqual(fake.perform_calls, [])

    def test_integral_float_coords_coerced_fractional_rejected(self):
        fake = self.use_fake(FakePlatform())
        payload = self.input_payload(
            "move", x=10.0, y=20.0, targetAttestation=make_attestation(action="move"),
        )
        result = mark_cua.dispatch(payload)
        self.assertTrue(result["ok"], result)
        forwarded = fake.perform_calls[-1]
        self.assertEqual((forwarded["x"], forwarded["y"]), (10, 20))
        self.assertIs(type(forwarded["x"]), int)

        payload = self.input_payload(
            "click", x=10.5, y=20, targetAttestation=make_attestation(action="click"),
        )
        result = mark_cua.dispatch(payload)
        self.assertEqual(result["code"], "INVALID_PAYLOAD")

        payload = self.input_payload(
            "scroll", dy=-3, x=5, targetAttestation=make_attestation(action="scroll"),
        )
        result = mark_cua.dispatch(payload)
        self.assertEqual(result["code"], "INVALID_PAYLOAD")
        self.assertEqual(len(fake.perform_calls), 1)

    def test_node_canonical_del_and_unicode_window_ids(self):
        fake = self.use_fake(FakePlatform())
        for wid in ("win\x7f-1", "win-\u00fc-\U0001f600", r"win\u007f-literal"):
            att = {
                "v": 1, "action": "click", "windowId": wid, "pid": 4242,
                "nonce": "nonce-9", "exp": int(time.time()) + 30,
            }
            att["sig"] = sign_node_style(att)
            payload = self.input_payload("click", x=1, y=2, targetAttestation=att)
            result = mark_cua.dispatch(payload)
            self.assertTrue(result["ok"], (wid, result))
            self.assertEqual(fake.perform_calls[-1]["windowId"], wid)

    # -- CLI --------------------------------------------------------------------
    def run_cli(self, args, stdin_text=""):
        return subprocess.run(
            [sys.executable, str(BACKEND / "mark_cua.py"), *args],
            input=stdin_text, text=True, capture_output=True, timeout=30, cwd=str(REPO_ROOT),
        )

    def test_cli_check_emits_single_json_object(self):
        proc = self.run_cli(["--check"])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        lines = [line for line in proc.stdout.strip().splitlines() if line.strip()]
        self.assertEqual(len(lines), 1)
        result = json.loads(lines[0])
        self.assertIsInstance(result.get("ok"), bool)
        self.assertEqual(result.get("action"), "capabilities")

    def test_cli_stdin_host_gate_fail_closed(self):
        payload = {"mode": "host", "action": "screenshot", "hostControlAllowed": False}
        proc = self.run_cli(["--stdin"], json.dumps(payload))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        result = json.loads(proc.stdout)
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "HOST_CONTROL_DISABLED")

    def test_cli_stdin_invalid_json(self):
        proc = self.run_cli(["--stdin"], "{nope")
        self.assertEqual(proc.returncode, 1)
        result = json.loads(proc.stdout)
        self.assertEqual(result["code"], "INVALID_JSON")


if __name__ == "__main__":
    unittest.main()