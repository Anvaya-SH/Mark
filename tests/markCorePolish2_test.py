"""Slice B27 Python-core honesty round 2 tests: unconfirmed-success
siblings, chunked response cap, limit-clamp tables, traversal quoting,
bounded subprocess timeout honesty. Fakes/stubs only; no network, no
model calls, no live DB/home, never the live :3101 peer.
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
from urllib.parse import urlparse

os.environ.setdefault("MARK_HOME", tempfile.mkdtemp(prefix="mark-core-polish2-home-"))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

import mark_api  # noqa: E402
from tools import mark_tools  # noqa: E402
from tools.registry import registry  # noqa: E402


def _json(raw):
    return json.loads(raw)


class FakeResp:
    def __init__(self, raw, headers=None):
        self._raw = raw
        self.headers = headers or {}
        self._pos = 0

    def read(self, n=-1):
        if self._pos >= len(self._raw):
            return self._raw[:0]
        if n is None or n < 0:
            n = len(self._raw) - self._pos
        chunk = self._raw[self._pos:self._pos + n]
        self._pos += len(chunk)
        return chunk

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class ChunkedResp:
    """Serves a large body only via bounded read(n) calls, tracking how
    many bytes were actually pulled."""

    def __init__(self, total):
        self._content = b"x" * total
        self._pos = 0
        self.headers = {}
        self.served = 0

    def read(self, n=-1):
        if self._pos >= len(self._content):
            return b""
        if n is None or n < 0:
            n = len(self._content) - self._pos
        chunk = self._content[self._pos:self._pos + n]
        self._pos += len(chunk)
        self.served += len(chunk)
        return chunk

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


def _fake_engine(**kw):
    fake = types.ModuleType("handoff_engine")
    for name, fn in kw.items():
        setattr(fake, name, fn)
    return fake


class NodeTransportHonestyTests(unittest.TestCase):
    def test_upstream_http_error_body_cannot_claim_ok_true(self):
        body = json.dumps({"ok": True, "error": "upstream exploded"}).encode()
        exc = urllib.error.HTTPError(
            "http://127.0.0.1:3100/api/x", 502, "Bad Gateway",
            {"Content-Length": str(len(body))}, io.BytesIO(body),
        )
        res = mark_tools._node_api_request("GET", "/api/x", opener=FakeOpener(exc=exc))
        self.assertIs(res["ok"], False)
        self.assertEqual(res["httpStatus"], 502)

    def test_unreachable_transport_is_honest_non_ok(self):
        exc = urllib.error.URLError("connection refused")
        res = mark_tools._node_api_request("GET", "/api/x", opener=FakeOpener(exc=exc))
        self.assertIs(res["ok"], False)
        self.assertIn("refused", res["error"])

    def test_non_object_200_body_is_not_success(self):
        resp = FakeResp(json.dumps([1, 2, 3]).encode())
        res = mark_tools._node_api_request("GET", "/api/x", opener=FakeOpener(resp=resp))
        self.assertIs(res["ok"], False)
        self.assertEqual(res["code"], "non_object_response")
        self.assertEqual(res["data"], [1, 2, 3])

    def test_undeclared_oversize_body_abandoned_early(self):
        cap = mark_tools.NODE_API_MAX_RESPONSE_CHARS
        resp = ChunkedResp(cap + 500_000)
        res = mark_tools._node_api_request("GET", "/api/x", opener=FakeOpener(resp=resp))
        self.assertIs(res["ok"], False)
        self.assertEqual(res["code"], "response_too_large")
        # Chunked abandonment: at most one extra 64KiB chunk past the cap,
        # and far less than the full offered body.
        self.assertLessEqual(resp.served, cap + 65536)
        self.assertLess(resp.served, cap + 400_000)

    def test_small_object_response_passes_through(self):
        resp = FakeResp(json.dumps({"ok": True, "x": 1}).encode())
        res = mark_tools._node_api_request("GET", "/api/x", opener=FakeOpener(resp=resp))
        self.assertEqual(res, {"ok": True, "x": 1})


class UnconfirmedSuccessToolTests(unittest.TestCase):
    def test_vault_approval_unconfirmed_success_is_not_requested(self):
        with patch.object(mark_tools, "_node_api_post", return_value={"ok": True}):
            result = _json(mark_tools._tool_vault_approval("login", "GitHub login"))
        self.assertIs(result["ok"], False)
        self.assertEqual(result["delivery"], "not_requested")
        self.assertEqual(result["reason"], "unconfirmed_approval")
        self.assertEqual(result["approval"]["status"], "not_requested")

    def test_vault_approval_confirmed_record_passes(self):
        remote = {"approval": {"id": "a9", "status": "pending", "kind": "login"}}
        with patch.object(mark_tools, "_node_api_post", return_value=dict(remote)):
            result = _json(mark_tools._tool_vault_approval("login", "GitHub login"))
        self.assertIs(result["ok"], True)
        self.assertEqual(result["approval"]["id"], "a9")

    def test_vault_approval_explicit_failure_is_not_requested(self):
        remote = {"ok": False, "httpStatus": 400, "error": "kind/title required"}
        with patch.object(mark_tools, "_node_api_post", return_value=dict(remote)):
            result = _json(mark_tools._tool_vault_approval("login", "GitHub login"))
        self.assertIs(result["ok"], False)
        self.assertEqual(result["delivery"], "not_requested")
        self.assertEqual(result["approval"]["status"], "not_requested")

    def test_phone_unconfirmed_success_is_queued_not_placed(self):
        with patch.object(mark_tools, "_node_api_post", return_value={"ok": True}):
            raw = mark_tools._tool_phone_call("Ada", "Confirm", phone_number="+15551234567")
        result = _json(raw)
        self.assertIs(result["ok"], False)
        self.assertEqual(result["delivery"], "queued")
        self.assertEqual(result["reason"], "unconfirmed_call")
        self.assertEqual(result["call"]["status"], "queued")
        self.assertNotIn("ringing", raw)

    def test_phone_confirmed_call_passes_through(self):
        remote = {"ok": True, "call": {"id": "c1", "status": "ringing"}}
        with patch.object(mark_tools, "_node_api_post", return_value=dict(remote)):
            result = _json(mark_tools._tool_phone_call("Ada", "Confirm"))
        self.assertEqual(result, remote)

    def test_phone_explicit_failure_adds_queued_delivery(self):
        remote = {"ok": False, "httpStatus": 400, "error": "purpose required"}
        with patch.object(mark_tools, "_node_api_post", return_value=dict(remote)):
            result = _json(mark_tools._tool_phone_call("Ada", "Confirm"))
        self.assertIs(result["ok"], False)
        self.assertEqual(result["delivery"], "queued")
        self.assertEqual(result["call"]["status"], "queued")

    def test_create_page_failure_body_with_project_is_not_success(self):
        remote = {"ok": False, "httpStatus": 400, "error": "rejected", "project": {"id": "p1"}}
        with patch.object(mark_tools, "_node_api_post", return_value=dict(remote)):
            result = _json(mark_tools._tool_create_page("My Page"))
        self.assertIs(result["ok"], False)
        self.assertNotIn("projectId", result)

    def _handoff(self, remote, requires_approval=False):
        plan = {"batchId": "b1", "actions": [], "requiresApproval": requires_approval}
        fake = _fake_engine(plan_action_batch=lambda *a, **kw: dict(plan))
        with patch.dict(sys.modules, {"handoff_engine": fake}):
            with patch.object(mark_tools, "_node_api_post", return_value=remote) as post:
                result = _json(mark_tools._tool_handoff_batch(actions=[{"type": "extract"}], goal="g", execute=True))
        return result, post

    def test_handoff_execute_unconfirmed_success_is_not_executed(self):
        result, _post = self._handoff({"ok": True})
        self.assertIs(result["ok"], False)
        self.assertIs(result["executed"], False)
        self.assertEqual(result["reason"], "unconfirmed_execution")

    def test_handoff_execute_confirmed_receipt_passes(self):
        result, _post = self._handoff({"ok": True, "id": "hr-1", "steps": []})
        self.assertIs(result["ok"], True)
        self.assertEqual(result["id"], "hr-1")

    def test_handoff_execute_failure_is_not_executed(self):
        result, _post = self._handoff({"ok": False, "error": "blocked"})
        self.assertIs(result["ok"], False)
        self.assertIs(result["executed"], False)

    def test_handoff_execute_requiring_approval_never_posts(self):
        result, post = self._handoff({"ok": True, "id": "hr-1"}, requires_approval=True)
        post.assert_not_called()
        self.assertIs(result["executed"], False)
        self.assertEqual(result["reason"], "approval_required")

    def test_home_panel_create_unconfirmed_then_confirmed(self):
        with patch.object(mark_tools, "_node_api_post", return_value={"ok": True}):
            result = _json(mark_tools._tool_create_home_panel(prompt="Water"))
        self.assertIs(result["ok"], False)
        self.assertEqual(result["reason"], "unconfirmed_panel_create")
        remote = {"ok": True, "panel": {"id": "panel-1", "title": "Water"}, "cards": [{"big": 1}]}
        with patch.object(mark_tools, "_node_api_post", return_value=dict(remote)):
            result = _json(mark_tools._tool_create_home_panel(prompt="Water"))
        self.assertIs(result["ok"], True)
        self.assertEqual(result["panel"]["id"], "panel-1")
        self.assertNotIn("cards", result)

    def test_home_panel_update_unconfirmed_then_confirmed(self):
        with patch.object(mark_tools, "_node_api_post", return_value={"ok": True}):
            result = _json(mark_tools._tool_update_home_panel(panel_id="p1", new_title="New"))
        self.assertIs(result["ok"], False)
        self.assertEqual(result["reason"], "unconfirmed_panel_update")
        remote = {"ok": True, "card": {"id": "p1"}, "changes": ["title"], "panels": []}
        with patch.object(mark_tools, "_node_api_post", return_value=dict(remote)):
            result = _json(mark_tools._tool_update_home_panel(panel_id="p1", new_title="New"))
        self.assertIs(result["ok"], True)

    def test_home_panel_remove_unconfirmed_then_confirmed(self):
        with patch.object(mark_tools, "_node_api_post", return_value={"ok": True}):
            result = _json(mark_tools._tool_remove_home_panel(panel_id="p1"))
        self.assertIs(result["ok"], False)
        self.assertEqual(result["reason"], "unconfirmed_panel_remove")
        remote = {"ok": True, "removedId": "p1", "removedTitle": "Water", "remainingTitles": []}
        with patch.object(mark_tools, "_node_api_post", return_value=dict(remote)):
            result = _json(mark_tools._tool_remove_home_panel(panel_id="p1"))
        self.assertIs(result["ok"], True)
        self.assertEqual(result["removedId"], "p1")

    def test_memory_dream_fallback_snapshot_is_not_a_run(self):
        fake = _fake_engine(memory_dream_snapshot=lambda: {
            "ok": True, "specialtiesCount": 2, "memoryFilesCount": 3, "summary": "snap",
        })
        with patch.dict(sys.modules, {"handoff_engine": fake}):
            with patch.object(mark_tools, "_node_api_post", return_value=None):
                result = _json(mark_tools._tool_memory_dream())
        self.assertIs(result["ok"], False)
        self.assertIs(result["degraded"], True)
        self.assertEqual(result["reason"], "memory_dream_not_run")
        self.assertEqual(result["specialtiesCount"], 2)

    def test_wide_research_all_fallback_topics_is_incomplete(self):
        fake = _fake_engine(run_wide_research=lambda q, topics=None: {
            "ok": True, "query": q,
            "results": [{"topic": "t", "status": "fallback", "summary": "synth"}],
        })
        with patch.dict(sys.modules, {"handoff_engine": fake}):
            with patch.object(mark_tools, "_node_api_post", return_value=None):
                result = _json(mark_tools._tool_wide_research("q"))
        self.assertIs(result["ok"], False)
        self.assertEqual(result["reason"], "wide_research_incomplete")

    def test_wide_research_with_live_topic_passes(self):
        fake = _fake_engine(run_wide_research=lambda q, topics=None: {
            "ok": True, "query": q,
            "results": [{"topic": "t", "status": "ok", "summary": "real"}],
        })
        with patch.dict(sys.modules, {"handoff_engine": fake}):
            with patch.object(mark_tools, "_node_api_post", return_value=None):
                result = _json(mark_tools._tool_wide_research("q"))
        self.assertIs(result["ok"], True)

    def test_specialty_list_non_list_is_not_success(self):
        fake = _fake_engine(list_specialties=lambda: {"error": "down"})
        with patch.dict(sys.modules, {"handoff_engine": fake}):
            result = _json(mark_tools._tool_specialty(action="list"))
        self.assertIs(result["ok"], False)
        self.assertEqual(result["reason"], "unconfirmed_specialties")


class BrowserStatusAggregateTests(unittest.TestCase):
    def _run(self, zen, br):
        responses = {"/api/zen-bridge/status": zen, "/api/browser/status": br}
        with patch.object(mark_tools, "_node_api_request", side_effect=lambda m, p, **kw: responses[p]):
            return _json(mark_tools._tool_browser_control(action="status"))

    def test_explicit_ok_true_subcalls_are_healthy(self):
        self.assertIs(self._run({"ok": True, "v": 1}, {"ok": True, "v": 2})["ok"], True)

    def test_connected_true_node_shapes_are_healthy(self):
        result = self._run({"connected": True}, {"connected": True, "tabs": []})
        self.assertIs(result["ok"], True)

    def test_disconnected_browser_is_not_healthy(self):
        result = self._run({"connected": True}, {"connected": False, "error": "CDP down", "tabs": []})
        self.assertIs(result["ok"], False)
        self.assertEqual(result["reason"], "browser_status_incomplete")
        self.assertIn("browser", result["error"])

    def test_bare_empty_status_bodies_are_unconfirmed_not_healthy(self):
        result = self._run({}, {})
        self.assertIs(result["ok"], False)
        self.assertEqual(result["reason"], "browser_status_incomplete")

    def test_explicit_failure_subcall_is_not_healthy(self):
        result = self._run({"ok": False, "error": "down"}, {"ok": True})
        self.assertIs(result["ok"], False)


class BoundedLimitTableTests(unittest.TestCase):
    def _search_path(self, limit):
        captured = {}

        def fake(method, path, payload=None, timeout=15.0, **kw):
            captured["path"] = path
            return {"ok": True}

        with patch.object(mark_tools, "_node_api_request", side_effect=fake):
            mark_tools._tool_search_memory("tea", limit=limit)
        return captured["path"]

    def test_search_memory_limit_table(self):
        for value, expected in [
            (0, 1), (-5, 1), (1, 1), (8, 8), (50, 50), (99999, 50),
            ("20", 20), ("junk", 8), (None, 8), (True, 8),
            (float("inf"), 8), (float("nan"), 8), (2.9, 2),
        ]:
            with self.subTest(value=value):
                self.assertIn(f"limit={expected}", self._search_path(value))

    def _recall_payload(self, limit):
        captured = {}

        def fake(method, path, payload=None, timeout=15.0, **kw):
            captured["payload"] = payload
            return {"ok": True}

        with patch.object(mark_tools, "_node_api_request", side_effect=fake):
            mark_tools._tool_recall_session("q", limit=limit)
        return captured["payload"]

    def test_recall_limit_table(self):
        for value, expected in [
            (0, 1), (-1, 1), (3, 3), (20, 20), (9999, 20),
            ("junk", 3), (None, 3), (float("inf"), 3),
        ]:
            with self.subTest(value=value):
                self.assertEqual(self._recall_payload(value)["limit"], expected)

    def test_registry_dispatch_limit_zero_and_huge_clamped(self):
        captured = {}

        def fake(method, path, payload=None, timeout=15.0, **kw):
            captured["path"] = path
            captured["payload"] = payload
            return {"ok": True}

        with patch.object(mark_tools, "_node_api_request", side_effect=fake):
            result = _json(registry.dispatch("mark_search_memory", {"query": "x", "limit": 0}))
            self.assertIn("limit=1", captured["path"])
            self.assertIs(result["ok"], True)
            result = _json(registry.dispatch("mark_recall_session", {"query": "x", "limit": 99999}))
            self.assertEqual(captured["payload"]["limit"], 20)

    def test_terminal_timeout_table(self):
        for value, expected in [
            (None, 20000), (0, 500), (-100, 500), (500, 500), (1500.9, 1500),
            (120000, 120000), (999999999, 120000), ("junk", 20000),
            (float("inf"), 20000), (float("nan"), 20000), (True, 20000),
        ]:
            with self.subTest(value=value):
                self.assertEqual(mark_tools._bounded_terminal_timeout_ms(value), expected)


class TraversalQuotingTests(unittest.TestCase):
    def _capture(self, fn):
        captured = {}

        def fake(method, path, payload=None, timeout=15.0, **kw):
            captured["path"] = path
            return {"ok": True}

        with patch.object(mark_tools, "_node_api_request", side_effect=fake):
            fn()
        return captured["path"]

    def test_search_query_slashes_and_ampersand_quoted(self):
        path = self._capture(lambda: mark_tools._tool_search_memory("../../etc/passwd & x=1", limit=5))
        self.assertIn("%2F", path)
        self.assertIn("%26", path)
        self.assertNotIn("../", path.split("limit=")[0])
        self.assertEqual(urlparse(path).path, "/api/memory/relevant")

    def test_read_session_traversal_inputs_stay_one_segment(self):
        for raw in ["../../memory", "..\\..\\evil", "%2e%2e%2fetc", "a/b/c", "..%2fevil"]:
            with self.subTest(raw=raw):
                path = self._capture(lambda raw=raw: mark_tools._tool_read_session(raw))
                self.assertEqual(urlparse(path).path.count("/"), 4)

    def test_rename_conversation_traversal_stays_one_segment(self):
        for raw in ["../../evil", "..\\evil", "%2e%2e%2fevil"]:
            with self.subTest(raw=raw):
                path = self._capture(lambda raw=raw: mark_tools._tool_rename_conversation(raw, "T"))
                self.assertEqual(urlparse(path).path.count("/"), 3)

    def test_terminal_session_traversal_stays_one_segment(self):
        captured = {}

        def fake(method, path, payload=None, timeout=15.0, **kw):
            captured["path"] = path
            return {"ok": True}

        with patch.object(mark_tools, "_is_host_control_allowed", return_value=False), patch.object(
            mark_tools, "_node_api_request", side_effect=fake
        ):
            mark_tools._tool_terminal_exec(action="exec", command="pwd", session_id="..\\../evil")
        path = urlparse(captured["path"]).path
        self.assertEqual(path.count("/"), 5)
        self.assertIn("%5C", captured["path"])

    def test_task_cancel_route_rejects_encoded_traversal(self):
        for raw_path, expected_status in [
            ("/v1/chat/tasks/%2e%2e%2f/cancel", 404),
            ("/v1/chat/tasks/%2e%2e%5cevil/cancel", 400),
            ("/v1/chat/tasks/..\\evil/cancel", 400),
        ]:
            with self.subTest(raw_path=raw_path):
                handler = object.__new__(mark_api.MarkCoreHandler)
                handler.path = raw_path
                sent = []
                handler._send_json = lambda status, data: sent.append((status, data))
                handler._read_json = lambda: {}
                mark_api.MarkCoreHandler.do_POST(handler)
                self.assertEqual(len(sent), 1)
                self.assertEqual(int(sent[0][0]), expected_status)
                self.assertIs(sent[0][1]["ok"], False)


class MarkApiHandlerHonestyTests(unittest.TestCase):
    def test_handoff_batch_unconfirmed_and_confirmed_plans(self):
        for plan, expected_ok in [
            ({}, False),
            ({"ok": False, "error": "nope"}, False),
            ({"batchId": "b1", "actions": []}, True),
            ({"actions": [{"type": "extract"}]}, True),
        ]:
            with self.subTest(plan=plan):
                fake = _fake_engine(plan_action_batch=lambda *a, **kw: dict(plan))
                with patch.dict(sys.modules, {"handoff_engine": fake}):
                    result = mark_api.handle_handoff_batch({"goal": "g"})
                self.assertIs(result["ok"], expected_ok)
                if not expected_ok:
                    self.assertEqual(result["reason"], "unconfirmed_plan")

    def test_specialties_get_non_list_and_post_unconfirmed(self):
        fake = _fake_engine(list_specialties=lambda: {"error": "down"})
        with patch.dict(sys.modules, {"handoff_engine": fake}):
            result = mark_api.handle_specialties("GET")
        self.assertIs(result["ok"], False)
        fake = _fake_engine(save_specialty=lambda **kw: {"name": "x"})
        with patch.dict(sys.modules, {"handoff_engine": fake}):
            result = mark_api.handle_specialties("POST", {"name": "X", "steps": []})
        self.assertIs(result["ok"], False)
        self.assertEqual(result["reason"], "unconfirmed_specialty")
        fake = _fake_engine(save_specialty=lambda **kw: {"id": "s1", "name": "X"})
        with patch.dict(sys.modules, {"handoff_engine": fake}):
            result = mark_api.handle_specialties("POST", {"name": "X", "steps": []})
        self.assertIs(result["ok"], True)

    def test_specialty_id_traversal_and_backslash_dropped(self):
        for raw_id in ["../../evil", "..\\evil", "%2e%2e%2f", "a/b", "good/bad"]:
            captured = {}

            def save_specialty(**kw):
                captured.update(kw)
                return {"id": "slug-from-name"}

            fake = _fake_engine(save_specialty=save_specialty)
            with patch.dict(sys.modules, {"handoff_engine": fake}):
                result = mark_api.handle_specialties("POST", {"name": "My Spec", "id": raw_id, "steps": []})
            self.assertTrue(result["ok"], raw_id)
            self.assertIsNone(captured["specialty_id"], raw_id)

    def test_vault_mask_empty_is_not_success(self):
        fake = _fake_engine(mask_vault_secret=lambda value, kind="api_key": "")
        with patch.dict(sys.modules, {"handoff_engine": fake}):
            result = mark_api.handle_vault("POST", {"kind": "login", "value": "secret123"})
        self.assertIs(result["ok"], False)
        self.assertEqual(result["reason"], "unconfirmed_mask")
        fake = _fake_engine(mask_vault_secret=lambda value, kind="api_key": "sec••••123")
        with patch.dict(sys.modules, {"handoff_engine": fake}):
            result = mark_api.handle_vault("POST", {"kind": "login", "value": "secret123"})
        self.assertIs(result["ok"], True)
        self.assertEqual(result["maskedValue"], "sec••••123")

    def test_read_json_rejects_over_cap_and_junk_length(self):
        handler = object.__new__(mark_api.MarkCoreHandler)
        handler.headers = {"Content-Length": str(mark_api.MAX_JSON_BODY_BYTES + 1)}
        handler.rfile = io.BytesIO(b"{}")
        with self.assertRaises(ValueError):
            handler._read_json()
        handler.headers = {"Content-Length": "abc"}
        with self.assertRaises(ValueError):
            handler._read_json()
        handler.headers = {"Content-Length": "7"}
        handler.rfile = io.BytesIO(b'{"a":1}')
        self.assertEqual(handler._read_json(), {"a": 1})

    def test_oauth_result_payload_requires_connected(self):
        ok, payload = mark_api._oauth_result_payload({"connected": True, "email": "x@y.z"})
        self.assertTrue(ok)
        self.assertIs(payload["ok"], True)
        for status_out in [{"connected": False}, {}, None]:
            with self.subTest(status_out=status_out):
                ok, payload = mark_api._oauth_result_payload(status_out)
                self.assertFalse(ok)
                self.assertIs(payload["ok"], False)
                self.assertEqual(payload["reason"], "oauth_not_connected")

    def test_research_wide_route_all_fallback_is_not_ok(self):
        fake = _fake_engine(run_wide_research=lambda q, topics=None: {
            "ok": True, "query": q,
            "results": [{"topic": "t", "status": "fallback"}],
        })
        handler = object.__new__(mark_api.MarkCoreHandler)
        handler.path = "/v1/research/wide"
        sent = []
        handler._send_json = lambda status, data: sent.append((status, data))
        handler._read_json = lambda: {"query": "q", "topics": ["t"]}
        with patch.dict(sys.modules, {"handoff_engine": fake}):
            mark_api.MarkCoreHandler.do_POST(handler)
        self.assertEqual(len(sent), 1)
        self.assertIs(sent[0][1]["ok"], False)
        self.assertEqual(sent[0][1]["reason"], "wide_research_incomplete")


class BoundedSubprocessHonestyTests(unittest.TestCase):
    def test_timeout_is_failure_not_exit_zero(self):
        started = time.monotonic()
        code, _out, _err, failure = mark_api._run_bounded_subprocess(
            [sys.executable, "-c", "import time; time.sleep(30)"],
            timeout_seconds=0.5, max_output_bytes=100000,
        )
        self.assertLess(time.monotonic() - started, 10)
        self.assertEqual(failure, "timeout")
        self.assertIsNone(code)
        self.assertNotEqual(code, 0)

    def test_nonzero_exit_passes_through_honestly(self):
        code, _out, _err, failure = mark_api._run_bounded_subprocess(
            [sys.executable, "-c", "import sys; sys.exit(3)"],
            timeout_seconds=10, max_output_bytes=100000,
        )
        self.assertIsNone(failure)
        self.assertEqual(code, 3)

    def test_stderr_flood_is_capped_and_kills_run(self):
        code, _out, err, failure = mark_api._run_bounded_subprocess(
            [sys.executable, "-c", "import sys; sys.stderr.write('x' * 500000); sys.stderr.flush()"],
            timeout_seconds=20, max_output_bytes=100000,
        )
        self.assertEqual(failure, "output_limit")
        self.assertIsNone(code)
        self.assertLessEqual(len(err.encode()), 100000)


if __name__ == "__main__":
    unittest.main()