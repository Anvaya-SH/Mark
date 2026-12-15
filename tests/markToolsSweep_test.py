"""Slice A40 Python-tools honesty sweep tests: bounded reads/outputs,
subprocess/RPC deadlines, honest oversized errors. Temp dirs + fakes only;
no network, no live DB/home, no real cua-driver/terminal-App/socket use.
"""

import io
import json
import os
import sys
import tarfile
import tempfile
import threading
import time
import unittest
import zipfile
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

_TMP_HOME = tempfile.mkdtemp(prefix="mark-tools-sweep-home-")
os.environ.setdefault("MARK_HOME", _TMP_HOME)
os.environ.setdefault("HERMES_HOME", _TMP_HOME)
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

from tools import skill_ledger  # noqa: E402
from tools import skillevaluator_scan as scan_mod  # noqa: E402
from tools.builtin.files import native as native_io  # noqa: E402
from tools.builtin.files import operations as file_ops  # noqa: E402
from tools.computer_use import cua_backend_driver as cua_driver_mod  # noqa: E402
from tools.computer_use import cua_backend_session as cua_session  # noqa: E402
from tools.computer_use import doctor  # noqa: E402
from tools.computer_use import permissions  # noqa: E402
from tools.mcp import transport as mcp_transport  # noqa: E402
from tools.skills_hub_clawhub import ClawHubSource  # noqa: E402
from tools import skills_hub_clawhub as clawhub_mod  # noqa: E402


class _FakeHttpResp:
    """Context-manager response with a size-tracking read(n)."""

    def __init__(self, body: bytes):
        self._body = body
        self.requested = []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self, size=-1):
        self.requested.append(size)
        return self._body if size is None or size < 0 else self._body[:size]


class OsvResponseCapTests(unittest.TestCase):
    def test_oversized_osv_body_is_refused_not_buffered(self):
        resp = _FakeHttpResp(b"x" * 4096)
        with patch.object(mcp_transport, "_OSV_MAX_RESPONSE_BYTES", 64), \
                patch.object(mcp_transport.urllib.request, "urlopen", return_value=resp) as open_mock:
            with self.assertRaisesRegex(ValueError, "exceeded 64 bytes cap"):
                mcp_transport._osv_post_json("https://osv.example/query", {"package": {"name": "p"}})
        self.assertEqual(resp.requested, [65])  # cap+1 only, never an unbounded read()
        self.assertEqual(open_mock.call_args.kwargs.get("timeout"), mcp_transport._OSV_TIMEOUT)

    def test_osv_body_under_cap_parses(self):
        resp = _FakeHttpResp(b'{"vulns": []}')
        with patch.object(mcp_transport.urllib.request, "urlopen", return_value=resp):
            out = mcp_transport._osv_post_json("https://osv.example/query", {})
        self.assertEqual(out, {"vulns": []})


class _FakeStdin:
    def __init__(self):
        self.written = ""

    def write(self, text):
        self.written += text

    def flush(self):
        pass


class _SlowStdout:
    def __init__(self):
        self._never = threading.Event()

    def readline(self, size=-1):
        self._never.wait(10)
        return ""


class _LineStdout:
    def __init__(self, line):
        self._line = line

    def readline(self, size=-1):
        return self._line if size is None or size < 0 else self._line[:size]


def _fake_proc(stdout):
    return SimpleNamespace(stdin=_FakeStdin(), stdout=stdout, stderr=io.StringIO(""))


class DoctorRpcDeadlineTests(unittest.TestCase):
    def test_rpc_waits_no_longer_than_timeout(self):
        proc = _fake_proc(_SlowStdout())
        started = time.monotonic()
        with self.assertRaisesRegex(RuntimeError, "timed out after 0.2s"):
            doctor._mcp_rpc(proc, 1, "initialize", {}, timeout=0.2)
        self.assertLess(time.monotonic() - started, 2.0)

    def test_rpc_fast_line_parses(self):
        proc = _fake_proc(_LineStdout('{"id": 1, "result": {"ok": true}}\n'))
        out = doctor._mcp_rpc(proc, 1, "initialize", {}, timeout=5.0)
        self.assertEqual(out["result"], {"ok": True})

    def test_rpc_oversized_line_is_refused(self):
        proc = _fake_proc(_LineStdout("x" * 4096 + "\n"))
        with patch.object(doctor, "_MCP_RPC_MAX_LINE_CHARS", 64):
            with self.assertRaisesRegex(RuntimeError, "exceeds 64 chars"):
                doctor._mcp_rpc(proc, 1, "initialize", {}, timeout=5.0)


class PermissionsGrantTimeoutTests(unittest.TestCase):
    def _fake_binary(self, root: Path, body: str) -> str:
        script = root / "cua-driver"
        script.write_text("#!/usr/bin/env python3\n" + body + "\n", encoding="utf-8")
        script.chmod(0o755)
        return str(script)

    def test_grant_times_out_honestly_with_124(self):
        with tempfile.TemporaryDirectory() as tmp:
            binary = self._fake_binary(Path(tmp), "import time; time.sleep(10)")
            started = time.monotonic()
            with patch.object(sys, "platform", "darwin"), \
                    patch.object(cua_driver_mod, "resolve_cua_driver_cmd", lambda cmd=None: binary), \
                    patch.object(permissions, "_PERMISSIONS_GRANT_TIMEOUT_SECONDS", 0.3):
                code = permissions.request_permissions_grant()
            self.assertEqual(code, 124)
            self.assertLess(time.monotonic() - started, 5.0)

    def test_grant_returns_driver_exit_code(self):
        with tempfile.TemporaryDirectory() as tmp:
            binary = self._fake_binary(Path(tmp), "import sys; sys.exit(7)")
            with patch.object(sys, "platform", "darwin"), \
                    patch.object(cua_driver_mod, "resolve_cua_driver_cmd", lambda cmd=None: binary):
                code = permissions.request_permissions_grant()
            self.assertEqual(code, 7)


class CuaScreenshotCapTests(unittest.TestCase):
    def test_oversized_screenshot_omitted_with_note(self):
        with tempfile.TemporaryDirectory() as tmp:
            shot_file = Path(tmp) / "shot.png"
            shot_file.write_bytes(b"\x89PNG" + b"x" * 512)
            parsed = {"tree_markdown": "tree", "element_count": 3, "screenshot_file_path": str(shot_file)}
            with patch.object(cua_session, "_MAX_SCREENSHOT_FILE_BYTES", 64):
                result = cua_session._cli_result(parsed, None)
            self.assertEqual(result["images"], [])
            self.assertIn("screenshot omitted", result["data"])
            self.assertIn("3 elements", result["data"])

    def test_screenshot_under_cap_is_embedded(self):
        with tempfile.TemporaryDirectory() as tmp:
            shot_file = Path(tmp) / "shot.png"
            payload = b"\x89PNGtiny"
            shot_file.write_bytes(payload)
            parsed = {"tree_markdown": "tree", "screenshot_file_path": str(shot_file)}
            result = cua_session._cli_result(parsed, None)
            self.assertEqual(len(result["images"]), 1)
            import base64
            self.assertEqual(base64.b64decode(result["images"][0]), payload)


class SkillLedgerBackupCapTests(unittest.TestCase):
    def test_oversized_and_traversal_backup_members_are_excluded(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            backup_dir = root / ".curator_backups" / "2026-01-01T00-00-00Z"
            backup_dir.mkdir(parents=True)
            members = {
                "pkg/small.txt": b"ok",
                "pkg/big.txt": b"x" * 4096,
                "../evil.txt": b"evil",
                "/abs.txt": b"abs",
            }
            with tarfile.open(backup_dir / "skills.tar.gz", "w:gz") as tf:
                for name, data in members.items():
                    info = tarfile.TarInfo(name)
                    info.size = len(data)
                    tf.addfile(info, io.BytesIO(data))
            with patch.object(skill_ledger, "_skills_dir", lambda: root), \
                    patch.object(skill_ledger, "_MAX_BACKUP_MEMBER_BYTES", 1024):
                out = dict(skill_ledger._iter_package_files_from_latest_backup(["pkg"]))
            self.assertEqual(out, {"pkg/small.txt": b"ok"})


class NativeProbeCapTests(unittest.TestCase):
    def test_probe_caps_whole_file_read_but_samples(self):
        with tempfile.TemporaryDirectory() as tmp:
            small = Path(tmp) / "small.txt"
            small.write_bytes(b"\xef\xbb\xbfhello")
            self.assertEqual(native_io.probe(str(small), True), (True, b"\xef\xbb\xbfhello"))
            big = Path(tmp) / "big.txt"
            big.write_bytes(b"x" * 4096)
            with patch.object(native_io, "_PROBE_MAX_TEXT_BYTES", 64):
                self.assertIsNone(native_io.probe(str(big), True))  # ask the shell instead
                sampled = native_io.probe(str(big), False)
            self.assertIsNotNone(sampled)
            self.assertLessEqual(len(sampled[1]), 4096)


class PatchTooLargeTests(unittest.TestCase):
    def test_patch_on_oversized_file_fails_honestly(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "target.txt"
            target.write_text("x" * 8192, encoding="utf-8")
            ops = object.__new__(file_ops.ShellFileOperations)
            ops.shell = SimpleNamespace(
                native_read_enabled=lambda: True,
                native_path=lambda p: p,
                cwd=tmp,
            )
            ops._expand_path = lambda p: p
            with patch.object(file_ops, "_RAW_READ_MAX_BYTES", 1024), \
                    patch.object(file_ops, "get_write_denied_error", lambda *a, **k: None):
                result = ops.patch_replace(str(target), "x", "y")
            self.assertFalse(result.success)
            self.assertIn("too large", result.error or "")


class SkillEvaluatorReportCapTests(unittest.TestCase):
    def _run_with_report(self, body: str, cap: int):
        def fake_run(argv, **kwargs):
            outdir = argv[argv.index("-o") + 1]
            (Path(outdir) / "skillevaluator-output-1.json").write_text(body, encoding="utf-8")
            return SimpleNamespace(returncode=0)

        with tempfile.TemporaryDirectory() as tmp:
            with patch.object(scan_mod.shutil, "which", lambda name: "/fake/skillevaluator"), \
                    patch.object(scan_mod.subprocess, "run", fake_run), \
                    patch.object(scan_mod, "SCAN_REPORT_MAX_BYTES", cap):
                return scan_mod.run_tier1_scan(Path(tmp))

    def test_oversized_report_is_unavailable_not_parsed(self):
        out = self._run_with_report('{"results": []}' + " " * 512, cap=64)
        self.assertFalse(out.available)
        self.assertIn("exceeds", out.error)

    def test_small_report_parses(self):
        out = self._run_with_report('{"results": []}', cap=8 * 1024 * 1024)
        self.assertTrue(out.available)
        self.assertTrue(out.passed)


class _FakeZipResp:
    status_code = 200
    headers = {}

    def __init__(self, payload: bytes):
        self._payload = payload

    def iter_bytes(self, chunk_size=65536):
        for i in range(0, len(self._payload), chunk_size):
            yield self._payload[i:i + chunk_size]


def _zip_bytes(members: dict) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in members.items():
            zf.writestr(name, data)
    return buf.getvalue()


class ClawHubZipCapTests(unittest.TestCase):
    def _download(self, members: dict, extracted_cap: int):
        payload = _zip_bytes(members)

        @contextmanager
        def fake_stream(url, params=None, timeout=None):
            yield _FakeZipResp(payload)

        src = ClawHubSource.__new__(ClawHubSource)
        src.ZIP_DOWNLOAD_MAX_BYTES = extracted_cap
        with patch.object(clawhub_mod, "_guarded_http_stream", fake_stream):
            return src._download_zip("demo", "1.0")

    def test_zip_skips_traversal_and_oversized_members(self):
        files = self._download(
            {"a.txt": "hello", "../evil.txt": "evil", "big.txt": b"x" * 600_000},
            extracted_cap=25 * 1024 * 1024,
        )
        self.assertEqual(files, {"a.txt": "hello"})

    def test_zip_extraction_stops_at_total_cap(self):
        members = {f"m{i}.txt": "y" * 400 for i in range(4)}
        # Cap sits above the (tiny, highly compressible) download size but below the 1600 extracted bytes.
        files = self._download(members, extracted_cap=len(_zip_bytes(members)) + 450)
        self.assertEqual(sorted(files), ["m0.txt", "m1.txt"])


class DoctorDaemonUnitsCapTests(unittest.TestCase):
    def _write_unit(self, root: Path, text: str) -> None:
        unit_dir = root / "systemd" / "user"
        unit_dir.mkdir(parents=True)
        (unit_dir / "cua.service").write_text(text, encoding="utf-8")

    def test_small_unit_exec_line_is_found(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_unit(root, "[Service]\nExecStart=/usr/bin/cua-driver serve --socket /tmp/cua.sock\n")
            units = doctor.cua_daemon_units(str(root))
            self.assertEqual(len(units), 1)
            self.assertEqual(units[0][4], "/tmp/cua.sock")

    def test_unit_beyond_read_cap_is_not_scanned(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            padding = "# pad\n" * 50000  # > 256 KiB of comments before the Exec line
            self._write_unit(root, padding + "ExecStart=/usr/bin/cua-driver serve\n")
            units = doctor.cua_daemon_units(str(root))
            self.assertEqual(units, [])


if __name__ == "__main__":
    unittest.main()
