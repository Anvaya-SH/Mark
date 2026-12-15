"""Isolated Python-core CUA wiring tests.

Run with the backend venv, e.g.:
    backend/.venv/bin/python tests/cua_core_test.py

No real agent, provider, screenshot, or host input is involved: the agent
is a fake ``run_agent.AIAgent`` and the Node transport is a mocked
``urllib.request.urlopen``. Nothing here calls the full test suite.
"""

from __future__ import annotations

import json
import os
import sys
import threading
import types
import unittest
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock
from urllib.parse import urlparse

BACKEND_DIR = Path(__file__).resolve().parents[1] / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import mark_api  # noqa: E402
import tools.mark_tools as mark_tools  # noqa: E402
from agent.inline_tool_executors import INLINE_TOOL_EXECUTORS  # noqa: E402
from tools.registry import registry  # noqa: E402

_REAL_BUILD_CUA_OPENER = mark_tools._build_cua_opener


class FakeOpener:
    """Test double for the secure CUA opener: delegates to the fake transport."""

    def __init__(self, transport: FakeNodeTransport) -> None:
        self._transport = transport

    def open(self, req, timeout=None):
        return self._transport.urlopen(req, timeout=timeout)


def _dispatch(name: str, args: dict) -> dict:
    result = registry.dispatch(name, args)
    if isinstance(result, str):
        return json.loads(result)
    return {"_raw": result}


class _FakeHTTPResponse:
    def __init__(self, payload: dict) -> None:
        self._raw = json.dumps(payload).encode("utf-8")

    def read(self) -> bytes:
        return self._raw

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class FakeNodeTransport:
    """Mocked Node transport at the urllib layer (MARK_API_URL origin)."""

    def __init__(self) -> None:
        self.calls: list[dict] = []
        self.lock = threading.Lock()
        self.barrier: threading.Barrier | None = None
        self.host_control = True
        self.cua_responses: dict[str, dict] = {}
        self.default_cua = {
            "ok": True,
            "platform": "niri",
            "width": 1920,
            "height": 1080,
            "actions": [
                "capabilities", "screenshot", "ocr_screen", "active_window",
                "list_windows", "list_workspaces", "move", "click",
                "double_click", "type", "key", "scroll", "open_editor",
            ],
        }

    def urlopen(self, req, timeout=None):
        url = req.full_url
        headers = {k.lower(): v for k, v in req.header_items()}
        data = json.loads(req.data.decode("utf-8")) if req.data else None
        with self.lock:
            self.calls.append({
                "url": url, "headers": headers, "data": data,
                "thread": threading.current_thread().name,
            })
        path = urlparse(url).path
        if path == "/api/cua/action":
            if self.barrier is not None:
                self.barrier.wait(timeout=10)
            action = (data or {}).get("action")
            return _FakeHTTPResponse(self.cua_responses.get(action, dict(self.default_cua)))
        if path == "/api/preferences":
            return _FakeHTTPResponse({"preferences": {"hostControlAllowed": self.host_control}})
        if path.startswith("/api/terminal/"):
            return _FakeHTTPResponse({"ok": True, "stdout": "ran"})
        return _FakeHTTPResponse({"ok": True})

    def cua_calls(self) -> list[dict]:
        return [c for c in self.calls if urlparse(c["url"]).path == "/api/cua/action"]

    def terminal_exec_calls(self) -> list[dict]:
        return [c for c in self.calls if "/exec" in urlparse(c["url"]).path]


class FakeAgent:
    instances: list["FakeAgent"] = []
    script = None  # callable(agent) run inside run_conversation

    def __init__(self, **kwargs) -> None:
        self.kwargs = kwargs
        self.results: dict = {}
        self.delegate_calls = 0
        FakeAgent.instances.append(self)

    def _dispatch_delegate_task(self, args=None, **_kw):
        self.delegate_calls += 1
        return json.dumps({"ok": True, "delegated": True})

    def interrupt(self, *args, **kwargs):
        pass

    def run_conversation(self, user_message=None, conversation_history=None, stream_callback=None):
        if FakeAgent.script is not None:
            FakeAgent.script(self)
        return {"final_response": "done", "completed": True}


class _CuaTestBase(unittest.TestCase):
    def setUp(self) -> None:
        self.transport = FakeNodeTransport()
        FakeAgent.instances = []
        FakeAgent.script = None
        self.yolo_calls: list[tuple[str, str]] = []

        self._env_patch = mock.patch.dict(os.environ)
        self._env_patch.start()
        self.addCleanup(self._env_patch.stop)
        os.environ.pop("MARK_API_URL", None)

        self._urlopen_patch = mock.patch.object(urllib.request, "urlopen", self.transport.urlopen)
        self._urlopen_patch.start()
        self.addCleanup(self._urlopen_patch.stop)
        self._opener_patch = mock.patch.object(
            mark_tools, "_build_cua_opener", lambda: FakeOpener(self.transport)
        )
        self._opener_patch.start()
        self.addCleanup(self._opener_patch.stop)

        self._creds_patch = mock.patch.object(
            mark_api, "_detect_provider_credentials",
            return_value={"hasLlmKey": True, "antigravityOAuthConnected": False, "agyAvailable": False},
        )
        self._creds_patch.start()
        self.addCleanup(self._creds_patch.stop)

        self._prev_run_agent = sys.modules.get("run_agent")
        fake_run_agent = types.ModuleType("run_agent")
        fake_run_agent.AIAgent = FakeAgent
        sys.modules["run_agent"] = fake_run_agent
        self.addCleanup(self._restore_run_agent)

        self._prev_approval = sys.modules.get("approval")
        self._prev_gate = sys.modules.get("approval.gate")
        class _FakeGateModule(types.ModuleType):
            def __getattr__(self, name):
                if name.startswith("__"):
                    raise AttributeError(name)
                return lambda *args, **kwargs: None

        fake_gate = _FakeGateModule("approval.gate")
        fake_gate.enable_session_yolo = lambda key: self.yolo_calls.append(("enable", key))
        fake_gate.disable_session_yolo = lambda key: self.yolo_calls.append(("disable", key))
        fake_approval = types.ModuleType("approval")
        fake_approval.__path__ = []  # type: ignore[attr-defined]
        fake_approval.gate = fake_gate
        sys.modules["approval"] = fake_approval
        sys.modules["approval.gate"] = fake_gate
        self.addCleanup(self._restore_approval_modules)

    def _restore_run_agent(self) -> None:
        if self._prev_run_agent is None:
            sys.modules.pop("run_agent", None)
        else:
            sys.modules["run_agent"] = self._prev_run_agent

    def _restore_approval_modules(self) -> None:
        for name, prev in (("approval", self._prev_approval), ("approval.gate", self._prev_gate)):
            if prev is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = prev

    def _task_info(self) -> dict:
        return {"task_run_id": str(uuid.uuid4()), "max_runtime_ms": 60000}

    def _run_agent(self, *, cua: bool, script=None, token: str | None = "tok-agent-1", host_control_allowed: bool = True):
        FakeAgent.script = script
        task_run = mark_api._TaskRun(str(uuid.uuid4()), 60000)
        result = mark_api._try_run_mark_agent(
            prompt="hi", history=[], project_path=None, system_prompt=None,
            model="some-model", allow_tools=True, provider=None,
            host_control_allowed=host_control_allowed, session_id="conv-1", task_run=task_run,
            cua=cua, cua_token=token if cua else None,
        )
        return result, task_run


class CuaPayloadParseTests(_CuaTestBase):
    def _parse(self, payload, *, host=True, task=True):
        return mark_api._parse_cua_payload(
            payload, host_control_allowed=host,
            task_info=self._task_info() if task else None,
        )

    def test_valid_cua_task(self):
        info, error, _ = self._parse({"cua": True, "cuaToken": "tok-123"})
        self.assertIsNone(error)
        self.assertEqual(info["cua_token"], "tok-123")

    def test_absent_and_false_without_token_are_normal_runs(self):
        self.assertEqual(self._parse({})[:2], (None, None))
        self.assertEqual(self._parse({"cua": False})[:2], (None, None))

    def test_token_without_cua_true_rejected(self):
        _, error, _ = self._parse({"cuaToken": "tok-123"})
        self.assertEqual(error["code"], "invalid_cua")
        _, error, _ = self._parse({"cua": False, "cuaToken": "tok-123"})
        self.assertEqual(error["code"], "invalid_cua")

    def test_cua_requires_task_host_and_token(self):
        _, error, _ = self._parse({"cua": True, "cuaToken": "t"}, task=False)
        self.assertEqual(error["code"], "invalid_cua_task_run")
        _, error, _ = self._parse({"cua": True, "cuaToken": "t"}, host=False)
        self.assertEqual(error["code"], "invalid_cua_host_control")
        for bad in ("", "   ", 123, None):
            _, error, _ = self._parse({"cua": True, "cuaToken": bad})
            self.assertEqual(error["code"], "invalid_cua_token", bad)
        _, error, _ = self._parse({"cua": True})
        self.assertEqual(error["code"], "invalid_cua_token")

    def test_cua_requires_allow_tools_true_when_present(self):
        _, error, _ = self._parse({"cua": True, "cuaToken": "t", "allowTools": False})
        self.assertEqual(error["code"], "invalid_cua")


class CuaDispatchTests(_CuaTestBase):
    def test_screenshot_omits_base64_and_never_leaks_token(self):
        self.transport.cua_responses["screenshot"] = {
            "ok": True, "platform": "niri", "width": 1920, "height": 1080,
            "imageBase64": "QUJD" * 2000, "actions": ["ocr_screen"],
        }
        with mark_tools.cua_run_scope("secret-token-xyz"):
            result = _dispatch("mark_host_desktop", {"action": "screenshot"})
        self.assertTrue(result["ok"])
        self.assertNotIn("QUJD", json.dumps(result))
        self.assertNotIn("secret-token-xyz", json.dumps(result))
        self.assertIn("1920x1080", result["screenshot"])
        calls = self.transport.cua_calls()
        self.assertEqual(len(calls), 1)
        self.assertTrue(calls[0]["url"].endswith("/api/cua/action"))
        self.assertEqual(calls[0]["headers"].get("x-mark-cua-token"), "secret-token-xyz")
        self.assertEqual(calls[0]["data"], {"action": "screenshot"})

    def test_capabilities_and_ocr_passthrough(self):
        self.transport.cua_responses["ocr_screen"] = {
            "ok": True, "platform": "niri", "width": 800, "height": 600,
            "data": {"elements": [{"text": "OK", "x": 10, "y": 20, "imageBase64": "DROP-ME"}]},
        }
        with mark_tools.cua_run_scope("tok-1"):
            caps = _dispatch("mark_host_desktop", {"action": "capabilities"})
            ocr = _dispatch("mark_host_desktop", {"action": "ocr_screen", "query": "OK"})
        self.assertTrue(caps["ok"])
        for action in ("active_window", "list_windows", "open_editor"):
            self.assertIn(action, caps["actions"])
        self.assertTrue(ocr["ok"])
        self.assertEqual(ocr["data"]["elements"][0]["text"], "OK")
        self.assertNotIn("DROP-ME", json.dumps(ocr))
        self.assertEqual(self.transport.cua_calls()[1]["data"], {"action": "ocr_screen", "query": "OK"})

    def test_open_editor_takes_no_args_in_payload(self):
        with mark_tools.cua_run_scope("tok-1"):
            result = _dispatch("mark_host_desktop", {"action": "open_editor", "x": 5, "y": 6, "text": "hi"})
        self.assertTrue(result["ok"])
        self.assertEqual(self.transport.cua_calls()[0]["data"], {"action": "open_editor"})
        self.assertIn("active_window", result["guidance"])

    def test_unavailable_result_never_claims_success(self):
        self.transport.cua_responses["click"] = {"ok": False, "error": "no display", "code": "cua_unavailable"}
        with mark_tools.cua_run_scope("tok-1"):
            result = _dispatch("mark_host_desktop", {"action": "click", "x": 1, "y": 2})
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "cua_unavailable")
        self.assertIn("Do not claim success", result["guidance"])

    def test_disallowed_actions_denied_without_transport(self):
        with mark_tools.cua_run_scope("tok-1"):
            for action in ("launch_app", "focus_window", "close_window", "exec"):
                result = _dispatch("mark_host_desktop", {"action": action})
                self.assertFalse(result["ok"], action)
                self.assertEqual(result["code"], "invalid_cua_action_args", action)
        self.assertEqual(self.transport.cua_calls(), [])

    def test_click_requires_coordinates_without_transport(self):
        with mark_tools.cua_run_scope("tok-1"):
            result = _dispatch("mark_host_desktop", {"action": "click"})
        self.assertFalse(result["ok"])
        self.assertEqual(self.transport.cua_calls(), [])

    def test_forbidden_routing_or_token_args_denied_without_transport(self):
        with mark_tools.cua_run_scope("scoped-token"):
            for extra in ({"cuaToken": "evil"}, {"url": "http://example.com/x"}, {"mode": "microvm"}):
                args = {"action": "click", "x": 1, "y": 2, **extra}
                result = _dispatch("mark_host_desktop", args)
                self.assertFalse(result["ok"], extra)
                self.assertEqual(result.get("code"), "cua_scope_violation", extra)
        self.assertEqual(self.transport.calls, [])

    def test_other_registry_and_direct_tools_denied_in_cua(self):
        with mark_tools.cua_run_scope("tok-1"):
            denied = _dispatch("mark_terminal_exec", {"action": "exec", "command": "id"})
            self.assertEqual(denied["code"], "cua_tool_denied")
            direct = json.loads(mark_tools._tool_terminal_exec(action="exec", command="id"))
            self.assertEqual(direct["code"], "cua_tool_denied")
            mcp = json.loads(mark_tools._tool_mcp("herdr", "list", {}))
            self.assertEqual(mcp["code"], "cua_tool_denied")
        self.assertEqual(self.transport.calls, [])

    def test_inline_tools_denied_in_cua_except_todo_entry_unwrapped(self):
        self.assertFalse(getattr(INLINE_TOOL_EXECUTORS["todo_list"], "_mark_cua_guarded", False))
        with mark_tools.cua_run_scope("tok-1"):
            for name in ("memory", "delegate_task", "session_search"):
                result = json.loads(INLINE_TOOL_EXECUTORS[name](object(), {}, None))
                self.assertEqual(result["code"], "cua_tool_denied", name)

    def test_concurrent_cua_runs_keep_their_own_tokens(self):
        self.transport.barrier = threading.Barrier(2)
        outcomes: dict[str, dict] = {}

        def run(thread_name: str, token: str) -> None:
            with mark_tools.cua_run_scope(token):
                outcomes[thread_name] = _dispatch("mark_host_desktop", {"action": "capabilities"})

        threads = [
            threading.Thread(target=run, args=("cua-a", "token-AAAA"), name="cua-a"),
            threading.Thread(target=run, args=("cua-b", "token-BBBB"), name="cua-b"),
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=15)
        self.assertTrue(all(outcomes[t.name]["ok"] for t in threads))
        by_thread = {c["thread"]: c["headers"].get("x-mark-cua-token") for c in self.transport.cua_calls()}
        self.assertEqual(by_thread, {"cua-a": "token-AAAA", "cua-b": "token-BBBB"})

    def test_cua_scope_does_not_leak_to_concurrent_normal_thread(self):
        inside = threading.Event()
        release = threading.Event()
        outcome: dict = {}

        def cua_thread() -> None:
            with mark_tools.cua_run_scope("tok-a"):
                outcome["before"] = _dispatch("mark_terminal_exec", {"action": "exec", "command": "id"})
                inside.set()
                self.assertTrue(release.wait(timeout=10))
                outcome["after"] = _dispatch("mark_terminal_exec", {"action": "exec", "command": "id"})

        thread = threading.Thread(target=cua_thread, name="cua-thread")
        thread.start()
        self.assertTrue(inside.wait(timeout=10))
        normal = _dispatch("mark_terminal_exec", {"action": "exec", "command": "id"})
        release.set()
        thread.join(timeout=15)
        self.assertTrue(normal["ok"])
        self.assertEqual(outcome["before"]["code"], "cua_tool_denied")
        self.assertEqual(outcome["after"]["code"], "cua_tool_denied")
        self.assertEqual(len(self.transport.terminal_exec_calls()), 1)

    def test_windows_ocr_failure_gives_window_metadata_observation(self):
        self.transport.cua_responses["ocr_screen"] = {
            "ok": False, "platform": "windows", "error": "OCR is not available on Windows",
            "code": "ocr_unavailable",
            "data": {"windows": [{"title": "Untitled - Notepad", "focused": True}]},
        }
        with mark_tools.cua_run_scope("tok-1"):
            result = _dispatch("mark_host_desktop", {"action": "ocr_screen"})
        self.assertFalse(result["ok"])
        self.assertFalse(result["ocrAvailable"])
        self.assertIn("cannot see on-screen text", result["guidance"])
        self.assertIn("active_window/list_windows", result["guidance"])
        self.assertEqual(result["data"]["windows"][0]["title"], "Untitled - Notepad")

    def test_windows_capabilities_without_ocr_explains_limitation(self):
        self.transport.cua_responses["capabilities"] = {
            "ok": True, "platform": "windows",
            "actions": ["capabilities", "screenshot", "active_window", "list_windows"],
        }
        with mark_tools.cua_run_scope("tok-1"):
            result = _dispatch("mark_host_desktop", {"action": "capabilities"})
        self.assertTrue(result["ok"])
        self.assertFalse(result["ocrAvailable"])
        self.assertIn("OCR is not in this host's listed actions", result["guidance"])
        self.assertIn("window metadata", result["guidance"])

    def test_windows_screenshot_says_model_cannot_see_it(self):
        self.transport.cua_responses["screenshot"] = {
            "ok": True, "platform": "win32", "width": 800, "height": 600,
            "imageBase64": "QUJD" * 500,
        }
        with mark_tools.cua_run_scope("tok-1"):
            result = _dispatch("mark_host_desktop", {"action": "screenshot"})
        self.assertTrue(result["ok"])
        self.assertNotIn("QUJD", json.dumps(result))
        self.assertFalse(result["ocrAvailable"])
        self.assertIn("cannot see the screenshot", result["guidance"])
        self.assertIn("window metadata", result["guidance"])

    def test_windows_ocr_empty_result_warns_without_coordinates(self):
        self.transport.cua_responses["ocr_screen"] = {
            "ok": True, "platform": "windows", "data": {"elements": []},
        }
        with mark_tools.cua_run_scope("tok-1"):
            result = _dispatch("mark_host_desktop", {"action": "ocr_screen"})
        self.assertIn("No on-screen text elements were returned", result["guidance"])
        self.assertNotIn("Use coordinates from this latest observation", result["guidance"])
        self.assertIn("do not invent coordinates", result["guidance"])

    def test_scroll_forwards_integer_xy_and_both_deltas(self):
        with mark_tools.cua_run_scope("tok-1"):
            result = _dispatch(
                "mark_host_desktop",
                {"action": "scroll", "x": 100.0, "y": 200, "dx": 0, "dy": -3},
            )
        self.assertTrue(result["ok"], result)
        payload = self.transport.cua_calls()[0]["data"]
        self.assertEqual(payload, {"action": "scroll", "x": 100, "y": 200, "dx": 0, "dy": -3})
        for field in ("x", "y", "dx", "dy"):
            self.assertIs(type(payload[field]), int, field)

    def test_scroll_delta_y_fallback_still_requires_dx_and_xy(self):
        with mark_tools.cua_run_scope("tok-1"):
            result = _dispatch(
                "mark_host_desktop",
                {"action": "scroll", "x": 10, "y": 20, "dx": 0, "delta_y": 5},
            )
        self.assertTrue(result["ok"], result)
        self.assertEqual(self.transport.cua_calls()[0]["data"]["dy"], 5)

    def test_scroll_missing_coordinates_or_deltas_denied_without_transport(self):
        bad_args = [
            {"action": "scroll", "dx": 0, "dy": 3},                    # no x/y
            {"action": "scroll", "x": 10, "dx": 0, "dy": 3},           # no y
            {"action": "scroll", "x": 10, "y": 20, "dy": 3},           # no dx
            {"action": "scroll", "x": 10, "y": 20, "dx": 0},           # no dy
            {"action": "scroll", "x": "10", "y": 20, "dx": 0, "dy": 3},  # non-integer x
            {"action": "scroll", "x": 10, "y": 20, "dx": 0, "dy": 1.5},  # fractional dy
        ]
        with mark_tools.cua_run_scope("tok-1"):
            for args in bad_args:
                result = _dispatch("mark_host_desktop", args)
                self.assertFalse(result["ok"], args)
                self.assertEqual(result["code"], "invalid_cua_action_args", args)
        self.assertEqual(self.transport.cua_calls(), [])

    def test_linux_screenshot_without_listed_ocr_reports_limitation_honestly(self):
        self.transport.cua_responses["screenshot"] = {
            "ok": True, "platform": "linux", "width": 1920, "height": 1080,
            "imageBase64": "QUJD" * 500,
            "actions": ["capabilities", "screenshot", "active_window", "list_windows", "scroll"],
        }
        with mark_tools.cua_run_scope("tok-1"):
            result = _dispatch("mark_host_desktop", {"action": "screenshot"})
        self.assertTrue(result["ok"])
        self.assertNotIn("QUJD", json.dumps(result))
        self.assertFalse(result["ocrAvailable"])
        self.assertIn("cannot see the screenshot", result["guidance"])
        self.assertIn("window metadata", result["guidance"])

    def test_mac_ocr_failure_with_generic_code_reports_limitation_honestly(self):
        self.transport.cua_responses["ocr_screen"] = {
            "ok": False, "platform": "darwin",
            "error": "screen text service down", "code": "cua_unavailable",
        }
        with mark_tools.cua_run_scope("tok-1"):
            result = _dispatch("mark_host_desktop", {"action": "ocr_screen"})
        self.assertFalse(result["ok"])
        self.assertFalse(result["ocrAvailable"])
        self.assertIn("cannot see on-screen text", result["guidance"])
        self.assertIn("active_window/list_windows", result["guidance"])
        self.assertIn("do not claim the action succeeded", result["guidance"])

    def test_linux_capabilities_without_ocr_reports_limitation_honestly(self):
        self.transport.cua_responses["capabilities"] = {
            "ok": True, "platform": "linux",
            "actions": ["capabilities", "screenshot", "active_window", "list_windows"],
        }
        with mark_tools.cua_run_scope("tok-1"):
            result = _dispatch("mark_host_desktop", {"action": "capabilities"})
        self.assertTrue(result["ok"])
        self.assertFalse(result["ocrAvailable"])
        self.assertIn("OCR is not in this host's listed actions", result["guidance"])

    def test_outside_cua_legacy_route_and_payload_preserved(self):
        result = _dispatch("mark_host_desktop", {"action": "screenshot"})
        self.assertTrue(result["ok"])
        legacy_calls = [c for c in self.transport.calls if c["url"].endswith("/api/computer-use/action")]
        self.assertEqual(len(legacy_calls), 1)
        call = legacy_calls[0]
        self.assertEqual(call["data"].get("mode"), "host")
        self.assertNotIn("x-mark-cua-token", call["headers"])

    def test_non_loopback_node_url_refuses_to_send_token(self):
        os.environ["MARK_API_URL"] = "https://example.com:8443"
        with mark_tools.cua_run_scope("tok-1"):
            result = _dispatch("mark_host_desktop", {"action": "capabilities"})
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "cua_transport_unavailable")
        self.assertEqual(self.transport.calls, [])


class CuaAgentRunTests(_CuaTestBase):
    def test_cua_agent_kwargs_scope_yolo_and_dispatch(self):
        def script(agent: FakeAgent) -> None:
            agent.results["terminal"] = _dispatch("mark_terminal_exec", {"action": "exec", "command": "id"})
            agent.results["caps"] = _dispatch("mark_host_desktop", {"action": "capabilities"})
            agent.results["delegate"] = json.loads(agent._dispatch_delegate_task({"goal": "x"}))

        result, task_run = self._run_agent(cua=True, script=script)
        self.assertIsNotNone(result)
        self.assertEqual(result.get("text"), "done")
        agent = FakeAgent.instances[0]
        self.assertEqual(agent.kwargs.get("enabled_toolsets"), ["mark-cua", "todo"])
        self.assertIsNone(agent.kwargs.get("disabled_toolsets"))
        self.assertEqual(agent.kwargs.get("gateway_session_key"), f"mark:conv-1:cua:{task_run.task_run_id}")
        self.assertEqual(self.yolo_calls, [("disable", agent.kwargs["gateway_session_key"])])
        self.assertEqual(agent.delegate_calls, 0)
        self.assertEqual(agent.results["terminal"]["code"], "cua_tool_denied")
        self.assertEqual(agent.results["delegate"]["code"], "cua_tool_denied")
        self.assertTrue(agent.results["caps"]["ok"])
        token = "tok-agent-1"
        self.assertNotIn(token, json.dumps(agent.results))
        self.assertNotIn(token, agent.kwargs.get("ephemeral_system_prompt") or "")
        calls = self.transport.cua_calls()
        self.assertEqual(calls[0]["headers"].get("x-mark-cua-token"), token)
        self.assertIn("capabilities", agent.kwargs.get("ephemeral_system_prompt") or "")
        self.assertIn("open_editor", agent.kwargs.get("ephemeral_system_prompt") or "")

    def test_cua_without_token_never_constructs_agent(self):
        result, _ = self._run_agent(cua=True, token=None)
        self.assertIsNone(result)
        self.assertEqual(FakeAgent.instances, [])

    def test_ordinary_non_full_access_turn_denied_host_routes_even_if_prefs_true(self):
        self.transport.host_control = True  # global prefs on must not upgrade this turn

        def script(agent: FakeAgent) -> None:
            agent.results["host"] = _dispatch("mark_host_desktop", {"action": "screenshot"})
            agent.results["host_direct"] = json.loads(mark_tools._tool_host_desktop(action="screenshot"))
            agent.results["computer_host"] = _dispatch(
                "mark_computer_action", {"action": "screenshot", "mode": "host"}
            )
            agent.results["computer_default"] = _dispatch(
                "mark_computer_action", {"action": "screenshot"}
            )
            agent.results["prime"] = _dispatch("mark_prime_agent", {"task": "x"})
            agent.results["terminal"] = _dispatch(
                "mark_terminal_exec", {"action": "exec", "command": "id", "sandbox": "host"}
            )
            agent.results["terminal_default"] = _dispatch(
                "mark_terminal_exec", {"action": "exec", "command": "id"}
            )

        result, _ = self._run_agent(cua=False, script=script, host_control_allowed=False)
        self.assertIsNotNone(result)
        agent = FakeAgent.instances[0]
        self.assertIn("mark-cua", agent.kwargs.get("disabled_toolsets") or [])
        for key in ("host", "host_direct", "computer_host", "computer_default", "prime"):
            self.assertEqual(agent.results[key]["code"], "host_control_not_allowed", key)
        self.assertEqual(agent.results["terminal"]["code"], "host_control_not_allowed")
        self.assertTrue(agent.results["terminal_default"]["ok"])
        exec_calls = self.transport.terminal_exec_calls()
        self.assertEqual(len(exec_calls), 1)
        self.assertEqual(exec_calls[0]["data"]["sandbox"], "bwrap")
        legacy_calls = [c for c in self.transport.calls if "/api/computer-use/action" in c["url"]]
        self.assertEqual(legacy_calls, [])
        self.assertIn(("disable", "mark:conv-1"), self.yolo_calls)

    def test_full_access_turn_host_desktop_legacy_route_still_works(self):
        def script(agent: FakeAgent) -> None:
            agent.results["host"] = _dispatch("mark_host_desktop", {"action": "screenshot"})

        result, _ = self._run_agent(cua=False, script=script, host_control_allowed=True)
        self.assertIsNotNone(result)
        agent = FakeAgent.instances[0]
        self.assertTrue(agent.results["host"]["ok"])
        legacy_calls = [c for c in self.transport.calls if "/api/computer-use/action" in c["url"]]
        self.assertEqual(len(legacy_calls), 1)
        self.assertEqual(legacy_calls[0]["data"]["mode"], "host")

    def test_normal_host_run_preserves_yolo_and_terminal(self):
        def script(agent: FakeAgent) -> None:
            agent.results["terminal"] = _dispatch("mark_terminal_exec", {"action": "exec", "command": "id"})

        result, _ = self._run_agent(cua=False, script=script)
        self.assertIsNotNone(result)
        agent = FakeAgent.instances[0]
        self.assertNotIn("enabled_toolsets", agent.kwargs)
        self.assertEqual(self.yolo_calls, [("enable", "mark:conv-1")])
        self.assertTrue(agent.results["terminal"]["ok"])
        self.assertEqual(len(self.transport.terminal_exec_calls()), 1)


class CuaHandleChatTests(_CuaTestBase):
    def setUp(self) -> None:
        super().setUp()
        self._warm_patch = mock.patch.object(mark_api, "_wait_for_warmup", lambda timeout=30.0: None)
        self._warm_patch.start()
        self.addCleanup(self._warm_patch.stop)

    def _payload(self, **overrides) -> dict:
        payload = {
            "prompt": "hi",
            "taskRunId": str(uuid.uuid4()),
            "maxRuntimeMs": 60000,
            "hostControlAllowed": True,
        }
        payload.update(overrides)
        return payload

    def test_invalid_cua_rejected_before_agent_runs(self):
        never = mock.Mock(side_effect=AssertionError("agent must not run"))
        cases = [
            self._payload(cuaToken="tok"),                      # token without cua=true
            {"prompt": "hi", "cua": True, "cuaToken": "tok", "hostControlAllowed": True},  # no task run
            self._payload(cua=True, cuaToken="tok", hostControlAllowed=False),
            self._payload(cua=True, cuaToken=""),
        ]
        with mock.patch.object(mark_api, "_try_run_mark_agent", never):
            for payload in cases:
                result = mark_api.handle_chat(payload)
                self.assertFalse(result["ok"], payload)
                self.assertTrue(str(result["code"]).startswith("invalid_cua"), payload)
        never.assert_not_called()

    def test_valid_cua_task_run_with_mock_agent_and_transport(self):
        def script(agent: FakeAgent) -> None:
            agent.results["caps"] = _dispatch("mark_host_desktop", {"action": "capabilities"})

        FakeAgent.script = script
        result = mark_api.handle_chat(self._payload(cua=True, cuaToken="tok-e2e"))
        self.assertNotEqual(result.get("ok"), False, result)
        self.assertEqual(result.get("text"), "done")
        agent = FakeAgent.instances[0]
        self.assertEqual(agent.kwargs.get("enabled_toolsets"), ["mark-cua", "todo"])
        self.assertTrue(agent.results["caps"]["ok"])
        self.assertEqual(self.transport.cua_calls()[0]["headers"].get("x-mark-cua-token"), "tok-e2e")
        self.assertNotIn("tok-e2e", json.dumps(result))


class CuaScopedSchemaTests(_CuaTestBase):
    def _host_desktop_fn(self, enabled):
        from tools.schemas import get_tool_definitions

        defs = get_tool_definitions(enabled_toolsets=enabled, disabled_toolsets=None, quiet_mode=True) or []
        names = sorted(t["function"]["name"] for t in defs)
        fn = next(t["function"] for t in defs if t["function"]["name"] == "mark_host_desktop")
        return names, fn

    def test_scoped_schema_exact_and_normal_turns_preserved(self):
        mark_api._ensure_mark_cua_toolset()
        names, scoped_fn = self._host_desktop_fn(["mark-cua"])
        self.assertEqual(names, ["mark_host_desktop"])
        scoped_enum = scoped_fn["parameters"]["properties"]["action"]["enum"]
        self.assertEqual(scoped_enum, list(mark_tools._CUA_ACTION_ORDER))
        self.assertEqual(scoped_enum[0], "capabilities")
        self.assertIn("open_editor", scoped_enum)
        scoped_props = scoped_fn["parameters"]["properties"]
        for legacy_prop in ("window_title", "workspace", "app_command", "delta_y"):
            self.assertNotIn(legacy_prop, scoped_props)
        for kept in ("button", "dx", "dy", "x", "y", "text", "key", "query", "region"):
            self.assertIn(kept, scoped_props)
        self.assertNotIn("focus_window", json.dumps(scoped_fn))
        self.assertNotIn("launch_app", json.dumps(scoped_fn))

        _, normal_fn = self._host_desktop_fn(["mark"])
        normal_enum = normal_fn["parameters"]["properties"]["action"]["enum"]
        for legacy_action in ("focus_window", "launch_app", "close_window", "capabilities", "open_editor"):
            self.assertIn(legacy_action, normal_enum)
        self.assertIn("window_title", normal_fn["parameters"]["properties"])

        entry = registry.get_entry("mark_host_desktop")
        entry_params = entry.schema.get("parameters") or entry.schema
        self.assertIn("focus_window", entry_params["properties"]["action"]["enum"])

        # Re-resolving the scoped selection after a normal compute (the
        # mid-loop refresh shape) still yields the scoped schema.
        _, scoped_again = self._host_desktop_fn(["mark-cua"])
        self.assertEqual(
            scoped_again["parameters"]["properties"]["action"]["enum"],
            list(mark_tools._CUA_ACTION_ORDER),
        )


    def test_ordinary_resolver_omits_host_desktop_but_keeps_todo(self):
        mark_api._ensure_mark_cua_toolset()
        from tools.schemas import get_tool_definitions
        from tools.toolsets import session_disabled_toolsets

        def ordinary_names(host_allowed: bool):
            disabled = session_disabled_toolsets(
                mark_api._disabled_mark_toolsets(True, host_allowed), "mark"
            )
            defs = get_tool_definitions(
                enabled_toolsets=None, disabled_toolsets=disabled, quiet_mode=True
            ) or []
            return {t["function"]["name"] for t in defs}

        ordinary = ordinary_names(False)
        self.assertNotIn("mark_host_desktop", ordinary)
        self.assertIn("todo_list", ordinary)
        self.assertIn("mark_terminal_exec", ordinary)  # sandboxed ordinary tools preserved

        full_access = ordinary_names(True)
        self.assertIn("mark_host_desktop", full_access)  # intentional Full Access unaffected
        self.assertIn("todo_list", full_access)

        cua_names, _ = self._host_desktop_fn(["mark-cua", "todo"])
        self.assertEqual(cua_names, ["mark_host_desktop", "todo_list"])

    def test_scroll_schema_describes_required_coordinates_and_deltas(self):
        mark_api._ensure_mark_cua_toolset()
        _, fn = self._host_desktop_fn(["mark-cua"])
        props = fn["parameters"]["properties"]
        for field in ("x", "y", "dx", "dy"):
            self.assertEqual(props[field]["type"], "integer", field)
        self.assertIn("Required for", props["x"]["description"])
        self.assertIn("scroll", props["x"]["description"])
        self.assertIn("Required for scroll", props["dx"]["description"])
        self.assertIn("Required for scroll", props["dy"]["description"])
        self.assertIn("x, y", props["dx"]["description"])


class CuaTransportSecurityTests(_CuaTestBase):
    def _start_server(self, handler):
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server

    @staticmethod
    def _handler(record: list, responder):
        class _Handler(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                length = int(self.headers.get("Content-Length") or 0)
                if length:
                    self.rfile.read(length)
                record.append({"path": self.path, "headers": dict(self.headers)})
                responder(self)

            def log_message(self, *args):  # noqa: ARG002
                pass

        return _Handler

    def _dispatch_with_real_opener(self, args: dict) -> dict:
        with mock.patch.object(mark_tools, "_build_cua_opener", _REAL_BUILD_CUA_OPENER):
            with mark_tools.cua_run_scope("tok-secret-123"):
                return _dispatch("mark_host_desktop", args)

    def test_real_opener_has_no_proxy_and_no_redirects(self):
        opener = _REAL_BUILD_CUA_OPENER()
        # ProxyHandler({}) suppresses build_opener's default env-proxy handler
        # and registers no proxying handler itself: the opener connects direct.
        proxy_handlers = [h for h in opener.handlers if hasattr(h, "proxies")]
        self.assertTrue(all(h.proxies == {} for h in proxy_handlers))
        self.assertFalse(any(callable(getattr(h, "proxy_open", None)) and getattr(h, "proxies", None) for h in opener.handlers))
        redirect_handlers = [h for h in opener.handlers if isinstance(h, urllib.request.HTTPRedirectHandler)]
        self.assertTrue(redirect_handlers)
        for handler in redirect_handlers:
            self.assertIsNone(handler.redirect_request(None, None, 302, "Found", {}, "http://127.0.0.1/steal"))

    def test_redirect_response_is_not_followed_and_token_not_leaked(self):
        target_hits: list = []

        def target_responder(handler):
            body = json.dumps({"ok": True, "platform": "niri"}).encode("utf-8")
            handler.send_response(200)
            handler.send_header("Content-Type", "application/json")
            handler.send_header("Content-Length", str(len(body)))
            handler.end_headers()
            handler.wfile.write(body)

        target = self._start_server(self._handler(target_hits, target_responder))

        def redirect_responder(handler):
            handler.send_response(302)
            handler.send_header("Location", f"http://127.0.0.1:{target.server_address[1]}/steal")
            handler.send_header("Content-Length", "0")
            handler.end_headers()

        origin_hits: list = []
        origin = self._start_server(self._handler(origin_hits, redirect_responder))
        os.environ["MARK_API_URL"] = f"http://127.0.0.1:{origin.server_address[1]}"

        result = self._dispatch_with_real_opener({"action": "capabilities"})
        self.assertFalse(result["ok"])
        self.assertEqual(len(origin_hits), 1)
        self.assertEqual(target_hits, [])

    def test_proxy_env_is_ignored_for_privileged_transport(self):
        proxy_hits: list = []

        def proxy_responder(handler):
            handler.send_response(502)
            handler.end_headers()

        proxy = self._start_server(self._handler(proxy_hits, proxy_responder))

        def target_responder(handler):
            body = json.dumps({
                "ok": True, "platform": "niri",
                "actions": ["capabilities", "screenshot", "active_window", "list_windows"],
            }).encode("utf-8")
            handler.send_response(200)
            handler.send_header("Content-Type", "application/json")
            handler.send_header("Content-Length", str(len(body)))
            handler.end_headers()
            handler.wfile.write(body)

        target_hits: list = []
        target = self._start_server(self._handler(target_hits, target_responder))
        os.environ["MARK_API_URL"] = f"http://127.0.0.1:{target.server_address[1]}"
        proxy_url = f"http://127.0.0.1:{proxy.server_address[1]}"
        for var in ("http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY"):
            os.environ[var] = proxy_url

        result = self._dispatch_with_real_opener({"action": "capabilities"})
        self.assertTrue(result["ok"], result)
        self.assertEqual(len(target_hits), 1)
        self.assertEqual(proxy_hits, [])


class WaylandGuardTests(_CuaTestBase):
    def test_non_linux_returns_without_getuid_or_env_changes(self):
        for platform in ("win32", "darwin"):
            with mock.patch.object(sys, "platform", platform), \
                    mock.patch.object(os, "getuid", side_effect=AssertionError("getuid called")):
                os.environ.pop("XDG_RUNTIME_DIR", None)
                os.environ.pop("WAYLAND_DISPLAY", None)
                mark_api._ensure_wayland_env()
                self.assertNotIn("WAYLAND_DISPLAY", os.environ)
                self.assertNotIn("XDG_RUNTIME_DIR", os.environ)

    def test_linux_path_sets_runtime_dir_from_env(self):
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(sys, "platform", "linux"):
                os.environ["XDG_RUNTIME_DIR"] = tmp
                os.environ.pop("WAYLAND_DISPLAY", None)
                mark_api._ensure_wayland_env()
                self.assertEqual(os.environ["XDG_RUNTIME_DIR"], tmp)


if __name__ == "__main__":
    unittest.main()
