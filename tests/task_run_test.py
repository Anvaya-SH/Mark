"""Synthetic task-mode tests for backend/mark_api.py.

Isolated: temp MARK_HOME, fake ``run_agent.AIAgent`` injected in sys.modules,
no provider/network calls, no live DB/home touched. The fake agents exercise
the genuine mark_api task contract (iteration cap, structured failures,
cooperative cancel/deadline, heartbeat) with safe in-memory "tools" only.
"""

import json
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import uuid
from http.server import ThreadingHTTPServer
from pathlib import Path
from types import ModuleType
from unittest.mock import patch

os.environ["MARK_HOME"] = tempfile.mkdtemp(prefix="mark-task-test-home-")
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

import mark_api  # noqa: E402


class FakeAgent:
    instances: list["FakeAgent"] = []
    started = threading.Event()
    script = staticmethod(lambda agent: {"final_response": "ok"})

    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.model = kwargs.get("model")
        self.tool_start = kwargs["tool_start_callback"]
        self.tool_complete = kwargs["tool_complete_callback"]
        self.interrupted = False
        self.interrupt_reasons: list = []
        self.stream_callback = None
        FakeAgent.instances.append(self)
        FakeAgent.started.set()

    def interrupt(self, message=None, **kwargs):
        self.interrupted = True
        self.interrupt_reasons.append(kwargs.get("tool_reason") or message)
        return True

    def run_conversation(self, user_message, **kwargs):
        self.stream_callback = kwargs.get("stream_callback")
        return FakeAgent.script(self)


def script_many_iterations(agent: FakeAgent):
    for i in range(12):
        agent.tool_start(f"call-{i}", "mark_search_memory", {})
        agent.tool_complete(f"call-{i}", "mark_search_memory", {}, "{}")
    if agent.stream_callback:
        agent.stream_callback("done after many steps")
    return {
        "final_response": "done after many steps",
        "completed": True,
        "failed": False,
        "interrupted": False,
        "turn_exit_reason": "text_response(finish_reason=stop)",
        "api_calls": 12,
    }


def script_loop_until_interrupt(agent: FakeAgent):
    agent.tool_start("call-open", "mark_search_memory", {})
    if agent.stream_callback:
        agent.stream_callback("partial ")
    deadline = time.monotonic() + 10
    while not agent.interrupted and time.monotonic() < deadline:
        time.sleep(0.005)
    # Provider-shaped output landing right after the stop: task mode must
    # still classify this as cancelled, never completed.
    return {
        "final_response": "late provider output",
        "completed": True,
        "failed": False,
        "interrupted": False,
        "turn_exit_reason": "text_response(finish_reason=stop)",
        "api_calls": 3,
    }


def script_quiet(agent: FakeAgent):
    time.sleep(0.45)
    if agent.stream_callback:
        agent.stream_callback("quiet done")
    return {
        "final_response": "quiet done",
        "completed": True,
        "failed": False,
        "interrupted": False,
        "turn_exit_reason": "text_response(finish_reason=stop)",
        "api_calls": 1,
    }


class TaskModeCase(unittest.TestCase):
    def setUp(self):
        FakeAgent.instances = []
        FakeAgent.started = threading.Event()
        FakeAgent.script = staticmethod(lambda agent: {"final_response": "ok"})
        self._old_run_agent = sys.modules.get("run_agent")
        fake_module = ModuleType("run_agent")
        fake_module.AIAgent = FakeAgent
        sys.modules["run_agent"] = fake_module
        self._patches = [
            patch.object(
                mark_api, "_detect_provider_credentials",
                return_value={"hasLlmKey": True, "antigravityOAuthConnected": False, "agyBin": None},
            ),
            patch.object(mark_api, "_ensure_wayland_env"),
            patch.object(mark_api, "_ensure_mark_core_toolset"),
            patch.object(mark_api, "_wait_for_warmup"),
        ]
        for p in self._patches:
            p.start()

    def tearDown(self):
        for p in self._patches:
            p.stop()
        if self._old_run_agent is None:
            sys.modules.pop("run_agent", None)
        else:
            sys.modules["run_agent"] = self._old_run_agent

    def task_payload(self, **overrides):
        payload = {
            "prompt": "use tools to research memory step by step",
            "history": [],
            "allowTools": True,
            "taskRunId": str(uuid.uuid4()),
            "maxRuntimeMs": 60000,
        }
        payload.update(overrides)
        return payload


class TaskAgentTests(TaskModeCase):
    def test_past_eight_iterations_in_task_mode(self):
        FakeAgent.script = staticmethod(script_many_iterations)
        res = mark_api.handle_chat(self.task_payload())
        agent = FakeAgent.instances[-1]
        self.assertEqual(agent.kwargs["max_iterations"], 128)
        self.assertTrue(res["ok"])
        self.assertTrue(res["completed"])
        self.assertEqual(res["text"], "done after many steps")
        running = [e for e in res["toolEvents"] if e["status"] == "running"]
        done = [e for e in res["toolEvents"] if e["status"] == "done"]
        self.assertEqual((len(running), len(done)), (12, 12))

    def test_plain_turn_unchanged(self):
        FakeAgent.script = staticmethod(lambda agent: {"final_response": "plain ok"})
        res = mark_api.handle_chat({"prompt": "hello there friend", "history": [], "allowTools": True})
        agent = FakeAgent.instances[-1]
        self.assertEqual(agent.kwargs["max_iterations"], 8)
        self.assertEqual(res["text"], "plain ok")
        self.assertNotIn("taskRunId", res)
        self.assertIsNot(res.get("ok"), False)

    def test_task_max_iterations_failure_is_structured_error(self):
        def script(agent):
            agent.tool_start("c1", "mark_search_memory", {})
            agent.tool_complete("c1", "mark_search_memory", {}, "{}")
            return {
                "final_response": "partial checkpoint",
                "completed": False, "failed": True, "interrupted": False,
                "turn_exit_reason": "max_iterations_reached(128/128)", "api_calls": 128,
            }
        FakeAgent.script = staticmethod(script)
        res = mark_api.handle_chat(self.task_payload())
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], "max_iterations_exceeded")
        self.assertEqual(res["status"], "max_iterations_exceeded")
        self.assertFalse(res["completed"])
        self.assertEqual(res["text"], "partial checkpoint")
        self.assertEqual(res["partialText"], "partial checkpoint")

    def test_verification_requires_explicit_resume_despite_late_completion(self):
        def script(agent):
            agent.tool_start("b1", "mark_browser_control", {})
            agent.tool_complete("b1", "mark_browser_control", {}, json.dumps({
                "ok": False, "verificationRequired": True,
            }))
            return {"completed": True, "final_response": "Partial work"}

        FakeAgent.script = staticmethod(script)
        res = mark_api.handle_chat(self.task_payload())
        self.assertEqual(res["code"], "task_interrupted")
        self.assertEqual(res["partialText"], "Partial work")
        self.assertIn("verification", res["toolEvents"][-1]["label"])

    def test_task_provider_failure_is_structured_error(self):
        FakeAgent.script = staticmethod(lambda agent: {
            "final_response": "", "completed": False, "failed": True,
            "error": "provider temporarily unavailable", "turn_exit_reason": "provider_error",
        })
        res = mark_api.handle_chat(self.task_payload())
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], "provider_error")

    def test_task_receipt_keeps_unknown_tool_outcome_without_copying_payload(self):
        def script(agent):
            agent.tool_start("mcp-1", "mark_mcp", {})
            agent.tool_complete("mcp-1", "mark_mcp", {}, {
                "ok": False, "outcomeUnknown": True, "raw": "not for the receipt",
            })
            return {
                "completed": False, "failed": True, "error": "provider unavailable",
                "turn_exit_reason": "provider_error",
            }
        FakeAgent.script = staticmethod(script)
        res = mark_api.handle_chat(self.task_payload())
        self.assertTrue(res["executedToolOutcomeUnknown"])
        self.assertEqual(res["toolEvents"][-1]["status"], "error")
        self.assertIn("outcome unknown", res["toolEvents"][-1]["label"])
        self.assertNotIn("raw", res["toolEvents"][-1])

    def test_task_unknown_result_never_done(self):
        FakeAgent.script = staticmethod(lambda agent: {"final_response": "hi"})
        res = mark_api.handle_chat(self.task_payload())
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], "unknown_result")

    def test_task_cancel_wins_over_late_completion(self):
        FakeAgent.script = staticmethod(script_loop_until_interrupt)
        payload = self.task_payload()
        outcome = {}

        def run():
            outcome["res"] = mark_api.handle_chat(payload)

        thread = threading.Thread(target=run)
        thread.start()
        self.assertTrue(FakeAgent.started.wait(timeout=5))
        status, body = mark_api._handle_task_cancel(payload["taskRunId"])
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        thread.join(timeout=5)
        self.assertFalse(thread.is_alive())
        res = outcome["res"]
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], "task_cancelled")
        self.assertFalse(res["completed"])
        self.assertTrue(res["executedToolOutcomeUnknown"])

    def test_task_deadline_interrupts(self):
        FakeAgent.script = staticmethod(script_loop_until_interrupt)
        started_at = time.monotonic()
        res = mark_api.handle_chat(self.task_payload(maxRuntimeMs=250))
        elapsed = time.monotonic() - started_at
        self.assertLess(elapsed, 3.0)
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], "task_deadline_exceeded")


class TaskValidationTests(TaskModeCase):
    def test_parse_bounds(self):
        info, err, _ = mark_api._parse_task_payload({})
        self.assertIsNone(info)
        self.assertIsNone(err)

        for bad_id in (None, "", "not-a-uuid", str(uuid.UUID(int=0)), 123):
            info, err, status = mark_api._parse_task_payload({"taskRunId": bad_id})
            self.assertIsNone(info, bad_id)
            self.assertEqual(err["code"], "invalid_task_run_id")
            self.assertEqual(status, 400)

        for bad_ms in (0, -1, 14_400_001, True, 1.5, "60000", None):
            info, err, status = mark_api._parse_task_payload(
                {"taskRunId": str(uuid.uuid4()), "maxRuntimeMs": bad_ms}
            )
            self.assertIsNone(info, bad_ms)
            self.assertEqual(err["code"], "invalid_max_runtime_ms")
            self.assertEqual(status, 400)

        info, err, _ = mark_api._parse_task_payload({"maxRuntimeMs": 60000})
        self.assertEqual(err["code"], "invalid_task_run_id")

        upper = str(uuid.uuid4()).upper()
        info, err, _ = mark_api._parse_task_payload({"taskRunId": upper})
        self.assertIsNone(err)
        self.assertEqual(info["task_run_id"], upper.lower())
        self.assertEqual(info["max_runtime_ms"], 7_200_000)

    def test_duplicate_and_cancel_registry(self):
        task_id = str(uuid.uuid4())
        status, body = mark_api._handle_task_cancel(task_id)
        self.assertEqual(status, 404)
        self.assertEqual(body["code"], "task_not_found")

        status, _ = mark_api._handle_task_cancel("bogus")
        self.assertEqual(status, 400)

        run, err, _ = mark_api._register_task_run({"task_run_id": task_id, "max_runtime_ms": 60000})
        try:
            self.assertIsNone(err)
            dup, err, status = mark_api._register_task_run({"task_run_id": task_id, "max_runtime_ms": 60000})
            self.assertIsNone(dup)
            self.assertEqual(err["code"], "duplicate_task_run_id")
            self.assertEqual(status, 409)
            status, body = mark_api._handle_task_cancel(task_id)
            self.assertEqual(status, 200)
            self.assertTrue(body["ok"])
            self.assertEqual(run.terminal_reason, "cancel_requested")
        finally:
            mark_api._finish_task_run(run)
        # Seen IDs stay burned for the process lifetime: a fresh attempt
        # must mint a fresh UUID.
        dup, err, _ = mark_api._register_task_run({"task_run_id": task_id, "max_runtime_ms": 60000})
        self.assertIsNone(dup)
        self.assertEqual(err["code"], "duplicate_task_run_id")


class TaskHttpTests(TaskModeCase):
    def setUp(self):
        super().setUp()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), mark_api.MarkCoreHandler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)
        super().tearDown()

    def post_stream(self, payload, frames):
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/v1/chat/stream",
            data=json.dumps(payload).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            for line in resp:
                if line.strip():
                    frames.append(json.loads(line.decode()))

    def test_heartbeat_then_done(self):
        FakeAgent.script = staticmethod(script_quiet)
        frames: list = []
        with patch.object(mark_api, "TASK_HEARTBEAT_INTERVAL_S", 0.12):
            self.post_stream(self.task_payload(), frames)
        types = [f["type"] for f in frames]
        self.assertIn("heartbeat", types)
        self.assertEqual(types[-1], "done")
        self.assertNotIn("error", types)

    def test_http_cancel_cooperative(self):
        FakeAgent.script = staticmethod(script_loop_until_interrupt)
        payload = self.task_payload()
        frames: list = []
        errors: list = []

        def consume():
            try:
                self.post_stream(payload, frames)
            except Exception as exc:  # pragma: no cover - failure path
                errors.append(exc)

        thread = threading.Thread(target=consume)
        thread.start()
        self.assertTrue(FakeAgent.started.wait(timeout=5))
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/v1/chat/tasks/{payload['taskRunId']}/cancel",
            data=b"{}",
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            body = json.loads(resp.read().decode())
        self.assertTrue(body["ok"])
        thread.join(timeout=5)
        self.assertFalse(thread.is_alive())
        self.assertEqual(errors, [])
        types = [f["type"] for f in frames]
        self.assertNotIn("done", types)
        self.assertEqual(types[-1], "error")
        self.assertEqual(frames[-1]["code"], "task_cancelled")
        self.assertFalse(frames[-1]["completed"])

    def test_http_stream_validation_error(self):
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/v1/chat/stream",
            data=json.dumps({"prompt": "hi", "taskRunId": "nope"}).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req, timeout=5)
        self.assertEqual(ctx.exception.code, 400)
        body = json.loads(ctx.exception.read().decode())
        self.assertEqual(body["code"], "invalid_task_run_id")


if __name__ == "__main__":
    unittest.main()
