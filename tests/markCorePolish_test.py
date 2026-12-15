"""Slice A20 Python-core honesty tests: fake-success fallbacks, error
shapes, path quoting, per-conversation terminal sessions, bounded
subprocess/outputs. Temp dirs + fakes only; no network, no live DB/home.
"""

import io
import json
import os
import sys
import tempfile
import time
import types
import unittest
import urllib.error
from pathlib import Path
from unittest.mock import patch
from urllib.parse import unquote, urlparse

os.environ.setdefault("MARK_HOME", tempfile.mkdtemp(prefix="mark-core-polish-home-"))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

import mark_api  # noqa: E402
from tools import mark_tools  # noqa: E402


def _json(raw):
    return json.loads(raw)


class FakeResp:
    def __init__(self, raw, headers=None):
        self._raw = raw
        self.headers = headers or {}

    def read(self):
        return self._raw

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class FakeOpener:
    def __init__(self, resp=None, exc=None):
        self.resp = resp
        self.exc = exc

    def open(self, req, timeout=None):
        if self.exc is not None:
            raise self.exc
        return self.resp


class NodeRequestHonestyTests(unittest.TestCase):
    def test_http_error_body_cannot_claim_ok_true(self):
        body = json.dumps({"ok": True, "error": "weird"}).encode()
        exc = urllib.error.HTTPError(
            "http://127.0.0.1:3100/api/x", 500, "Server Error",
            {"Content-Length": str(len(body))}, io.BytesIO(body),
        )
        res = mark_tools._node_api_request("GET", "/api/x", opener=FakeOpener(exc=exc))
        self.assertIs(res["ok"], False)
        self.assertEqual(res["httpStatus"], 500)

    def test_http_error_body_without_ok_gets_ok_false(self):
        body = json.dumps({"error": "nope"}).encode()
        exc = urllib.error.HTTPError(
            "http://127.0.0.1:3100/api/x", 400, "Bad Request",
            {"Content-Length": str(len(body))}, io.BytesIO(body),
        )
        res = mark_tools._node_api_request("GET", "/api/x", opener=FakeOpener(exc=exc))
        self.assertIs(res["ok"], False)
        self.assertEqual(res["httpStatus"], 400)
        self.assertEqual(res["error"], "nope")

    def test_declared_oversize_response_refused_before_read(self):
        resp = FakeResp(b"{}", headers={"Content-Length": str(mark_tools.NODE_API_MAX_RESPONSE_CHARS + 1)})
        res = mark_tools._node_api_request("GET", "/api/x", opener=FakeOpener(resp=resp))
        self.assertIs(res["ok"], False)
        self.assertEqual(res["code"], "response_too_large")

    def test_undeclared_oversize_response_refused_after_read(self):
        resp = FakeResp(b"x" * (mark_tools.NODE_API_MAX_RESPONSE_CHARS + 1))
        res = mark_tools._node_api_request("GET", "/api/x", opener=FakeOpener(resp=resp))
        self.assertIs(res["ok"], False)
        self.assertEqual(res["code"], "response_too_large")

    def test_normal_response_passes_through(self):
        resp = FakeResp(json.dumps({"ok": True, "x": 1}).encode())
        res = mark_tools._node_api_request("GET", "/api/x", opener=FakeOpener(resp=resp))
        self.assertEqual(res, {"ok": True, "x": 1})


class FakeSuccessFallbackTests(unittest.TestCase):
    def test_vault_approval_unreachable_is_honest_failure(self):
        with patch.object(mark_tools, "_node_api_post", return_value=None):
            raw = mark_tools._tool_vault_approval("login", "GitHub login", domain="github.com")
        result = _json(raw)
        self.assertIs(result["ok"], False)
        self.assertIn("NOT requested", result["error"])
        self.assertEqual(result["approval"]["status"], "not_requested")
        self.assertNotIn('"pending"', raw)

    def test_vault_approval_remote_success_passes_through(self):
        remote = {"ok": True, "approval": {"id": "a1", "status": "pending"}}
        with patch.object(mark_tools, "_node_api_post", return_value=remote):
            result = _json(mark_tools._tool_vault_approval("login", "GitHub login"))
        self.assertEqual(result, remote)

    def test_create_page_unreachable_is_not_created(self):
        with patch.object(mark_tools, "_node_api_post", return_value=None):
            result = _json(mark_tools._tool_create_page("My Page"))
        self.assertIs(result["ok"], False)
        self.assertIn("NOT created", result["error"])
        self.assertNotIn("projectId", result)

    def test_create_page_node_rejection_is_not_success(self):
        remote = {"ok": False, "httpStatus": 400, "error": "title required"}
        with patch.object(mark_tools, "_node_api_post", return_value=remote):
            result = _json(mark_tools._tool_create_page("My Page"))
        self.assertIs(result["ok"], False)
        self.assertEqual(result["error"], "title required")
        self.assertNotIn("projectId", result)

    def test_create_page_without_project_id_is_not_success(self):
        with patch.object(mark_tools, "_node_api_post", return_value={"ok": True, "project": {"name": "x"}}):
            result = _json(mark_tools._tool_create_page("My Page"))
        self.assertIs(result["ok"], False)

    def test_create_page_confirmed_project_passes(self):
        with patch.object(mark_tools, "_node_api_post", return_value={"project": {"id": "p9"}}):
            result = _json(mark_tools._tool_create_page("My Page"))
        self.assertTrue(result["ok"])
        self.assertEqual(result["projectId"], "p9")
        self.assertEqual(result["url"], "/site/p9")

    def _fake_handoff(self, **kw):
        fake = types.ModuleType("handoff_engine")
        for name, fn in kw.items():
            setattr(fake, name, fn)
        return fake

    def test_specialty_save_reports_failed_sync(self):
        fake = self._fake_handoff(save_specialty=lambda **kw: {"id": "s1", "name": "X"})
        with patch.dict(sys.modules, {"handoff_engine": fake}):
            with patch.object(mark_tools, "_node_api_post", return_value=None):
                result = _json(mark_tools._tool_specialty(action="save", name="X"))
            self.assertTrue(result["ok"])
            self.assertIs(result["synced"], False)
            self.assertIn("NOT synced", result["syncError"])
            with patch.object(mark_tools, "_node_api_post", return_value={"ok": False, "httpStatus": 400, "error": "bad spec"}):
                result = _json(mark_tools._tool_specialty(action="save", name="X"))
            self.assertIs(result["synced"], False)
            self.assertEqual(result["syncError"], "bad spec")
            with patch.object(mark_tools, "_node_api_post", return_value={"ok": True}):
                result = _json(mark_tools._tool_specialty(action="save", name="X"))
            self.assertIs(result["synced"], True)
            self.assertNotIn("syncError", result)

    def test_handoff_execute_unreachable_never_looks_executed(self):
        plan = {"batchId": "b1", "actions": [], "requiresApproval": False}
        fake = self._fake_handoff(plan_action_batch=lambda *a, **kw: dict(plan))
        with patch.dict(sys.modules, {"handoff_engine": fake}):
            with patch.object(mark_tools, "_node_api_post", return_value=None):
                result = _json(mark_tools._tool_handoff_batch(actions=[{"type": "extract"}], goal="g", execute=True))
            self.assertIs(result["ok"], False)
            self.assertIs(result["executed"], False)
            self.assertIn("NOT executed", result["error"])
            planned = _json(mark_tools._tool_handoff_batch(actions=[], goal="g", execute=False))
            self.assertIsNot(planned.get("ok"), False)
            self.assertEqual(planned["batchId"], "b1")

    def test_browser_status_reflects_subcalls(self):
        def run(zen, br):
            responses = {"/api/zen-bridge/status": zen, "/api/browser/status": br}
            with patch.object(mark_tools, "_node_api_request", side_effect=lambda m, p, **kw: responses[p]):
                return _json(mark_tools._tool_browser_control(action="status"))

        self.assertIs(run({"ok": False, "error": "down"}, {"ok": False, "error": "down"})["ok"], False)
        self.assertIs(run({"ok": True}, {"ok": False, "error": "down"})["ok"], False)
        both = run({"ok": True, "v": 1}, {"ok": True, "v": 2})
        self.assertIs(both["ok"], True)
        self.assertEqual(both["browser"], {"ok": True, "v": 2})


class PathQuotingTests(unittest.TestCase):
    def test_read_session_path_segments_cannot_escape(self):
        captured = {}

        def fake(method, path, payload=None, timeout=15.0):
            captured["path"] = path
            return {"ok": True}

        with patch.object(mark_tools, "_node_api_request", side_effect=fake):
            mark_tools._tool_read_session("../../memory")
        path = urlparse(captured["path"]).path
        self.assertIn("%2F", captured["path"])
        self.assertEqual(path.count("/"), 4)

    def test_terminal_session_id_cannot_escape_route(self):
        captured = {}

        def fake(method, path, payload=None, timeout=15.0):
            captured["path"] = path
            return {"ok": True}

        with patch.object(mark_tools, "_is_host_control_allowed", return_value=False), patch.object(mark_tools, "_node_api_request", side_effect=fake):
            mark_tools._tool_terminal_exec(action="exec", command="pwd", session_id="../evil")
        path = urlparse(captured["path"]).path
        self.assertIn("%2F", captured["path"])
        self.assertEqual(path.count("/"), 5)


class TerminalSessionScopeTests(unittest.TestCase):
    def _exec_path(self, **kw):
        captured = {}

        def fake(method, path, payload=None, timeout=15.0):
            captured["path"] = path
            return {"ok": True}

        with patch.object(mark_tools, "_is_host_control_allowed", return_value=False), patch.object(mark_tools, "_node_api_request", side_effect=fake):
            mark_tools._tool_terminal_exec(action="exec", command="pwd", **kw)
        return captured["path"]

    def test_outside_turn_keeps_legacy_shared_default(self):
        self.assertEqual(self._exec_path(), "/api/terminal/sessions/mark-main/exec")

    def test_turn_scopes_default_session_to_conversation(self):
        with mark_tools.mark_turn_scope(host_control_allowed=False, session_id="conv-AAA"):
            path_a = self._exec_path()
        with mark_tools.mark_turn_scope(host_control_allowed=False, session_id="conv-BBB"):
            path_b = self._exec_path()
        self.assertEqual(path_a, "/api/terminal/sessions/mark-main-conv-AAA/exec")
        self.assertEqual(path_b, "/api/terminal/sessions/mark-main-conv-BBB/exec")
        self.assertNotEqual(path_a, path_b)

    def test_traversal_conversation_id_is_sanitized_into_one_segment(self):
        with mark_tools.mark_turn_scope(host_control_allowed=False, session_id="../../etc/passwd"):
            path = self._exec_path()
        segment = path.split("/")[4]
        self.assertEqual(unquote(segment), "mark-main-etc-passwd")
        self.assertNotIn("..", unquote(segment))


class BoundedLimitTests(unittest.TestCase):
    def test_search_memory_limit_clamped_and_junk_safe(self):
        captured = {}

        def fake(method, path, **kw):
            captured["path"] = path
            return {"ok": True}

        with patch.object(mark_tools, "_node_api_request", side_effect=fake):
            mark_tools._tool_search_memory("tea", limit=99999)
            self.assertIn("limit=50", captured["path"])
            mark_tools._tool_search_memory("tea", limit="junk")
            self.assertIn("limit=8", captured["path"])

    def test_recall_limit_clamped_and_junk_safe(self):
        captured = {}

        def fake(method, path, payload=None, **kw):
            captured["payload"] = payload
            return {"ok": True}

        with patch.object(mark_tools, "_node_api_request", side_effect=fake):
            mark_tools._tool_recall_session("q", limit=9999)
            self.assertEqual(captured["payload"]["limit"], 20)
            mark_tools._tool_recall_session("q", limit="junk")
            self.assertEqual(captured["payload"]["limit"], 3)


class BoundedSubprocessTests(unittest.TestCase):
    def test_success(self):
        code, out, err, failure = mark_api._run_bounded_subprocess(
            [sys.executable, "-c", "print('hi')"], timeout_seconds=10, max_output_bytes=1000
        )
        self.assertIsNone(failure)
        self.assertEqual(code, 0)
        self.assertEqual(out.strip(), "hi")

    def test_output_flood_is_capped_and_kills_run(self):
        started = time.monotonic()
        code, out, err, failure = mark_api._run_bounded_subprocess(
            [sys.executable, "-c", "import sys; sys.stdout.write('x' * 2000000); sys.stdout.flush()"],
            timeout_seconds=20, max_output_bytes=100000,
        )
        self.assertLess(time.monotonic() - started, 15)
        self.assertEqual(failure, "output_limit")
        self.assertIsNone(code)
        self.assertLessEqual(len(out.encode()), 100000)

    def test_timeout_kills_process_group_including_grandchild(self):
        with tempfile.TemporaryDirectory() as td:
            pidfile = str(Path(td) / "grandchild.pid")
            script = (
                "import subprocess,sys,time;"
                "p=subprocess.Popen([sys.executable,'-c','import time;time.sleep(30)']);"
                "open(sys.argv[1],'w').write(str(p.pid));"
                "time.sleep(30)"
            )
            started = time.monotonic()
            code, out, err, failure = mark_api._run_bounded_subprocess(
                [sys.executable, "-c", script, pidfile],
                timeout_seconds=0.5, max_output_bytes=100000,
            )
            self.assertLess(time.monotonic() - started, 10)
            self.assertEqual(failure, "timeout")
            self.assertIsNone(code)
            grandchild_pid = int(Path(pidfile).read_text())
            deadline = time.monotonic() + 5
            alive = True
            while time.monotonic() < deadline:
                try:
                    os.kill(grandchild_pid, 0)
                except ProcessLookupError:
                    alive = False
                    break
                time.sleep(0.05)
            self.assertFalse(alive, "grandchild survived the group kill")


class SpecialtyIdSanitizeTests(unittest.TestCase):
    def _run(self, payload):
        captured = {}
        fake = types.ModuleType("handoff_engine")

        def save_specialty(**kw):
            captured.update(kw)
            return {"id": kw.get("specialty_id") or "slug-from-name"}

        fake.save_specialty = save_specialty
        fake.list_specialties = lambda: []
        with patch.dict(sys.modules, {"handoff_engine": fake}):
            result = mark_api.handle_specialties("POST", payload)
        return result, captured

    def test_traversal_id_dropped_before_downstream(self):
        result, captured = self._run({"name": "My Spec", "id": "../../evil", "steps": []})
        self.assertTrue(result["ok"])
        self.assertIsNone(captured["specialty_id"])

    def test_safe_slug_id_passes_through(self):
        result, captured = self._run({"name": "My Spec", "id": "good-spec_1", "steps": []})
        self.assertTrue(result["ok"])
        self.assertEqual(captured["specialty_id"], "good-spec_1")


class FastStreamCapTests(unittest.TestCase):
    def _run_stream(self, events):
        with patch.object(mark_api, "_detect_provider_credentials", return_value={"antigravityOAuthConnected": True}), patch.object(mark_api, "_resolve_fast_model", return_value="m"), patch.object(mark_api.antigravity_harness, "iter_agy_completion", return_value=iter(events)):
            return mark_api._try_run_fast_direct_stream(
                prompt="hi", history=[], system_prompt=None, model=None,
                on_delta=lambda d: None,
            )

    def test_under_cap_returns_text(self):
        res = self._run_stream([
            {"type": "delta", "text": "hello "},
            {"type": "delta", "text": "world"},
            {"type": "done", "completion": {"model": "m"}},
        ])
        self.assertIsNotNone(res)
        self.assertEqual(res["text"], "hello world")

    def test_over_cap_fails_over_instead_of_returning_bloat(self):
        chunk = "x" * 600000
        res = self._run_stream([
            {"type": "delta", "text": chunk},
            {"type": "delta", "text": chunk},
            {"type": "done", "completion": {"model": "m"}},
        ])
        self.assertIsNone(res)


if __name__ == "__main__":
    unittest.main()