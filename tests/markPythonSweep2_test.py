"""Python sweep round 2 (B28): caps, zip/tar bombs, timeout honesty, search fusion.

Fakes/fixtures only — no live network, no real subprocesses (pdftotext,
linters, cua-driver and urllib are all faked), no live :3101, no data/mark.db.
Run:
  backend/.venv/bin/python -m unittest tests.markPythonSweep2_test -v
"""

import hashlib
import io
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

from plugins.web.mark_search import html_markdown as hm  # noqa: E402
from plugins.web.mark_search import search_engine as se  # noqa: E402
from tools.builtin.files import extract  # noqa: E402
from tools.computer_use.cua_backend_session import _MAX_SCREENSHOT_FILE_BYTES, _cli_result  # noqa: E402
from tools.connectors.gateway.files import FileInputError, _read_bytes  # noqa: E402
from tools.connectors.gateway.wire import CONNECTOR_FILE_MAX_BYTES  # noqa: E402
from tools.mcp import transport  # noqa: E402
from tools import skill_ledger  # noqa: E402
from tools import skills_guard  # noqa: E402

MiB = 1024 * 1024


class MeasuredCapsTest(unittest.TestCase):
    def test_measured_values(self):
        self.assertEqual(se.OVERALL_DEADLINE_SECONDS, 5.5)
        self.assertEqual(se.PER_SOURCE_TIMEOUT_SECONDS, 4.5)
        self.assertEqual(se.CIRCUIT_COOLDOWN_SECONDS, 180.0)
        self.assertEqual(se.MAX_RESPONSE_BYTES, 2 * MiB)
        self.assertEqual(hm.MAX_HTML_BYTES, 5 * MiB)
        self.assertEqual(hm.MAX_PDF_BYTES, 15 * MiB)
        self.assertEqual(hm.EXTRACT_DEADLINE_SECONDS, 45.0)
        self.assertEqual(extract.MAX_DOCUMENT_BYTES, 50 * MiB)
        self.assertEqual(extract.MAX_ANYDOC_BYTES, 50 * MiB)
        self.assertEqual(extract.MAX_ZIP_EXTRACT_BYTES, 25 * MiB)
        self.assertEqual(extract._PDF_TEXT_SCAN_MAX_BYTES, 50 * MiB)
        self.assertEqual(skill_ledger._MAX_BACKUP_MEMBER_BYTES, 16 * MiB)
        self.assertEqual(_MAX_SCREENSHOT_FILE_BYTES, 32 * MiB)
        self.assertEqual(transport._OSV_MAX_RESPONSE_BYTES, 8 * MiB)
        self.assertEqual(CONNECTOR_FILE_MAX_BYTES, 20 * MiB)


def _docx_xml(text: str) -> str:
    return ('<?xml version="1.0"?>'
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
            f"<w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body></w:document>")


def _write_zip(path: Path, members: dict) -> None:
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, data in members.items():
            zf.writestr(name, data)


def _xlsx_members(shared_text_len: int = 0, sheet_text: str = "hello-xlsx") -> dict:
    main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
    members = {
        "xl/workbook.xml": (
            f'<workbook xmlns="{main}" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            '<sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets></workbook>'),
        "xl/_rels/workbook.xml.rels": (
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/'
            f'relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
        "xl/worksheets/sheet1.xml": (
            f'<worksheet xmlns="{main}"><sheetData><row r="1">'
            f'<c r="A1" t="inlineStr"><is><t>{sheet_text}</t></is></c>'
            "</row></sheetData></worksheet>"),
    }
    if shared_text_len:
        members["xl/sharedStrings.xml"] = (
            f'<sst xmlns="{main}"><si><t>' + "S" * shared_text_len + "</t></si></sst>")
    return members


class ZipExtractCapsTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.dir = Path(self._tmp.name)

    def _docx(self, text: str) -> Path:
        p = self.dir / "t.docx"
        _write_zip(p, {"word/document.xml": _docx_xml(text)})
        return p

    def test_docx_member_over_25mib_rejected(self):
        p = self._docx("A" * (extract.MAX_ZIP_EXTRACT_BYTES + 1))
        self.assertLess(p.stat().st_size, MiB)  # tiny archive, huge expansion
        with self.assertRaises(extract.ExtractionError) as cm:
            extract.extract_document_text(str(p))
        self.assertIn("cap", str(cm.exception))

    def test_docx_member_at_25mib_accepted(self):
        pad = extract.MAX_ZIP_EXTRACT_BYTES - len(_docx_xml("").encode())
        p = self._docx("B" * pad)
        out = extract.extract_document_text(str(p))
        self.assertEqual(out.count("B"), pad)

    def test_docx_archive_over_50mib_rejected_before_parse(self):
        p = self.dir / "big.docx"
        with open(p, "wb") as fh:
            fh.truncate(extract.MAX_DOCUMENT_BYTES + 1)
        with self.assertRaises(extract.ExtractionError) as cm:
            extract.extract_document_text(str(p))
        self.assertIn("too large", str(cm.exception))

    def test_docx_missing_member(self):
        p = self.dir / "empty.docx"
        _write_zip(p, {"docProps/core.xml": "<x/>"})
        with self.assertRaises(extract.ExtractionError) as cm:
            extract.extract_document_text(str(p))
        self.assertIn("Missing word/document.xml", str(cm.exception))

    def test_xlsx_optional_sharedstrings_bomb_degrades_to_inline(self):
        p = self.dir / "t.xlsx"
        _write_zip(p, _xlsx_members(shared_text_len=extract.MAX_ZIP_EXTRACT_BYTES + 1))
        out = extract.extract_document_text(str(p))
        self.assertIn("hello-xlsx", out)

    def test_xlsx_sheet_bomb_rejected(self):
        p = self.dir / "bomb.xlsx"
        _write_zip(p, _xlsx_members(sheet_text="S" * (extract.MAX_ZIP_EXTRACT_BYTES + 1)))
        with self.assertRaises(extract.ExtractionError) as cm:
            extract.extract_document_text(str(p))
        self.assertIn("cap", str(cm.exception))

    def test_notebook_over_50mib_rejected(self):
        p = self.dir / "big.ipynb"
        with open(p, "wb") as fh:
            fh.truncate(extract.MAX_DOCUMENT_BYTES + 1)
        with self.assertRaises(extract.ExtractionError) as cm:
            extract.extract_document_text(str(p))
        self.assertIn("too large", str(cm.exception))

    def test_extract_document_bytes_bomb_rejected(self):
        data = self.dir / "t.docx"
        xml = _docx_xml("A" * (extract.MAX_ZIP_EXTRACT_BYTES + 1))
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("word/document.xml", xml)
        with self.assertRaises(extract.ExtractionError):
            extract.extract_document_bytes(buf.getvalue(), str(data))


class _FakePipe:
    def __init__(self, data: bytes = b"", block: bool = False):
        self._io = io.BytesIO(data)
        self._block = block
        self.released = threading.Event()

    def read(self, n: int = -1) -> bytes:
        if self._block:
            self.released.wait(timeout=5)
            return b""
        return self._io.read(n)


class _FakeProc:
    def __init__(self, pipe: _FakePipe, rc: int = 0, hang: bool = False):
        self.stdout = pipe
        self._rc = rc
        self._hang = hang
        self.killed = False
        self.returncode = None

    def poll(self):
        if self._hang and not self.killed:
            return None
        return self._rc

    def kill(self):
        self.killed = True
        self.stdout.released.set()
        self.returncode = -9

    def wait(self, timeout=None):
        self.returncode = -9 if self.killed else self._rc
        return self.returncode


class PdfTextScanTest(unittest.TestCase):
    def _run(self, proc: _FakeProc, **patches):
        ctxs = [
            patch.object(extract.shutil, "which", lambda name, path=None: "/usr/bin/pdftotext"),
            patch.object(extract.subprocess, "Popen", lambda *a, **k: proc),
        ]
        for k, v in patches.items():
            ctxs.append(patch.object(extract, k, v))
        for c in ctxs:
            c.start()
        try:
            return extract._pdf_page_texts("x.pdf")
        finally:
            for c in reversed(ctxs):
                c.stop()

    def test_ok_pages_split_and_trailing_formfeed_dropped(self):
        proc = _FakeProc(_FakePipe(b"page one\fpage two\f"))
        self.assertEqual(self._run(proc), ["page one", "page two"])

    def test_nonzero_exit_is_undeterminable_not_empty_success(self):
        proc = _FakeProc(_FakePipe(b"partial\f"), rc=1)
        self.assertIsNone(self._run(proc))

    def test_over_cap_output_is_undeterminable(self):
        proc = _FakeProc(_FakePipe(b"A" * 4096))
        self.assertIsNone(self._run(proc, _PDF_TEXT_SCAN_MAX_BYTES=1024))

    def test_timeout_kills_and_is_undeterminable(self):
        proc = _FakeProc(_FakePipe(block=True), rc=-9, hang=True)
        started = time.monotonic()
        result = self._run(proc, PDF_PAGE_SCAN_TIMEOUT=0.2)
        self.assertIsNone(result)
        self.assertTrue(proc.killed)
        self.assertLess(time.monotonic() - started, 2.0)


class TarBackupTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.home = Path(self._tmp.name)
        self._patch = patch.object(skill_ledger, "get_hermes_home", lambda: self.home)
        self._patch.start()
        self.addCleanup(self._patch.stop)
        self.cap = skill_ledger._MAX_BACKUP_MEMBER_BYTES
        backup_dir = self.home / "skills" / ".curator_backups" / "2026-01-01T00-00-00Z"
        backup_dir.mkdir(parents=True)
        with tarfile.open(backup_dir / "skills.tar.gz", "w:gz") as tf:
            def add(name, data):
                ti = tarfile.TarInfo(name)
                ti.size = len(data)
                tf.addfile(ti, io.BytesIO(data))

            add("mypkg/SKILL.md", b"# skill\n")
            add("./mypkg/scripts/tool.py", b"print(1)\n")
            add("/mypkg/abs.txt", b"abs")
            add("mypkg/../evil.txt", b"evil")
            add("./../evil2.txt", b"evil2")
            add("other/evil.txt", b"x")
            add("mypkg/exact.bin", bytes(self.cap))
            add("mypkg/big.bin", bytes(self.cap + 1))
            link = tarfile.TarInfo("mypkg/link")
            link.type = tarfile.SYMTYPE
            link.linkname = "/etc/passwd"
            tf.addfile(link)
            add("mypkg/SKILL.md", b"# second\n")

    def test_iter_skips_traversal_absolute_symlink_and_overcap(self):
        seen = []
        for name, data in skill_ledger._iter_package_files_from_latest_backup(["mypkg"]):
            seen.append((name, len(data), data if len(data) < 1000 else None))
        self.assertEqual(
            [(n, ln) for n, ln, _ in seen],
            [("mypkg/SKILL.md", 8), ("mypkg/scripts/tool.py", 9),
             ("mypkg/exact.bin", self.cap), ("mypkg/SKILL.md", 9)])
        self.assertEqual(seen[0][2], b"# skill\n")
        self.assertEqual(seen[1][2], b"print(1)\n")
        self.assertEqual(seen[3][2], b"# second\n")

    def test_fill_stores_first_duplicate_and_safe_paths_only(self):
        root = self.home / "skills" / "mypkg"
        root.mkdir(parents=True)
        out = skill_ledger.fill_snapshot_from_curator_backup(root, [], skill="mypkg")
        by_name = {Path(e["path"]).name: e for e in out}
        self.assertEqual(set(by_name), {"SKILL.md", "tool.py", "exact.bin"})
        self.assertEqual(skill_ledger.read_blob(by_name["SKILL.md"]["sha256"]), b"# skill\n")
        for e in out:
            self.assertNotIn("evil", e["path"])
            self.assertNotIn("abs", e["path"])
            self.assertTrue(str(e["path"]).startswith(str(root)))

    def test_store_blob_from_path_matches_store_blob(self):
        content = b"abc123" * 100000
        src = self.home / "payload.bin"
        src.write_bytes(content)
        digest = skill_ledger._store_blob_from_path(src)
        self.assertEqual(digest, hashlib.sha256(content).hexdigest())
        self.assertEqual(digest, skill_ledger._store_blob(content))
        self.assertEqual(skill_ledger.read_blob(digest), content)

    def test_snapshot_paths_hashes_match(self):
        root = self.home / "src"
        root.mkdir()
        (root / "a.txt").write_bytes(b"hello")
        entries = skill_ledger.snapshot_paths(root)
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0]["sha256"], hashlib.sha256(b"hello").hexdigest())


class ScreenshotBoundaryTest(unittest.TestCase):
    def _sparse(self, size: int) -> str:
        import os
        fd, path = tempfile.mkstemp()
        os.close(fd)
        with open(path, "wb") as fh:
            fh.truncate(size)
        self.addCleanup(Path(path).unlink, missing_ok=True)
        return path

    def test_exact_cap_included(self):
        path = self._sparse(_MAX_SCREENSHOT_FILE_BYTES)
        result = _cli_result({"tree_markdown": "t", "element_count": 2}, path)
        self.assertEqual(len(result["images"]), 1)
        self.assertTrue(result["images"][0].startswith("AAAA"))
        self.assertIn("2 elements", result["data"])

    def test_over_cap_omitted_with_note(self):
        path = self._sparse(_MAX_SCREENSHOT_FILE_BYTES + 1)
        result = _cli_result({"tree_markdown": "t", "element_count": 2}, path)
        self.assertEqual(result["images"], [])
        self.assertIn("screenshot omitted", result["data"])

    def test_missing_file_no_shot_no_note(self):
        result = _cli_result({"tree_markdown": "t", "element_count": 1}, "/nonexistent/shot.png")
        self.assertEqual(result["images"], [])
        self.assertNotIn("omitted", result["data"])


class ConnectorFileBoundaryTest(unittest.TestCase):
    def _sparse(self, size: int) -> str:
        import os
        fd, path = tempfile.mkstemp()
        os.close(fd)
        with open(path, "wb") as fh:
            fh.truncate(size)
        self.addCleanup(Path(path).unlink, missing_ok=True)
        return path

    def test_exact_cap_read_ok(self):
        path = self._sparse(CONNECTOR_FILE_MAX_BYTES)
        data = _read_bytes("f.bin", path)
        self.assertEqual(len(data), CONNECTOR_FILE_MAX_BYTES)

    def test_over_cap_refused(self):
        path = self._sparse(CONNECTOR_FILE_MAX_BYTES + 1)
        with self.assertRaises(FileInputError) as cm:
            _read_bytes("f.bin", path)
        self.assertEqual(cm.exception.code, "FILE_TOO_LARGE")

    def test_empty_refused(self):
        path = self._sparse(0)
        with self.assertRaises(FileInputError) as cm:
            _read_bytes("f.bin", path)
        self.assertEqual(cm.exception.code, "FILE_NOT_FOUND")


class SkillsGuardDigestTest(unittest.TestCase):
    def test_dir_digest_matches_manual(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / "b.txt").write_bytes(b"B")
            (root / "a.txt").write_bytes(b"A")
            (root / "c").mkdir()
            (root / "c" / "d.txt").write_bytes(b"D")
            expected = hashlib.sha256(b"a.txt\x00A" + b"b.txt\x00B" + b"c/d.txt\x00D").hexdigest()
            self.assertEqual(skills_guard._content_digest(root), expected)
            self.assertTrue(skills_guard.content_hash(root).startswith("sha256:"))

    def test_single_file_digest(self):
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "one.bin"
            f.write_bytes(b"xyz" * 1000)
            self.assertEqual(skills_guard._content_digest(f),
                             hashlib.sha256(b"xyz" * 1000).hexdigest())


class CanonicalizeTest(unittest.TestCase):
    def test_cases(self):
        cases = [
            ("http://www.Example.COM/Path/", "https://example.com/Path"),
            ("https://example.com/a?utm_source=x&b=2&a=1#frag", "https://example.com/a?a=1&b=2"),
            ("example.com:8080/x", "https://example.com:8080/x"),
            ("https://example.com:443/x", "https://example.com/x"),
            ("https://example.com:80/x", "https://example.com/x"),
            ("//example.com/x", "https://example.com/x"),
            ("https://user:pass@example.com/x", "https://example.com/x"),
            ("javascript:alert(1)", ""),
            ("data:text/html,hi", ""),
            ("file:///etc/passwd", ""),
            ("http:example.com", ""),
            ("https://exam ple.com/", ""),
            ("https://example.com\\@evil.com/", ""),
            ("https://example.com:99999/x", ""),
            ("https://example.com./x", "https://example.com/x"),
            ("https://example.com/?ref=abc", "https://example.com"),
            ("", ""),
            (None, ""),
        ]
        for raw, expected in cases:
            with self.subTest(raw=raw):
                self.assertEqual(se.canonicalize_url(raw), expected)

    def test_overlong_rejected(self):
        self.assertEqual(se.canonicalize_url("https://example.com/" + "a" * 9000), "")

    def test_intentional_collisions_and_distinct_paths(self):
        self.assertEqual(se.canonicalize_url("https://e.com/?b=2&a=1"),
                         se.canonicalize_url("https://e.com/?a=1&b=2"))
        self.assertEqual(se.canonicalize_url("https://e.com/a/"),
                         se.canonicalize_url("https://e.com/a"))
        self.assertNotEqual(se.canonicalize_url("https://e.com/a%2Fb"),
                            se.canonicalize_url("https://e.com/a/b"))
        self.assertNotEqual(se.canonicalize_url("https://e.com/A"),
                            se.canonicalize_url("https://e.com/a"))


class FuseResultsTest(unittest.TestCase):
    def _hit(self, source, rank, url, title="", desc=""):
        return {"source": source, "rank": rank, "url": url, "title": title, "description": desc}

    def test_canonical_variants_merge_sources_not_duplicate(self):
        parsed = se.parse_query("python async")
        per_source = {
            "bing": [self._hit("bing", 1, "http://www.example.com/a/?utm_source=x", "Async Python", "d1"),
                     self._hit("bing", 3, "https://example.com/a?ref=z", "dup", "dup")],
            "wikipedia": [self._hit("wikipedia", 2, "https://example.com/a", "Async Python Guide", "d2 longer")],
            "hackernews": [self._hit("hackernews", 1, "https://example.com/a%2Fb", "Other", "")],
            "github": [self._hit("github", 1, "https://example.com/a/b", "Other2", "")],
        }
        rows = se.fuse_results(per_source, parsed, 5)
        self.assertEqual(len(rows), 3)
        merged = [r for r in rows if r["url"] == "https://example.com/a"]
        self.assertEqual(len(merged), 1)
        self.assertEqual(merged[0]["sources"], ["bing", "wikipedia"])
        self.assertEqual(merged[0]["title"], "Async Python Guide")

    def test_site_filter_applies_before_fusion(self):
        parsed = se.parse_query("python site:example.com")
        per_source = {"bing": [self._hit("bing", 1, "https://other.com/python", "t", "d"),
                               self._hit("bing", 2, "https://docs.example.com/python", "t2", "d2")]}
        rows = se.fuse_results(per_source, parsed, 5)
        self.assertEqual([r["url"] for r in rows], ["https://docs.example.com/python"])


class FusionHonestyTest(unittest.TestCase):
    def setUp(self):
        se.reset_circuit_breakers()
        self.addCleanup(se.reset_circuit_breakers)

    def _run(self, fetch) -> dict:
        with patch.object(se, "_planned_sources", lambda parsed: ["bing", "wikipedia"]), \
                patch.object(se, "_fetch_source", fetch), \
                patch.object(se, "is_interrupted", lambda: False):
            return se.fused_search("python async", 5)

    def test_all_engines_down_is_honest_error_not_empty_success(self):
        def fetch(name, parsed, limit, timeout):
            raise RuntimeError("HTTP 503")

        result = self._run(fetch)
        self.assertFalse(result["success"])
        self.assertIn("every engine was unavailable", result["error"])

    def test_all_circuit_broken_tried_nothing(self):
        se._breaker_record_failure("bing", 503)
        se._breaker_record_failure("wikipedia", 503)
        calls = []

        def fetch(name, parsed, limit, timeout):
            calls.append(name)
            return []

        result = self._run(fetch)
        self.assertFalse(result["success"])
        self.assertIn("circuit-broken", result["error"])
        self.assertEqual(calls, [])

    def test_sources_succeed_but_no_hits_is_failure_shape(self):
        result = self._run(lambda name, parsed, limit, timeout: [])
        self.assertFalse(result["success"])
        self.assertIn("found no results", result["error"])

    def test_partial_failure_still_succeeds_with_hits(self):
        def fetch(name, parsed, limit, timeout):
            if name == "bing":
                return [{"source": "bing", "rank": 1, "url": "https://example.com/x",
                         "title": "Python async", "description": "d"}]
            raise RuntimeError("HTTP 503")

        result = self._run(fetch)
        self.assertTrue(result["success"])
        self.assertEqual(result["data"]["web"][0]["url"], "https://example.com/x")

    def test_empty_query_fails(self):
        result = se.fused_search("   ", 5)
        self.assertFalse(result["success"])


class _FakeResp:
    def __init__(self, status_code=200, headers=None, content=b"", chunks=None):
        self.status_code = status_code
        self.headers = headers or {"Content-Type": "text/html; charset=utf-8"}
        self.content = content
        self.chunks = chunks

    def stream(self):
        return _FakeStream(self)


class _FakeStream:
    def __init__(self, resp: _FakeResp):
        self.status_code = resp.status_code
        self.headers = resp.headers
        self._resp = resp

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def iter_bytes(self, chunk_size=None):
        chunks = self._resp.chunks
        if chunks is not None:
            yield from chunks() if callable(chunks) else chunks
            return
        data = self._resp.content
        for i in range(0, len(data), 8192):
            yield data[i:i + 8192]


class _FakeClient:
    """Shared fake for both mark_search safe-client seams; handler(url)->_FakeResp."""

    def __init__(self, handler, requests, **kwargs):
        self._handler = handler
        self._requests = requests

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def stream(self, method, url, params=None, headers=None, **kwargs):
        self._requests.append(str(url))
        return self._handler(str(url)).stream()


class HtmlExtractSafetyTest(unittest.TestCase):
    def setUp(self):
        self.requests: list[str] = []
        self.safe_calls: list[str] = []
        self.handler = lambda url: _FakeResp(content=b"<html><body>hello world content here</body></html>")

        def factory(**kwargs):
            return _FakeClient(self.handler, self.requests, **kwargs)

        def is_safe(url):
            self.safe_calls.append(str(url))
            return "169.254.169.254" not in str(url) and "10.0.0." not in str(url)

        self._patches = [
            patch.object(hm, "_create_safe_client", factory),
            patch.object(hm, "is_safe_url", is_safe),
            patch.object(hm, "check_website_access", lambda url: None),
            patch.object(hm, "_keyless_fallback_allowed", lambda: False),
        ]
        for p in self._patches:
            p.start()
        self.addCleanup(self._stop)

    def _stop(self):
        for p in reversed(self._patches):
            p.stop()

    def test_oversized_streamed_body_rejected(self):
        self.handler = lambda url: _FakeResp(content=b"x" * 200)
        with patch.object(hm, "MAX_HTML_BYTES", 64):
            entry = hm.extract_url("https://example.com/page")
        self.assertIn("too large", entry.get("error", "").lower())

    def test_at_cap_body_accepted(self):
        body = ("<html><body>" + "x" * 22 + "</body></html>").encode()
        self.assertEqual(len(body), 48)
        self.handler = lambda url: _FakeResp(content=body)
        with patch.object(hm, "MAX_HTML_BYTES", 48):
            entry = hm.extract_url("https://example.com/page")
        self.assertNotIn("error", entry)
        self.assertIn("x" * 10, entry.get("content", ""))

    def test_declared_length_over_cap_rejected(self):
        self.handler = lambda url: _FakeResp(
            headers={"Content-Type": "text/html", "Content-Length": "999999"},
            content=b"<html><body>tiny</body></html>")
        with patch.object(hm, "MAX_HTML_BYTES", 64):
            entry = hm.extract_url("https://example.com/page")
        self.assertIn("too large", entry.get("error", "").lower())

    def test_redirect_to_private_ip_never_connected(self):
        def handler(url):
            if "169.254" in url:
                return _FakeResp(content=b"secret")
            return _FakeResp(status_code=302, headers={"Location": "http://169.254.169.254/latest"})

        self.handler = handler
        entry = hm.extract_url("https://example.com/start")
        self.assertEqual(self.requests, ["https://example.com/start"])
        self.assertTrue(any("169.254" in u for u in self.safe_calls))
        self.assertIn("blocked", entry.get("error", "").lower())

    def test_redirect_followed_once_then_content(self):
        def handler(url):
            if url.endswith("/final"):
                return _FakeResp(content=b"<html><body>final marker content here ok</body></html>")
            return _FakeResp(status_code=302, headers={"Location": "https://example.com/final"})

        self.handler = handler
        entry = hm.extract_url("https://example.com/start")
        self.assertEqual(len(self.requests), 2)
        self.assertIn("final marker", entry.get("content", ""))

    def test_redirect_loop_stops(self):
        self.handler = lambda url: _FakeResp(
            status_code=302, headers={"Location": "https://example.com/loop"})
        entry = hm.extract_url("https://example.com/loop")
        self.assertEqual(len(self.requests), 6)
        self.assertTrue(entry.get("error"))


class XmlSafetyTest(unittest.TestCase):
    XXE = ('<?xml version="1.0"?><!DOCTYPE r [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>'
           "<r><item>&xxe;</item></r>")
    LAUGHS = ('<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lollollollollollollollol">'
              '<!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">'
              '<!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">]>'
              "<r>&lol3;</r>")

    def test_xxe_rejected(self):
        with self.assertRaises(Exception):
            se._xml_fromstring(self.XXE)

    def test_billion_laughs_rejected(self):
        with self.assertRaises(Exception):
            se._xml_fromstring(self.LAUGHS)

    def test_plain_xml_parses(self):
        root = se._xml_fromstring("<r><item>a</item></r>")
        self.assertEqual(root.tag, "r")

    def test_arxiv_atom_xxe_rejected(self):
        with self.assertRaises(Exception):
            hm.parse_arxiv_atom(self.XXE)


class MarkSearchDeadlineTest(unittest.TestCase):
    def test_keyless_fallback_bounded_by_deadline(self):
        import plugins.web._common as common
        import plugins.web.keyless_mcp as km

        def slow_extract(*args, **kwargs):
            time.sleep(1.5)
            return [{"content": "late"}]

        started = time.monotonic()
        with patch.object(hm, "_keyless_fallback_allowed", lambda: True), \
                patch.object(km, "keyless_enabled", lambda: True), \
                patch.object(common, "keyless_extract", slow_extract):
            result = hm._keyless_entry("https://example.com/x",
                                       deadline=started + 0.2)
        self.assertIsNone(result)
        self.assertLess(time.monotonic() - started, 1.2)

    def test_pdf_conversion_bounded_by_deadline(self):
        def slow(data):
            time.sleep(1.5)
            return "# T\n\nbody"

        fake_anydoc = SimpleNamespace(to_markdown_bytes=slow)
        started = time.monotonic()
        with patch.dict(sys.modules, {"anydoc": fake_anydoc}):
            with self.assertRaises(hm._DeadlineExceeded):
                hm._extract_pdf_bytes(b"%PDF-fake", "https://example.com/x.pdf",
                                      deadline=started + 0.2)
        self.assertLess(time.monotonic() - started, 1.2)

    def test_pdf_fast_path_without_deadline(self):
        fake_anydoc = SimpleNamespace(
            to_markdown_bytes=lambda data: "# My Title\n\nbody text here")
        with patch.dict(sys.modules, {"anydoc": fake_anydoc}):
            title, markdown = hm._extract_pdf_bytes(b"%PDF", "https://example.com/doc.pdf")
        self.assertEqual(title, "My Title")
        self.assertIn("body text here", markdown)


class SearchTransportTimeoutTest(unittest.TestCase):
    def test_slow_drip_body_times_out_overall(self):
        requests: list[str] = []

        def gen():
            yield b"a"
            time.sleep(0.3)
            yield b"b"

        def handler(url):
            return _FakeResp(chunks=gen)

        def factory(**kwargs):
            return _FakeClient(handler, requests, **kwargs)

        with patch.object(se, "_create_safe_client", factory):
            with self.assertRaises(TimeoutError):
                se._get_bytes("https://example.com/", timeout=0.1)

    def test_response_over_cap_rejected(self):
        requests: list[str] = []

        def handler(url):
            return _FakeResp(chunks=[b"x" * 10, b"y" * 10])

        def factory(**kwargs):
            return _FakeClient(handler, requests, **kwargs)

        with patch.object(se, "_create_safe_client", factory):
            with self.assertRaises(se._ResponseTooLarge):
                se._get_bytes("https://example.com/", timeout=5, max_bytes=16)


class SubprocessTimeoutHonestyTest(unittest.TestCase):
    def test_linter_timeout_exit_124(self):
        from tools.builtin.files import lint as lint_mod

        obj = object.__new__(lint_mod.Linter)
        obj.shell = SimpleNamespace(cwd="/tmp")
        with patch.object(lint_mod.shutil, "which", lambda *a, **k: "/fake/node"), \
                patch.object(lint_mod.subprocess, "run",
                             side_effect=subprocess.TimeoutExpired(cmd="node", timeout=30)):
            result = obj._run_managed_node_linter(".js", "/tmp/x.js")
        self.assertEqual(result.exit_code, 124)
        self.assertIn("timed out", result.stdout)

    def test_permissions_grant_timeout_exit_124(self):
        from tools.computer_use import cua_backend_driver as drv
        from tools.computer_use import permissions as perm

        with patch.object(sys, "platform", "darwin"), \
                patch.object(drv, "resolve_cua_driver_cmd", lambda cmd=None: "/fake/cua-driver"), \
                patch.object(perm.subprocess, "run",
                             side_effect=subprocess.TimeoutExpired(cmd="cua-driver", timeout=1)):
            self.assertEqual(perm.request_permissions_grant(), 124)


class _FakeUrlopenResp:
    def __init__(self, payload: bytes):
        self._payload = payload
        self.read_args: list[int] = []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self, n: int = -1) -> bytes:
        self.read_args.append(n)
        return self._payload[:n] if n >= 0 else self._payload


class OsvTransportCapTest(unittest.TestCase):
    def _call(self, resp: _FakeUrlopenResp):
        with patch.object(transport.urllib.request, "urlopen",
                          lambda req, timeout=None: resp):
            return transport._osv_post_json("https://api.osv.dev/v1/query", {"package": {"name": "x"}})

    def test_over_8mib_refused_at_read_boundary(self):
        resp = _FakeUrlopenResp(b"x" * (transport._OSV_MAX_RESPONSE_BYTES + 1))
        with self.assertRaises(ValueError):
            self._call(resp)
        self.assertEqual(resp.read_args, [transport._OSV_MAX_RESPONSE_BYTES + 1])

    def test_small_body_parses(self):
        resp = _FakeUrlopenResp(b'{"vulns": []}')
        self.assertEqual(self._call(resp), {"vulns": []})


if __name__ == "__main__":
    unittest.main()