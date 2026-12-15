"""Polish tests for Mark sovereign web search robustness (slice A39).

No live network: every fetch goes through a mocked SSRF-safe client stream
or a patched fetcher/extractor, mirroring tests/mark_web_search_test.py.
Run:
  backend/.venv/bin/python -m unittest discover -s tests -p 'markWebSearchPolish_test.py'
"""

import sys
import time
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

from plugins.web._common import search_ok  # noqa: E402
from plugins.web.mark_search import html_markdown as hm  # noqa: E402
from plugins.web.mark_search import search_engine as se  # noqa: E402
from plugins.web.mark_search.provider import MarkWebSearchProvider  # noqa: E402


class FakeResponse:
    def __init__(self, text="", json_data=None, status_code=200, headers=None, content=None):
        if json_data is not None and content is None and not text:
            import json as _json
            text = _json.dumps(json_data)
            headers = headers or {"Content-Type": "application/json; charset=utf-8"}
        self.text = text
        self._json_data = json_data
        self.status_code = status_code
        self.headers = headers or {"Content-Type": "text/html; charset=utf-8"}
        self.content = content if content is not None else text.encode("utf-8")


class FakeStreamResponse:
    def __init__(self, resp):
        self.status_code = resp.status_code
        self.headers = resp.headers
        self._resp = resp

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def iter_bytes(self, chunk_size=None):
        chunks = getattr(self._resp, "chunks", None)
        if chunks is not None:
            yield from chunks
            return
        data = self._resp.content
        for i in range(0, len(data), 8192):
            yield data[i:i + 8192]

    def read(self):
        return self._resp.content


class FakeClient:
    def __init__(self, handler, **kwargs):
        self.handler = handler
        self.factory_kwargs = kwargs

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def stream(self, method, url, headers=None, params=None, **kwargs):
        return FakeStreamResponse(self.handler(url, params=params, headers=headers))


def client_factory(handler):
    calls = []

    def _factory(**kwargs):
        calls.append(kwargs)
        return FakeClient(handler, **kwargs)

    _factory.calls = calls
    return _factory


def safety_ok(testcase):
    for patcher in (
        patch.object(hm, "is_safe_url", lambda url: True),
        patch.object(hm, "check_website_access", lambda url: None),
    ):
        patcher.start()
        testcase.addCleanup(patcher.stop)


class ParseOperatorPolishTests(unittest.TestCase):
    def test_exclude_quoted_phrase_is_negative_not_positive(self):
        parsed = se.parse_query('python -"exact phrase" guide')
        self.assertEqual(parsed.exclude_phrases, ["exact phrase"])
        self.assertEqual(parsed.phrases, [])
        self.assertEqual(parsed.plain, "python guide")
        self.assertNotIn("exact", parsed.terms)

    def test_exclude_quoted_phrase_filters_hits(self):
        parsed = se.parse_query('python -"exact phrase"')
        hits = [
            {"url": "https://example.com/bad", "title": "python", "description": "the exact phrase here", "rank": 1},
            {"url": "https://example.com/good", "title": "python", "description": "clean python", "rank": 2},
        ]
        rows = se.fuse_results({"bing": hits}, parsed, limit=5)
        self.assertEqual([r["url"] for r in rows], ["https://example.com/good"])

    def test_quoted_site_filetype_intitle_operators(self):
        parsed = se.parse_query('python site:"example.com" guide')
        self.assertEqual(parsed.site, "example.com")
        self.assertEqual(parsed.phrases, [])
        parsed = se.parse_query('python filetype:"pdf"')
        self.assertEqual(parsed.filetype, "pdf")
        parsed = se.parse_query('python intitle:"exact phrase" guide')
        self.assertEqual(parsed.intitle_phrases, ["exact phrase"])
        self.assertEqual(parsed.phrases, [])
        self.assertEqual(parsed.plain, "python guide")

    def test_empty_quoted_phrase_ignored(self):
        parsed = se.parse_query('python "   " guide')
        self.assertEqual(parsed.phrases, [])

    def test_unquoted_operators_unchanged(self):
        parsed = se.parse_query('python http2 site:github.com -spam "exact phrase" filetype:md intitle:guide')
        self.assertEqual(parsed.site, "github.com")
        self.assertEqual(parsed.filetype, "md")
        self.assertEqual(parsed.intitle_terms, ["guide"])
        self.assertEqual(parsed.exclude_terms, ["spam"])
        self.assertIn("exact phrase", parsed.phrases)


class CanonicalizePolishTests(unittest.TestCase):
    def test_root_path_dedupes(self):
        self.assertEqual(se.canonicalize_url("https://example.com/"), "https://example.com")
        self.assertEqual(se.canonicalize_url("https://example.com"), "https://example.com")

    def test_ipv6_brackets_and_default_port(self):
        self.assertEqual(se.canonicalize_url("https://[2001:db8::1]:8443/a"),
                         "https://[2001:db8::1]:8443/a")
        self.assertEqual(se.canonicalize_url("https://[2001:db8::1]:443/a"),
                         "https://[2001:db8::1]/a")

    def test_non_http_schemes_rejected_not_laundered(self):
        for url in ("javascript:alert(1)", "file:///etc/passwd", "ftp://example.com/a",
                    "data:text/html;base64,x", "mailto:a@example.com"):
            self.assertEqual(se.canonicalize_url(url), "", url)

    def test_protocol_relative_and_bare_host_port_accepted(self):
        self.assertEqual(se.canonicalize_url("//example.com/a"), "https://example.com/a")
        self.assertEqual(se.canonicalize_url("example.com:8080/a"), "https://example.com:8080/a")

    def test_credentials_dropped_and_tricks_rejected(self):
        self.assertEqual(se.canonicalize_url("https://user:pass@example.com/a"),
                         "https://example.com/a")
        self.assertEqual(se.canonicalize_url("https://example.com\\@evil.com/a"), "")
        self.assertEqual(se.canonicalize_url("https://example.com/" + "a" * 9000), "")


class FusePolishTests(unittest.TestCase):
    def test_same_source_duplicates_count_once_in_rrf(self):
        parsed = se.parse_query("python guide")
        hit = lambda url, rank: {"url": url, "title": "python guide",
                                 "description": "python guide", "rank": rank}
        rows = se.fuse_results({
            "hackernews": [hit("https://example.com/a", 1), hit("https://www.example.com/a/", 2)],
            "wikipedia": [hit("https://other.example.com/b", 1)],
        }, parsed, limit=5)
        # Hacker News double-counting its own duplicate would outrank the
        # single Wikipedia hit even at its lower source weight.
        self.assertEqual(rows[0]["url"], "https://other.example.com/b")
        self.assertEqual(len(rows), 2)

    def test_malformed_hits_and_ranks_do_not_crash(self):
        parsed = se.parse_query("python guide")
        rows = se.fuse_results({"bing": [
            "junk",
            {"url": 12345, "title": "t", "description": "d", "rank": 1},
            {"url": "https://example.com/ok", "title": "python", "description": "guide", "rank": "abc"},
            {"url": "https://example.com/neg", "title": "python", "description": "guide", "rank": -9},
            {"url": "https://example.com/none", "title": "python", "description": "guide", "rank": None},
        ]}, parsed, limit=5)
        self.assertEqual({r["url"] for r in rows},
                         {"https://example.com/ok", "https://example.com/neg",
                          "https://example.com/none"})

    def test_non_list_hits_and_bad_limits_do_not_crash(self):
        parsed = se.parse_query("python guide")
        self.assertEqual(se.fuse_results({"bing": 123}, parsed, limit=5), [])
        self.assertEqual(se.fuse_results("nope", parsed, limit=5), [])
        good = {"bing": [{"url": "https://example.com/a", "title": "python",
                          "description": "guide", "rank": 1}]}
        self.assertEqual(len(se.fuse_results(good, parsed, limit=None)), 1)
        self.assertEqual(se.fuse_results(good, parsed, limit=0), [])

    def test_term_coverage_is_token_based_not_substring(self):
        parsed = se.parse_query("ai")
        rows = se.fuse_results({"bing": [
            {"url": "https://example.com/said", "title": "said nothing",
             "description": "he said", "rank": 1},
            {"url": "https://example.com/ai", "title": "ai news",
             "description": "ai", "rank": 2},
        ]}, parsed, limit=5)
        self.assertEqual(rows[0]["url"], "https://example.com/ai")


class BreakerAndTimeoutPolishTests(unittest.TestCase):
    def setUp(self):
        se.reset_circuit_breakers()

    def tearDown(self):
        se.reset_circuit_breakers()

    def test_should_trip_on_string_status_and_too_large(self):
        class StringStatus(Exception):
            status = "503"

        self.assertTrue(se._should_trip(StringStatus("oops")))
        self.assertTrue(se._should_trip(
            se._ResponseTooLarge("source response exceeded 2097152-byte cap")))
        self.assertFalse(se._should_trip(ValueError("parse boom")))

    def test_breaker_expiry_clears_entry(self):
        self.assertTrue(se._breaker_record_failure("bing", se._SourceHTTPError(429)))
        self.assertTrue(se._breaker_is_open("bing"))
        self.assertFalse(se._breaker_is_open("bing", now=time.time() + 10000))
        self.assertNotIn("bing", se._BREAKER_OPEN_UNTIL)

    def test_search_redirect_followed_one_hop_per_pinned_client(self):
        seen = []

        def handler(url, **kwargs):
            seen.append(str(url))
            if str(url).endswith("/start"):
                return FakeResponse(status_code=302, headers={"Location": "/final"})
            return FakeResponse(text="final body")

        factory = client_factory(handler)
        with patch.object(se, "_create_safe_client", factory):
            self.assertEqual(se._get_text("https://example.com/start"), "final body")
        self.assertEqual(len(seen), 2)
        self.assertTrue(all(c.get("follow_redirects") is False for c in factory.calls))

    def test_search_redirect_to_non_http_refused_before_second_fetch(self):
        seen = []

        def handler(url, **kwargs):
            seen.append(str(url))
            return FakeResponse(status_code=302, headers={"Location": "file:///etc/passwd"})

        with patch.object(se, "_create_safe_client", client_factory(handler)):
            with self.assertRaises(RuntimeError):
                se._get_text("https://example.com/start")
        self.assertEqual(len(seen), 1)

    def test_search_redirect_without_location_fails_source(self):
        factory = client_factory(lambda url, **kw: FakeResponse(
            status_code=302, headers={"Content-Type": "text/html"}))
        with patch.object(se, "_create_safe_client", factory):
            with self.assertRaises(se._SourceHTTPError) as ctx:
                se._get_text("https://example.com/start")
        self.assertEqual(ctx.exception.status, 302)

    def test_search_slow_drip_times_out_whole_fetch(self):
        def gen():
            yield b"x" * 10
            time.sleep(0.25)
            yield b"y" * 10

        resp = FakeResponse(content=b"")
        resp.chunks = gen()
        started = time.monotonic()
        with patch.object(se, "_create_safe_client",
                          client_factory(lambda url, **kw: resp)):
            with self.assertRaises(TimeoutError) as ctx:
                se._get_text("https://example.com/slow", timeout=0.05)
        self.assertLess(time.monotonic() - started, 2.0)
        self.assertTrue(se._should_trip(ctx.exception))

    def test_search_declared_length_aborts_before_body(self):
        pulls = []

        def gen():
            pulls.append(1)
            yield b"x" * 100

        resp = FakeResponse(content=b"", headers={
            "Content-Type": "text/plain", "Content-Length": "999999"})
        resp.chunks = gen()
        with patch.object(se, "_create_safe_client",
                          client_factory(lambda url, **kw: resp)):
            with self.assertRaises(se._ResponseTooLarge):
                se._get_text("https://example.com/big", max_bytes=10)
        self.assertEqual(pulls, [])

    def test_keyless_searcher_enforces_per_engine_timeout(self):
        import plugins.web.keyless_mcp as km

        def slow(query, limit):
            time.sleep(0.6)
            return search_ok([{"url": "https://example.com/1", "title": "t",
                               "description": "d", "position": 1}])

        started = time.monotonic()
        with ExitStack() as stack:
            if isinstance(getattr(km, "_KEYLESS_SEARCHERS", None), dict):
                stack.enter_context(patch.dict(km._KEYLESS_SEARCHERS, {"exa": slow}))
            stack.enter_context(patch.object(km, "exa_search_keyless", slow, create=True))
            with self.assertRaises(TimeoutError):
                se._fetch_keyless_vendor("exa", se.parse_query("python guide"), 5, 0.05)
        self.assertLess(time.monotonic() - started, 0.55)


class FusedSearchHonestyTests(unittest.TestCase):
    def setUp(self):
        se.reset_circuit_breakers()

    def tearDown(self):
        se.reset_circuit_breakers()

    def test_all_engines_fail_is_outage_not_empty_result_set(self):
        with patch.object(se, "_fetch_source",
                          side_effect=se._SourceHTTPError(503)),              patch("plugins.web.keyless_mcp.keyless_enabled", return_value=False):
            result = se.fused_search("python guide", limit=5)
        self.assertFalse(result["success"])
        self.assertIn("every engine was unavailable", result["error"])
        self.assertIn("bing: HTTP 503", result["error"])
        self.assertNotIn("found no results", result["error"])
        self.assertTrue(se._breaker_is_open("bing"))

    def test_all_circuit_broken_names_engines_and_tries_none(self):
        for name in ("bing", "wikipedia", "hackernews"):
            se._breaker_record_failure(name, se._SourceHTTPError(429))
        fetch = MagicMock(side_effect=AssertionError("must not fetch"))
        with patch.object(se, "_fetch_source", fetch),              patch("plugins.web.keyless_mcp.keyless_enabled", return_value=False):
            result = se.fused_search("python guide", limit=5)
        self.assertFalse(result["success"])
        self.assertIn("circuit-broken", result["error"])
        self.assertIn("bing", result["error"])
        self.assertIn("wikipedia", result["error"])
        fetch.assert_not_called()

    def test_engines_responding_empty_is_honest_no_results(self):
        with patch.object(se, "_fetch_source", return_value=[]),              patch("plugins.web.keyless_mcp.keyless_enabled", return_value=False):
            result = se.fused_search("python guide", limit=5)
        self.assertFalse(result["success"])
        self.assertIn("found no results", result["error"])
        self.assertIn("sources tried", result["error"])

    def test_source_pending_at_deadline_trips_breaker(self):
        def slow_fetch(source, parsed, limit, timeout):
            time.sleep(0.4)
            return [se._hit(source, 1, "https://example.com/a", "python guide", "guide")]

        started = time.monotonic()
        with patch.object(se, "_fetch_source", side_effect=slow_fetch),              patch.object(se, "OVERALL_DEADLINE_SECONDS", 0.05),              patch("plugins.web.keyless_mcp.keyless_enabled", return_value=False):
            result = se.fused_search("python guide", limit=5)
        self.assertLess(time.monotonic() - started, 2.0)
        self.assertFalse(result["success"])
        self.assertIn("every engine was unavailable", result["error"])
        self.assertTrue(se._breaker_is_open("bing"))

    def test_fetcher_malformed_payloads_degrade(self):
        parsed = se.parse_query("python guide")
        # StackExchange tags arriving as a bare string must not be joined
        # character-by-character into a nonsense description.
        factory = client_factory(lambda url, **kw: FakeResponse(json_data={
            "items": [{"link": "https://example.com/q", "title": "t", "tags": "python"}]}))
        with patch.object(se, "_create_safe_client", factory):
            hits = se._fetch_stackexchange(parsed, 5, 1.0)
        self.assertEqual(hits[0]["description"], "")
        # Hacker News rows that are not objects are skipped, not fatal.
        factory = client_factory(lambda url, **kw: FakeResponse(json_data={
            "hits": ["junk", {"title": "T", "url": "https://example.com/1"}]}))
        with patch.object(se, "_create_safe_client", factory):
            hits = se._fetch_hackernews(parsed, 5, 1.0)
        self.assertEqual(len(hits), 1)


class ExtractPolishTests(unittest.TestCase):
    def setUp(self):
        safety_ok(self)

    def test_declared_length_aborts_before_body(self):
        pulls = []

        def gen():
            pulls.append(1)
            yield b"x" * 100

        resp = FakeResponse(content=b"", headers={
            "Content-Type": "text/html", "Content-Length": "999999"})
        resp.chunks = gen()
        with patch.object(hm, "_create_safe_client",
                          client_factory(lambda url, **kw: resp)):
            with self.assertRaises(hm._ResponseTooLarge):
                hm._http_get("https://example.com/big", max_bytes=100)
        self.assertEqual(pulls, [])

    def test_slow_drip_respects_deadline_mid_body(self):
        def gen():
            yield b"x" * 10
            time.sleep(0.25)
            yield b"y" * 10

        resp = FakeResponse(content=b"")
        resp.chunks = gen()
        started = time.monotonic()
        with patch.object(hm, "_create_safe_client",
                          client_factory(lambda url, **kw: resp)):
            with self.assertRaises(hm._DeadlineExceeded):
                hm._http_get("https://example.com/slow",
                             deadline=hm._monotonic() + 0.05)
        self.assertLess(time.monotonic() - started, 2.0)

    def test_redirect_without_location_is_honest_failure(self):
        factory = client_factory(lambda url, **kw: FakeResponse(
            status_code=302, headers={"Content-Type": "text/html"}))
        with patch.object(hm, "_create_safe_client", factory):
            with self.assertRaises(hm._OriginFailure) as ctx:
                hm._http_get("https://example.com/start")
        self.assertEqual(ctx.exception.status, 302)

    def test_redirect_loop_exhaustion_fails_after_bounded_hops(self):
        seen = []

        def handler(url, **kwargs):
            seen.append(str(url))
            return FakeResponse(status_code=302, headers={"Location": "/loop"})

        with patch.object(hm, "_create_safe_client", client_factory(handler)):
            with self.assertRaises(hm._OriginFailure):
                hm._http_get("https://example.com/loop")
        self.assertEqual(len(seen), 6)

    def test_extract_invalid_url_types_never_fetch(self):
        factory = MagicMock(side_effect=AssertionError("must not fetch"))
        with patch.object(hm, "_create_safe_client", factory):
            for bad in (None, 123, "", "   "):
                entry = hm.extract_url(bad)
                self.assertIn("invalid URL", entry["error"], repr(bad))
        factory.assert_not_called()

    def test_youtube_host_suffix_and_id_parsing_strict(self):
        self.assertIsNone(hm.domain_adapter_for_url(
            "https://notyoutube.com/watch?v=abc123XYZ_-"))
        self.assertIsNotNone(hm.domain_adapter_for_url(
            "https://www.youtube.com/watch?v=abc123XYZ_-"))
        self.assertEqual(hm._youtube_video_id(
            "https://www.youtube.com/watch?v=..%2Fevil"), "")
        self.assertEqual(hm._youtube_video_id(
            "https://youtu.be/abc123XYZ_-"), "abc123XYZ_-")

    def test_wikipedia_lang_subdomain_sanitized(self):
        seen = []

        def handler(url, **kwargs):
            seen.append(str(url))
            if "api.php" in str(url):
                return FakeResponse(json_data={"query": {"pages": [{"missing": True}]}})
            return FakeResponse(text="<html><body><p>generic fallback body text.</p></body></html>")

        with patch.object(hm, "_create_safe_client", client_factory(handler)):
            hm.extract_url("https://en_wiki.wikipedia.org/wiki/Python")
        self.assertTrue(any(u.startswith("https://en.wikipedia.org/w/api.php") for u in seen))
        self.assertFalse(any("en_wiki.wikipedia.org/w/api" in u for u in seen))


class ProviderPolishTests(unittest.TestCase):
    def test_extract_accepts_bare_string_as_one_url(self):
        provider = MarkWebSearchProvider()
        doc = {"url": "https://example.com/a", "title": "T", "content": "body"}
        with patch.object(hm, "extract_url", return_value=doc) as mock:
            out = provider.extract("https://example.com/a")
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]["content"], "body")
        mock.assert_called_once_with("https://example.com/a")

    def test_extract_bad_url_does_not_sink_batch_and_redacts(self):
        provider = MarkWebSearchProvider()

        def fake(url):
            if "bad" in str(url):
                raise RuntimeError(
                    "boom https://user:sekret999@example.com/?api_key=abc12345")
            return {"url": url, "title": "T", "content": "good body"}

        with patch.object(hm, "extract_url", side_effect=fake):
            out = provider.extract(["https://bad.example.com/x", "https://example.com/ok"])
        self.assertEqual(len(out), 2)
        self.assertIn("error", out[0])
        self.assertNotIn("sekret999", str(out[0]))
        self.assertNotIn("abc12345", str(out[0]))
        self.assertEqual(out[1]["content"], "good body")

    def test_extract_none_returns_empty_list(self):
        self.assertEqual(MarkWebSearchProvider().extract(None), [])

    def test_search_non_dict_result_is_clean_failure(self):
        with patch.object(se, "fused_search", return_value="weird"):
            result = MarkWebSearchProvider().search("python guide", limit=1)
        self.assertFalse(result["success"])
        self.assertIn("invalid", result["error"].lower())


if __name__ == "__main__":
    unittest.main()
