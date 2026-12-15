"""Isolated tests for Mark's sovereign zero-key web search + extraction.

No live network: every HTTP call is a mocked SSRF-safe client stream (or a patched
fetcher/extractor). Run:
  env -i PATH="$PATH" HOME=$(mktemp -d) MARK_DB_PATH=:memory: \
    backend/.venv/bin/python -m unittest discover -s tests -p 'mark_web_search_test.py'
"""

import asyncio
import json
import sys
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

import httpx  # noqa: E402
from plugins.web._common import is_origin_http_error, search_ok  # noqa: E402
from plugins.web.mark_search import html_markdown as hm  # noqa: E402
from plugins.web.mark_search import search_engine as se  # noqa: E402
from plugins.web.mark_search.provider import MarkWebSearchProvider  # noqa: E402


class FakeResponse:
    def __init__(self, text="", json_data=None, status_code=200, headers=None, content=None):
        if json_data is not None and content is None and not text:
            text = json.dumps(json_data)
            headers = headers or {"Content-Type": "application/json; charset=utf-8"}
        self.text = text
        self._json_data = json_data
        self.status_code = status_code
        self.headers = headers or {"Content-Type": "text/html; charset=utf-8"}
        self.content = content if content is not None else text.encode("utf-8")

    def json(self):
        return self._json_data


class FakeStreamResponse:
    """Streamed-response stand-in: iter_bytes yields resp.chunks if provided,
    else the body in slices — mirroring the SSRF-safe client.stream seam."""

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
    """Replacement for _create_safe_client: records factory kwargs per call."""
    calls = []

    def _factory(**kwargs):
        calls.append(kwargs)
        return FakeClient(handler, **kwargs)

    _factory.calls = calls
    return _factory

def safety_ok(testcase):
    """Patch hm safety gates to allow; restore via addCleanup."""
    for patcher in (
        patch.object(hm, "is_safe_url", lambda url: True),
        patch.object(hm, "check_website_access", lambda url: None),
    ):
        patcher.start()
        testcase.addCleanup(patcher.stop)


def router(mapping):
    """httpx.get side_effect routing by URL substring -> FakeResponse."""
    def _get(url, **kwargs):
        for needle, response in mapping.items():
            if needle in str(url):
                return response(url, **kwargs) if callable(response) else response
        raise AssertionError(f"unexpected URL fetched: {url}")
    return _get


class CanonicalizationAndFusionTests(unittest.TestCase):
    def setUp(self):
        se.reset_circuit_breakers()

    def tearDown(self):
        se.reset_circuit_breakers()

    def test_canonicalize_strips_tracking_params_and_normalizes(self):
        self.assertEqual(
            se.canonicalize_url("http://www.Example.com/path/?utm_source=x&fbclid=1&gclid=2&mc_cid=3&ref=hn&keep=1#frag"),
            "https://example.com/path?keep=1")
        self.assertEqual(se.canonicalize_url("https://example.com/a/"), "https://example.com/a")
        self.assertEqual(se.canonicalize_url("http://example.com/a"), "https://example.com/a")

    def test_consensus_url_outranks_single_engine_seo(self):
        parsed = se.parse_query("python guide")
        per_source = {
            "bing": [
                {"url": "https://spam.example.com/a", "title": "python guide", "description": "python guide", "rank": 1},
                {"url": "https://good.example.com/docs?utm_source=ad", "title": "python guide", "description": "python guide", "rank": 2},
            ],
            "wikipedia": [
                {"url": "http://www.good.example.com/docs/", "title": "python guide", "description": "python guide", "rank": 1},
            ],
        }
        rows = se.fuse_results(per_source, parsed, limit=5)
        self.assertEqual(len(rows), 2)  # utm/http/www/trailing-slash variants deduplicated
        self.assertEqual(rows[0]["url"], "https://good.example.com/docs")
        self.assertEqual(rows[0]["position"], 1)
        self.assertEqual(sorted(rows[0]["sources"]), ["bing", "wikipedia"])
        self.assertEqual(rows[1]["url"], "https://spam.example.com/a")

    def test_operator_enforcement(self):
        parsed = se.parse_query('guide site:example.com -spam filetype:pdf intitle:guide')
        keep = {"url": "https://example.com/guide.pdf", "title": "guide", "description": "guide", "rank": 1}
        fails = [
            {"url": "https://other.com/guide.pdf", "title": "guide", "description": "guide", "rank": 1},
            {"url": "https://example.com/guide.pdf", "title": "other", "description": "guide", "rank": 1},
            {"url": "https://example.com/guide.pdf", "title": "guide", "description": "spam offer", "rank": 1},
            {"url": "https://example.com/guide.html", "title": "guide", "description": "guide", "rank": 1},
        ]
        rows = se.fuse_results({"bing": [keep] + fails}, parsed, limit=10)
        self.assertEqual([r["url"] for r in rows], ["https://example.com/guide.pdf"])

    def test_parse_operators_and_intent(self):
        parsed = se.parse_query('python http2 site:github.com -spam "exact phrase" filetype:md intitle:guide')
        self.assertEqual(parsed.site, "github.com")
        self.assertEqual(parsed.filetype, "md")
        self.assertEqual(parsed.intitle_terms, ["guide"])
        self.assertEqual(parsed.exclude_terms, ["spam"])
        self.assertIn("exact phrase", parsed.phrases)
        self.assertEqual(parsed.intent, "code/repo")
        self.assertEqual(se.classify_intent("arxiv paper transformer"), "paper/academic")
        self.assertEqual(se.classify_intent("TypeError how to fix this bug"), "qa/debug")
        self.assertEqual(se.classify_intent("weather today in lisbon"), "tech/news")
        self.assertEqual(se.classify_intent("python documentation"), "reference")
        self.assertEqual(se.classify_intent("best coffee beans"), "general")

    def test_circuit_breaker_trips_on_429_and_timeout_and_clears_on_success(self):
        self.assertTrue(se._breaker_record_failure("bing", se._SourceHTTPError(429)))
        self.assertTrue(se._breaker_is_open("bing"))
        se._breaker_record_success("bing")
        self.assertFalse(se._breaker_is_open("bing"))
        self.assertTrue(se._breaker_record_failure("wikipedia", httpx.TimeoutException("timed out")))
        self.assertTrue(se._breaker_is_open("wikipedia"))
        self.assertFalse(se._breaker_record_failure("hackernews", ValueError("parse boom")))
        self.assertFalse(se._breaker_is_open("hackernews"))

    def test_fused_search_survives_failing_engine(self):
        def fake_get(url, **kwargs):
            if "bing.com" in str(url):
                raise httpx.TimeoutException("timed out")
            if "wikipedia.org" in str(url):
                return FakeResponse(json_data={"query": {"search": [
                    {"title": "Python guide", "snippet": "A <span>guide</span> to python."}]}})
            if "hn.algolia.com" in str(url):
                return FakeResponse(json_data={"hits": [
                    {"title": "Python guide HN", "url": "https://news.example.com/1", "story_text": "hn text"}]})
            raise AssertionError(f"unexpected URL {url}")

        with patch.object(se, "_create_safe_client", client_factory(fake_get)), \
             patch("plugins.web.keyless_mcp.keyless_enabled", return_value=False):
            result = se.fused_search("python guide", limit=5)
        self.assertTrue(result["success"], result)
        urls = [r["url"] for r in result["data"]["web"]]
        self.assertIn("https://en.wikipedia.org/wiki/Python_guide", urls)
        self.assertTrue(se._breaker_is_open("bing"))

    def test_fused_search_include_content_enriches_top3_only(self):
        def fake_fetch(source, parsed, limit, timeout):
            if source == "bing":
                return [se._hit("bing", i + 1, f"https://example.com/p{i}", f"title {i}", "desc")
                        for i in range(4)]
            return []
        long_content = "# Extracted\n\n" + ("word " * 60)
        with patch.object(se, "_fetch_source", side_effect=fake_fetch), \
             patch("plugins.web.keyless_mcp.keyless_enabled", return_value=False), \
             patch.object(hm, "extract_url", return_value={"content": long_content, "title": "t"}) as _m:
            result = se.fused_search("python guide", limit=4, include_content=True)
        self.assertTrue(result["success"], result)
        rows = result["data"]["web"]
        self.assertTrue(all("content" in r for r in rows[:3]))
        self.assertNotIn("content", rows[3])

    def test_fused_search_interrupted(self):
        with patch.object(se, "is_interrupted", return_value=True):
            result = se.fused_search("python guide")
        self.assertFalse(result["success"])
        self.assertEqual(result["error"], "Interrupted")

    def test_keyless_vendor_fetch_hits_and_planned_sources(self):
        import plugins.web.keyless_mcp as km
        payload = search_ok([{"url": "https://k.example.com/1", "title": "K", "description": "d", "position": 1}])
        with patch.object(km, "exa_search_keyless", return_value=payload):
            hits = se._fetch_keyless_vendor("exa", se.parse_query("python guide"), 5, 1.0)
        self.assertEqual(len(hits), 1)
        self.assertEqual(hits[0]["source"], "keyless-exa")
        with patch("plugins.web.keyless_mcp.keyless_enabled", return_value=True), \
             patch("plugins.web.keyless_mcp.provider_tier", return_value="auto"):
            planned = se._planned_sources(se.parse_query("python guide"))
        self.assertIn("keyless-exa", planned)
        with patch("plugins.web.keyless_mcp.keyless_enabled", return_value=True), \
             patch("plugins.web.keyless_mcp.provider_tier", side_effect=lambda v: "paid" if v == "exa" else "auto"):
            planned = se._planned_sources(se.parse_query("python guide"))
        self.assertNotIn("keyless-exa", planned)


class HtmlToMarkdownTests(unittest.TestCase):
    def test_headings_code_table_lists_links_images(self):
        page = """<html><head><title>T</title></head><body><main><article>
        <h1>Main Head</h1><h2>Sub Head</h2>
        <p>Hello <strong>bold</strong> and <em>italic</em> and <code>code()</code>.</p>
        <pre><code class="language-python">print(1)\nx = 2</code></pre>
        <table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>
        <ul><li>first</li><li>second</li></ul>
        <ol><li>one</li><li>two</li></ol>
        <blockquote><p>quoted text</p></blockquote>
        <p><a href="/next">next page</a> <img src="/img.png" alt="diagram"></p>
        </article></main></body></html>"""
        md = hm.html_to_markdown(page, "https://example.com/page")
        self.assertIn("# Main Head", md)
        self.assertIn("## Sub Head", md)
        self.assertIn("**bold**", md)
        self.assertIn("*italic*", md)
        self.assertIn("`code()`", md)
        self.assertIn("```python\nprint(1)\nx = 2\n```", md)
        self.assertIn("| A | B |", md)
        self.assertIn("| 1 | 2 |", md)
        self.assertIn("- first", md)
        self.assertIn("1. one", md)
        self.assertIn("> quoted text", md)
        self.assertIn("[next page](https://example.com/next)", md)
        self.assertIn("![diagram](https://example.com/img.png)", md)

    def test_boilerplate_nav_cookie_and_hidden_stripped(self):
        page = """<html><body>
        <nav>NAVSECRET links</nav><header><nav>HEADERSECRET</nav></header>
        <main><article><h1>Real Title</h1><p>""" + ("Real body text. " * 20) + """</p></article></main>
        <aside>ASIDESECRET</aside><footer>FOOTERSECRET</footer>
        <form><p>FORMSECRET</p></form>
        <div class="cookie-banner">COOKIESECRET accept all</div>
        <div aria-hidden="true">ARIASECRET</div>
        <div hidden>HIDDENSECRET</div>
        <div style="display:none">DISPLAYSECRET</div>
        <script>var x = "SCRIPTSECRET";</script><style>.x{color:red}</style>
        </body></html>"""
        md = hm.html_to_markdown(page, "https://example.com/")
        for secret in ("NAVSECRET", "HEADERSECRET", "ASIDESECRET", "FOOTERSECRET",
                       "FORMSECRET", "COOKIESECRET", "ARIASECRET", "HIDDENSECRET",
                       "DISPLAYSECRET", "SCRIPTSECRET"):
            self.assertNotIn(secret, md)
        self.assertIn("Real body text.", md)

    def test_json_ld_fallback_when_body_thin(self):
        body = " ".join(["jsonldbodyword"] * 30)
        page = f"""<html><head><title>Thin</title>
        <script type="application/ld+json">{{"@type":"Article","headline":"LD Head",
        "datePublished":"2026-01-02","articleBody":"{body}"}}</script></head>
        <body><main><p>tiny</p></main></body></html>"""
        result = hm.extract_from_html(page, "https://example.com/a")
        self.assertIn("jsonldbodyword", result["content"])
        self.assertEqual(result["metadata"]["datePublished"], "2026-01-02")

    def test_next_data_fallback_when_body_thin(self):
        body = " ".join(["nextdataword"] * 30)
        page = f"""<html><head><title>Shell</title>
        <script id="__NEXT_DATA__" type="application/json">{{"props":{{"pageProps":{{"body":"{body}"}}}}}}</script></head>
        <body><div id="__next">loading</div></body></html>"""
        result = hm.extract_from_html(page, "https://example.com/a")
        self.assertIn("nextdataword", result["content"])


class DomainAdapterTests(unittest.TestCase):
    def setUp(self):
        safety_ok(self)

    def _extract(self, url, mapping, **patch_kwargs):
        with patch.object(hm, "_create_safe_client", client_factory(router(mapping))), \
             patch.multiple(hm, **patch_kwargs) if patch_kwargs else _NoPatch():
            return hm.extract_url(url)

    def test_github_repo_readme_and_stars(self):
        entry = self._extract("https://github.com/octo/widget", {
            "api.github.com/repos/octo/widget": FakeResponse(json_data={
                "full_name": "octo/widget", "description": "A widget toolkit",
                "stargazers_count": 42, "forks_count": 3, "language": "Python",
                "default_branch": "main", "homepage": "https://widget.example.com"}),
            "raw.githubusercontent.com/octo/widget/main/README.md":
                FakeResponse(text="# Widget\n\nReadme body here."),
        })
        self.assertEqual(entry["title"], "octo/widget")
        self.assertIn("★ 42", entry["content"])
        self.assertIn("Readme body here.", entry["content"])
        self.assertNotIn("error", entry)

    def test_github_blob_raw_code(self):
        entry = self._extract("https://github.com/octo/widget/blob/main/src/tool.py", {
            "raw.githubusercontent.com/octo/widget/main/src/tool.py":
                FakeResponse(text="print('hi')\n"),
        })
        self.assertIn("```python\nprint('hi')\n```", entry["content"])

    def test_github_issue_and_comments(self):
        entry = self._extract("https://github.com/octo/widget/issues/7", {
            "issues/7/comments": FakeResponse(json_data=[
                {"user": {"login": "helper"}, "body": "Try restarting."}]),
            "api.github.com/repos/octo/widget/issues/7": FakeResponse(json_data={
                "title": "Crash on start", "state": "open", "comments": 1,
                "user": {"login": "octo"}, "body": "It crashes immediately.",
                "comments_url": "https://api.github.com/repos/octo/widget/issues/7/comments"}),
        })
        self.assertEqual(entry["title"], "Crash on start")
        self.assertIn("It crashes immediately.", entry["content"])
        self.assertIn("@helper", entry["content"])

    def test_wikipedia_extract(self):
        entry = self._extract("https://en.wikipedia.org/wiki/Python", {
            "wikipedia.org/w/api.php": FakeResponse(json_data={"query": {"pages": [
                {"title": "Python", "extract": "First paragraph about python.\n\nSecond paragraph here."}]}}),
        })
        self.assertEqual(entry["title"], "Python")
        self.assertIn("# Python", entry["content"])
        self.assertIn("Second paragraph here.", entry["content"])

    def test_arxiv_abs_atom(self):
        atom = """<?xml version="1.0" encoding="UTF-8"?>
        <feed xmlns="http://www.w3.org/2005/Atom">
          <entry><id>http://arxiv.org/abs/1706.03762v5</id>
          <title>Attention Is All You Need</title>
          <summary>We propose a new architecture.</summary>
          <published>2017-06-12T00:00:00Z</published>
          <author><name>Ashish Vaswani</name></author></entry></feed>"""
        entry = self._extract("https://arxiv.org/abs/1706.03762", {
            "export.arxiv.org/api/query": FakeResponse(text=atom),
        })
        self.assertEqual(entry["title"], "Attention Is All You Need")
        self.assertIn("We propose a new architecture.", entry["content"])
        self.assertIn("Ashish Vaswani", entry["content"])

    def test_arxiv_pdf_via_anydoc(self):
        entry = self._extract("https://arxiv.org/pdf/1706.03762", {
            "arxiv.org/pdf/1706.03762": FakeResponse(
                content=b"%PDF-fake", headers={"Content-Type": "application/pdf"}),
        }, _pdf_bytes_to_markdown=lambda data: "# Attention Paper\n\nPDF body text.")
        self.assertIn("PDF body text.", entry["content"])

    def test_hackernews_item_and_comments(self):
        def fake_get(url, **kwargs):
            if "/item/8863.json" in str(url):
                return FakeResponse(json_data={
                    "title": "My YC app", "url": "https://example.com/app", "by": "dhouston",
                    "score": 12, "kids": [101]})
            if "/item/101.json" in str(url):
                return FakeResponse(json_data={
                    "type": "comment", "by": "commenter", "text": "<p>Great <b>app</b></p>", "kids": []})
            raise AssertionError(url)
        with patch.object(hm, "_create_safe_client", client_factory(fake_get)):
            entry = hm.extract_url("https://news.ycombinator.com/item?id=8863")
        self.assertEqual(entry["title"], "My YC app")
        self.assertIn("@commenter", entry["content"])
        self.assertIn("Great app", entry["content"])

    def test_reddit_json_post_and_nested_comments(self):
        payload = [
            {"data": {"children": [{"data": {
                "title": "Ask Mark", "subreddit": "python", "author": "op",
                "score": 9, "selftext": "What do you think?"}}]}},
            {"data": {"children": [{"kind": "t1", "data": {
                "body": "Top comment", "author": "ann",
                "replies": {"data": {"children": [{"kind": "t1", "data": {
                    "body": "Nested reply", "author": "bob", "replies": ""}}]}}}}]}},
        ]
        entry = self._extract("https://www.reddit.com/r/python/comments/abc/ask_mark/", {
            ".json": FakeResponse(json_data=payload),
        })
        self.assertEqual(entry["title"], "Ask Mark")
        self.assertIn("What do you think?", entry["content"])
        self.assertIn("Nested reply", entry["content"])

    def test_youtube_transcript_and_metadata(self):
        entry = self._extract("https://www.youtube.com/watch?v=abc123XYZ_-", {
            "youtube.com/oembed": FakeResponse(json_data={
                "title": "Cool Talk", "author_name": "Speaker One"}),
        }, _youtube_transcript_text=lambda vid, deadline=None: " ".join(["transcriptword"] * 30))
        self.assertEqual(entry["title"], "Cool Talk")
        self.assertIn("transcriptword", entry["content"])
        self.assertIn("Speaker One", entry["content"])

    def test_generic_pdf_via_anydoc(self):
        entry = self._extract("https://example.com/paper.pdf", {
            "example.com/paper.pdf": FakeResponse(
                content=b"%PDF-fake", headers={"Content-Type": "application/pdf"}),
        }, _pdf_bytes_to_markdown=lambda data: "# PDF Title\n\nExtracted pdf body.")
        self.assertIn("Extracted pdf body.", entry["content"])
        self.assertNotIn("error", entry)


class _NoPatch:
    def __enter__(self):
        return None

    def __exit__(self, *a):
        return False


class ExtractSafetyAndFallbackTests(unittest.TestCase):
    def setUp(self):
        safety_ok(self)

    def test_markdown_content_negotiation_served_directly(self):
        seen = {}
        def fake_get(url, **kwargs):
            seen.update(kwargs)
            return FakeResponse(text="# Raw Markdown\n\nDirect md body.",
                                headers={"Content-Type": "text/markdown; charset=utf-8"})
        with patch.object(hm, "_create_safe_client", client_factory(fake_get)):
            entry = hm.extract_url("https://example.com/feed")
        self.assertIn("Direct md body.", entry["content"])
        self.assertTrue(seen["headers"]["Accept"].startswith("text/markdown"))

    def test_ssrf_blocked_url_never_fetched(self):
        with patch.object(hm, "is_safe_url", lambda url: False):
            mock_get = MagicMock(side_effect=AssertionError("must not fetch"))
            with patch.object(hm, "_create_safe_client", mock_get):
                entry = hm.extract_url("https://169.254.169.254/latest/meta-data/")
        self.assertIn("private or internal", entry["error"])
        mock_get.assert_not_called()

    def test_policy_blocked_url_never_fetched(self):
        blocked = {"host": "example.com", "rule": "example.com", "source": "config",
                   "message": "Blocked by website policy: 'example.com' matched rule 'example.com' from config"}
        with patch.object(hm, "check_website_access", lambda url: blocked):
            mock_get = MagicMock(side_effect=AssertionError("must not fetch"))
            with patch.object(hm, "_create_safe_client", mock_get):
                entry = hm.extract_url("https://example.com/page")
        self.assertIn("Blocked by website policy", entry["error"])
        self.assertEqual(entry["blocked_by_policy"]["host"], "example.com")

    def test_secret_url_blocked(self):
        mock_get = MagicMock(side_effect=AssertionError("must not fetch"))
        with patch.object(hm, "_create_safe_client", mock_get):
            entry = hm.extract_url("https://example.com/?api_key=sk-1234567890abcdef1234567890")
        self.assertIn("API key or token", entry["error"])
        mock_get.assert_not_called()

    def test_403_falls_back_to_keyless_preserving_origin_status(self):
        recovered = {"url": "https://example.com/page", "title": "Recovered",
                     "content": "recovered via keyless " * 10, "raw_content": "recovered via keyless " * 10,
                     "metadata": {"sourceURL": "https://example.com/page"}}
        with patch.object(hm, "_create_safe_client", client_factory(lambda url, **kw: FakeResponse(
                text="Forbidden", status_code=403))), \
             patch("plugins.web.keyless_mcp.keyless_enabled", return_value=True), \
             patch("plugins.web._common.keyless_extract", return_value=[recovered]):
            entry = hm.extract_url("https://example.com/page")
        self.assertIn("recovered via keyless", entry["content"])
        self.assertTrue(is_origin_http_error(entry.get("error", "")), entry)

    def test_empty_js_shell_falls_back_to_keyless(self):
        recovered = {"url": "https://example.com/app", "title": "App",
                     "content": "full app content from keyless " * 10,
                     "raw_content": "full app content from keyless " * 10, "metadata": {}}
        shell = "<html><body><div id='root'>loading</div></body></html>"
        with patch.object(hm, "_create_safe_client", client_factory(lambda url, **kw: FakeResponse(text=shell))), \
             patch("plugins.web.keyless_mcp.keyless_enabled", return_value=True), \
             patch("plugins.web._common.keyless_extract", return_value=[recovered]):
            entry = hm.extract_url("https://example.com/app")
        self.assertIn("full app content from keyless", entry["content"])


class ProviderAndToolWiringTests(unittest.TestCase):
    def setUp(self):
        se.reset_circuit_breakers()

    def tearDown(self):
        se.reset_circuit_breakers()

    def test_provider_identity_always_available(self):
        provider = MarkWebSearchProvider()
        self.assertEqual(provider.NAME, "mark")
        self.assertEqual(provider.DISPLAY_NAME, "Mark Web Search")
        self.assertTrue(provider.EXTRACT)
        self.assertTrue(provider.KEYLESS)
        self.assertTrue(provider.is_available())

    def test_plugin_registration_and_yaml(self):
        captured = []
        class Ctx:
            def register_web_search_provider(self, provider):
                captured.append(provider)
        from plugins.web.mark_search import register
        register(Ctx())
        self.assertEqual([p.name for p in captured], ["mark"])
        yaml_text = (Path(__file__).resolve().parents[1] / "backend/plugins/web/mark_search/plugin.yaml").read_text()
        for needle in ("name: web-mark", "version: 1.0.0", "kind: backend", "- mark"):
            self.assertIn(needle, yaml_text)

    def test_builtin_availability_and_registry_preference_order(self):
        import tools.web_tools as wt
        from agent import web_search_registry as registry
        self.assertTrue(wt._BUILTIN_AVAILABILITY["mark"]())
        self.assertLess(registry._LEGACY_PREFERENCE.index("tavily"),
                        registry._LEGACY_PREFERENCE.index("mark"))

    def test_schema_and_tool_names_unchanged_with_include_content(self):
        import tools.web_tools as wt
        self.assertEqual(wt.WEB_SEARCH_SCHEMA["name"], "web_search")
        self.assertEqual(wt.WEB_EXTRACT_SCHEMA["name"], "web_extract")
        prop = wt.WEB_SEARCH_SCHEMA["parameters"]["properties"]["include_content"]
        self.assertEqual(prop["type"], "boolean")
        self.assertFalse(prop["default"])

    def test_rescue_never_re_rescues_mark(self):
        from tools.web_tools_rescue import _rescue_eligible, _rescue_extract, _rescue_search
        provider = SimpleNamespace(name="mark")
        results = [{"url": "https://example.com/", "title": "", "content": "", "error": "boom"}]
        with patch("tools.web_tools_rescue._keyless_rescue_enabled", return_value=True):
            self.assertFalse(_rescue_eligible(provider))
        self.assertEqual(_rescue_search("mark", "boom", "q", 5),
                         {"success": False, "error": "boom"})
        self.assertEqual(_rescue_extract("mark", ["https://example.com/"], results), results)

    def test_web_search_tool_include_content_with_mark_backend(self):
        import tools.web_tools as wt
        wt._ensure_web_plugins_loaded()

        def fake_fetch(source, parsed, limit, timeout):
            if source == "bing":
                return [se._hit("bing", 1, "https://example.com/guide", "Guide", "short desc")]
            return []
        long_content = "# Guide\n\n" + ("enriched body text. " * 20)
        configured = lambda key="backend": "mark" if key == "backend" else ""  # noqa: E731
        with patch.object(wt, "_configured_backend", configured), \
             patch.object(se, "_fetch_source", side_effect=fake_fetch), \
             patch("plugins.web.keyless_mcp.keyless_enabled", return_value=False), \
             patch.object(hm, "extract_url", return_value={"content": long_content, "title": "Guide"}):
            raw = wt.web_search_tool("python guide", limit=1, include_content=True)
        payload = json.loads(raw)
        self.assertTrue(payload["success"], payload)
        row = payload["data"]["web"][0]
        self.assertIn("enriched body text.", row["content"])

    def test_web_extract_tool_with_mark_backend(self):
        import tools.web_tools as wt
        wt._ensure_web_plugins_loaded()
        url = "https://example.com/mark-extract-page"
        long_content = "# Extracted Page\n\n" + ("sovereign extraction body. " * 20)
        entry = {"url": url, "title": "Extracted Page", "content": long_content,
                 "raw_content": long_content, "metadata": {"sourceURL": url}}
        configured = lambda key="backend": "mark" if key == "backend" else ""  # noqa: E731
        with patch.object(wt, "_configured_backend", configured), \
             patch.object(wt, "async_is_safe_url", new=AsyncMock(return_value=True)), \
             patch.object(hm, "extract_url", return_value=entry):
            raw = asyncio.run(wt.web_extract_tool([url]))
        payload = json.loads(raw)
        self.assertIn("sovereign extraction body.", payload["results"][0]["content"])

    def test_registry_cleared_still_yields_mark_via_fallback(self):
        import tools.web_tools as wt
        from agent import web_search_registry as registry
        wt._ensure_web_plugins_loaded()
        before = {p.name: p for p in registry.list_providers()}
        self.assertIn('mark', before)
        try:
            registry._reset_for_tests()
            self.assertIsNone(registry.get_provider('mark'))
            # Stale-process case: discovery already ran and is cached, so the sweep
            # early-returns; only the direct fallback in _ensure_web_plugins_loaded
            # can re-register mark.
            with patch('hermes_cli.plugins._ensure_plugins_discovered', return_value=None), \
                 self.assertLogs('tools.web_tools', level='WARNING') as logs:
                wt._ensure_web_plugins_loaded()
            self.assertTrue(any('mark' in line for line in logs.output), logs.output)
            provider = registry.get_provider('mark')
            self.assertIsNotNone(provider)
            self.assertEqual(provider.name, 'mark')
            self.assertTrue(provider.is_available())
            self.assertTrue(provider.supports_search())
            self.assertTrue(provider.supports_extract())
            wt._ensure_web_plugins_loaded()
            self.assertIs(registry.get_provider('mark'), provider)
        finally:
            registry._reset_for_tests()
            for registered in before.values():
                registry.register_provider(registered)

    def test_strict_mark_config_search_succeeds_end_to_end(self):
        import tools.web_tools as wt
        from agent import web_search_registry as registry
        wt._ensure_web_plugins_loaded()

        def fake_fetch(source, parsed, limit, timeout):
            if source == 'bing':
                return [se._hit('bing', 1, 'https://example.com/guide', 'Guide', 'short desc')]
            return []
        long_content = '# Guide\n\n' + ('enriched body text. ' * 20)
        configured = lambda key='backend': 'mark'  # noqa: E731
        registry_config = lambda *path: 'mark' if path and path[-1].endswith('backend') else None  # noqa: E731
        with patch.object(wt, '_configured_backend', configured), \
             patch.object(registry, '_read_config_key', registry_config), \
             patch.object(se, '_fetch_source', side_effect=fake_fetch), \
             patch('plugins.web.keyless_mcp.keyless_enabled', return_value=False), \
             patch.object(hm, 'extract_url', return_value={'content': long_content, 'title': 'Guide'}):
            self.assertEqual(registry.get_active_search_provider().name, 'mark')
            self.assertEqual(wt._get_search_backend(), 'mark')
            raw = wt.web_search_tool('mark strict config guide', limit=1, include_content=True)
        payload = json.loads(raw)
        self.assertTrue(payload['success'], payload)
        self.assertNotIn('no registered web search provider', payload.get('error', ''))
        self.assertIn('enriched body text.', payload['data']['web'][0]['content'])

    def test_strict_mark_config_extract_succeeds_end_to_end(self):
        import tools.web_tools as wt
        from agent import web_search_registry as registry
        wt._ensure_web_plugins_loaded()
        url = 'https://example.com/mark-strict-extract-page'
        long_content = '# Extracted Page\n\n' + ('sovereign extraction body. ' * 20)
        entry = {'url': url, 'title': 'Extracted Page', 'content': long_content,
                 'raw_content': long_content, 'metadata': {'sourceURL': url}}
        configured = lambda key='backend': 'mark'  # noqa: E731
        registry_config = lambda *path: 'mark' if path and path[-1].endswith('backend') else None  # noqa: E731
        with patch.object(wt, '_configured_backend', configured), \
             patch.object(registry, '_read_config_key', registry_config), \
             patch.object(wt, 'async_is_safe_url', new=AsyncMock(return_value=True)), \
             patch.object(hm, 'extract_url', return_value=entry):
            self.assertEqual(registry.get_active_extract_provider().name, 'mark')
            self.assertEqual(wt._get_extract_backend(), 'mark')
            raw = asyncio.run(wt.web_extract_tool([url]))
        payload = json.loads(raw)
        self.assertNotIn('no registered web extract provider', payload.get('error', ''))
        self.assertIn('sovereign extraction body.', payload['results'][0]['content'])

    def test_plugin_manifest_parses_clean_and_discovery_registers_web_mark(self):
        import tools.web_tools as wt
        wt._ensure_web_plugins_loaded()
        from hermes_cli.plugins import get_plugin_manager
        loaded = get_plugin_manager()._plugins['web/mark_search']
        self.assertEqual(loaded.manifest.name, 'web-mark')
        self.assertEqual(loaded.manifest.kind, 'backend')
        self.assertTrue(loaded.enabled)
        self.assertIsNone(loaded.error)
        from hermes_cli.plugins_manifest import parse_manifest_file
        manifest_path = Path(__file__).resolve().parents[1] / 'backend/plugins/web/mark_search/plugin.yaml'
        with self.assertNoLogs('hermes_cli.plugins_manifest', level='WARNING'):
            manifest = parse_manifest_file(manifest_path, manifest_path.parent, 'bundled', 'web')
        self.assertIsNotNone(manifest)
        self.assertEqual((manifest.name, manifest.version, manifest.kind, manifest.key),
                         ('web-mark', '1.0.0', 'backend', 'web/mark_search'))
        yaml_text = manifest_path.read_text()
        self.assertIn('provides_web_providers:', yaml_text)
        self.assertIn('- mark', yaml_text)


class AuditFixTests(unittest.TestCase):
    """Regression tests for the independent security audit findings."""

    def setUp(self):
        safety_ok(self)
        se.reset_circuit_breakers()

    def tearDown(self):
        se.reset_circuit_breakers()

    def test_safe_client_used_per_redirect_hop(self):
        factory_calls = []
        def handler(url, **kwargs):
            factory_calls.append(str(url))
            if str(url).endswith("/start"):
                return FakeResponse(status_code=302, headers={
                    "Location": "/final", "Content-Type": "text/html"})
            return FakeResponse(text="<html><body><main><p>" + ("redirected body. " * 20) + "</p></main></body></html>")
        factory = client_factory(handler)
        with patch.object(hm, "_create_safe_client", factory):
            entry = hm.extract_url("https://example.com/start")
        self.assertIn("redirected body.", entry["content"])
        self.assertEqual(len(factory_calls), 2)
        self.assertTrue(factory.calls)
        self.assertTrue(all(c.get("follow_redirects") is False for c in factory.calls))

    def test_redirect_to_unsafe_url_blocked_before_connect(self):
        def handler(url, **kwargs):
            return FakeResponse(status_code=302, headers={
                "Location": "https://169.254.169.254/latest/", "Content-Type": "text/html"})
        fetched = []
        def recording(url, **kwargs):
            fetched.append(str(url))
            return handler(url, **kwargs)
        with patch.object(hm, "is_safe_url", lambda u: "169.254" not in u), \
             patch.object(hm, "_create_safe_client", client_factory(recording)):
            entry = hm.extract_url("https://example.com/start")
        self.assertEqual(len(fetched), 1)
        self.assertIn("private or internal", entry["error"])

    def test_streamed_oversized_body_aborts_without_draining(self):
        consumed = []
        def gen():
            for chunk in (b"x" * 60, b"y" * 60, b"z" * 60):
                consumed.append(chunk[:1])
                yield chunk
        resp = FakeResponse(content=b"")
        resp.chunks = gen()
        with patch.object(hm, "_create_safe_client",
                          client_factory(lambda url, **kw: resp)):
            with self.assertRaises(hm._ResponseTooLarge):
                hm._http_get("https://example.com/big", max_bytes=100)
        self.assertLessEqual(len(consumed), 2)  # aborted at cap, 3rd chunk never pulled

    def test_extract_oversized_returns_clean_error_entry(self):
        big = FakeResponse(text="x" * 5000)
        with patch.object(hm, "_create_safe_client", client_factory(lambda url, **kw: big)), \
             patch.object(hm, "MAX_HTML_BYTES", 100):
            entry = hm.extract_url("https://example.com/big")
        self.assertIn("too large", entry["error"].lower())

    def test_search_response_oversized_aborts(self):
        consumed = []
        def gen():
            for chunk in (b"a" * 8, b"b" * 8, b"c" * 8):
                consumed.append(1)
                yield chunk
        resp = FakeResponse(content=b"")
        resp.chunks = gen()
        with patch.object(se, "_create_safe_client", client_factory(lambda url, **kw: resp)):
            with self.assertRaises(se._ResponseTooLarge):
                se._get_text("https://en.wikipedia.org/w/api.php", max_bytes=10)
        self.assertLessEqual(len(consumed), 2)

    def test_search_uses_safe_client_factory(self):
        factory = client_factory(lambda url, **kw: FakeResponse(text="hello"))
        with patch.object(se, "_create_safe_client", factory):
            self.assertEqual(se._get_text("https://example.com/x"), "hello")
        self.assertTrue(factory.calls)
        self.assertFalse(factory.calls[0]["follow_redirects"])

    def test_github_invalid_segments_fail_closed_no_fetch(self):
        for url in ("https://github.com/%2e%2e/repo",
                    "https://github.com/a%2fb/repo",
                    "https://github.com/ok/%2e%2e"):
            factory = MagicMock(side_effect=AssertionError("must not fetch"))
            with patch.object(hm, "_create_safe_client", factory):
                entry = hm.extract_url(url)
            self.assertIn("invalid GitHub", entry["error"], url)
            factory.assert_not_called()

    def test_hn_invalid_id_fails_closed_no_fetch(self):
        for url in ("https://news.ycombinator.com/item?id=12a3",
                    "https://news.ycombinator.com/item?id=..%2f1"):
            factory = MagicMock(side_effect=AssertionError("must not fetch"))
            with patch.object(hm, "_create_safe_client", factory):
                entry = hm.extract_url(url)
            self.assertIn("invalid Hacker News", entry["error"], url)
            factory.assert_not_called()

    def test_github_comments_url_safety_checked(self):
        fetched = []
        def handler(url, **kwargs):
            fetched.append(str(url))
            return FakeResponse(json_data={
                "title": "Crash", "state": "open", "comments": 1,
                "user": {"login": "octo"}, "body": "It crashes.",
                "comments_url": "https://169.254.169.254/evil"})
        with patch.object(hm, "is_safe_url", lambda u: "169.254" not in u), \
             patch.object(hm, "_create_safe_client", client_factory(handler)):
            entry = hm.extract_url("https://github.com/octo/widget/issues/7")
        self.assertIn("It crashes.", entry["content"])
        self.assertFalse(any("169.254" in u for u in fetched))

    def test_extract_deadline_expired_no_fetch(self):
        factory = MagicMock(side_effect=AssertionError("must not fetch"))
        with patch.object(hm, "_create_safe_client", factory):
            entry = hm.extract_url("https://example.com/page", deadline=hm._monotonic() - 1)
        self.assertIn("timed out", entry["error"].lower())
        factory.assert_not_called()

    def test_hn_deadline_returns_partial_comments(self):
        def handler(url, **kwargs):
            if "/item/9001.json" in str(url):
                return FakeResponse(json_data={
                    "title": "Item", "by": "op", "score": 3, "kids": [101, 102]})
            if "/item/101.json" in str(url):
                return FakeResponse(json_data={
                    "type": "comment", "by": "first", "text": "first comment text", "kids": []})
            if "/item/102.json" in str(url):
                raise hm._DeadlineExceeded("deadline")
            raise AssertionError(url)
        with patch.object(hm, "_create_safe_client", client_factory(handler)):
            entry = hm.extract_url("https://news.ycombinator.com/item?id=9001")
        self.assertEqual(entry["title"], "Item")
        self.assertIn("first comment text", entry["content"])

    def test_defusedxml_missing_fails_closed(self):
        with patch.dict(sys.modules, {"defusedxml": None, "defusedxml.ElementTree": None}):
            with self.assertRaises(RuntimeError):
                hm.parse_arxiv_atom("<feed/>")
            with self.assertRaises(RuntimeError):
                se.parse_bing_rss("<rss/>")

    def test_defusedxml_missing_search_degrades_to_other_engines(self):
        rss = ("<rss><channel><item><title>Bing Hit</title>"
               "<link>https://bing.example.com/1</link><description>d</description>"
               "</item></channel></rss>")
        def handler(url, **kwargs):
            if "bing.com" in str(url):
                return FakeResponse(text=rss)
            if "wikipedia.org" in str(url):
                return FakeResponse(json_data={"query": {"search": [
                    {"title": "Wiki Hit", "snippet": "wiki text"}]}})
            raise AssertionError(url)
        with patch.dict(sys.modules, {"defusedxml": None, "defusedxml.ElementTree": None}), \
             patch.object(se, "_create_safe_client", client_factory(handler)), \
             patch("plugins.web.keyless_mcp.keyless_enabled", return_value=False):
            result = se.fused_search("python guide", limit=5)
        self.assertTrue(result["success"], result)
        urls = [r["url"] for r in result["data"]["web"]]
        self.assertIn("https://en.wikipedia.org/wiki/Wiki_Hit", urls)

    def test_deeply_nested_html_no_crash(self):
        page = ("<html><body><main>" + "<div>" * 500 +
                "<p>" + ("deep text. " * 30) + "</p>" + "</div>" * 500 +
                "</main></body></html>")
        result = hm.extract_from_html(page, "https://example.com/")
        self.assertIsInstance(result["content"], str)
        entry_md = hm.html_to_markdown(page, "https://example.com/")
        self.assertIsInstance(entry_md, str)

    def test_markdown_injection_escaped_and_schemes_allowlisted(self):
        page = """<html><body><main><article><h1>Links</h1><p>
        <a href="JaVaScRiPt:alert(1)">badjs</a>
        <a href="  javascript:alert(2)">badtwo</a>
        <a href="data:text/html;base64,PHNjcmlwdD4=">baddata</a>
        <a href="vbscript:msgbox(1)">badvb</a>
        <a href="https://example.com/a b(1)?x=1">click [here] `tick`</a>
        <img src="data:image/png;base64,AAAA" alt="evil]alt[">
        <img src="https://example.com/i.png" alt="a]b">
        <code>has `` double</code></p>
        <pre><code class="language-py`soon">line1
```
line2</code></pre>
        </article></main></body></html>"""
        md = hm.html_to_markdown(page, "https://example.com/page")
        lowered = md.lower()
        self.assertNotIn("javascript:", lowered)
        self.assertNotIn("data:", lowered)
        self.assertNotIn("vbscript:", lowered)
        self.assertIn("[click \\[here\\]", md)
        self.assertIn("%20", md)
        self.assertIn("%28", md)
        self.assertIn("a\\]b", md)
        self.assertIn("```has `` double```", md)
        self.assertIn("````pysoon", md)

    def test_secret_redaction_helpers(self):
        redacted = hm._redact_url("https://user:pw-secret-999@example.com/p?api_key=sekret999&x=1")
        self.assertNotIn("pw-secret-999", redacted)
        self.assertNotIn("sekret999", redacted)
        self.assertNotIn("user:", redacted)
        self.assertIn("REDACTED", redacted)
        text = hm._redact_text("failed for https://user:pw-secret-999@example.com/?token=abc12345 end")
        self.assertNotIn("pw-secret-999", text)
        self.assertNotIn("abc12345", text)

    def test_url_has_secret_fails_closed(self):
        self.assertTrue(hm._url_has_secret("not a url"))
        with patch("agent.redaction.url.url_carries_secret", side_effect=RuntimeError("boom")):
            self.assertTrue(hm._url_has_secret("https://example.com/page"))

    def test_secret_url_entry_never_echoes_secret(self):
        factory = MagicMock(side_effect=AssertionError("must not fetch"))
        with patch.object(hm, "_create_safe_client", factory):
            entry = hm.extract_url("https://example.com/?api_key=sk-1234567890abcdef1234567890")
        blob = json.dumps(entry)
        self.assertNotIn("sk-1234567890abcdef1234567890", blob)

    def test_provider_failure_messages_redacted(self):
        provider = MarkWebSearchProvider()
        with patch.object(se, "fused_search", side_effect=RuntimeError(
                "boom https://user:sekret999@example.com/?api_key=abc12345")):
            result = provider.search("python guide", limit=1)
        self.assertFalse(result["success"])
        self.assertNotIn("sekret999", result["error"])
        self.assertNotIn("abc12345", result["error"])

    def test_rescue_redacts_provider_errors(self):
        from tools.web_tools_rescue import _rescue_search
        with patch("plugins.web.keyless_mcp.search_with_failover", return_value={
                "success": False, "error": "ring failed https://user:ringsekret999@example.com/?token=ringtoken999"}):
            result = _rescue_search(
                "exa", "failed https://user:sekret999@example.com/?api_key=abc12345", "q", 5)
        self.assertFalse(result["success"])
        for secret in ("sekret999", "abc12345", "ringsekret999", "ringtoken999"):
            self.assertNotIn(secret, result["error"])

    def test_keyless_fallback_config_load_failure_fails_closed(self):
        from agent import web_search_registry as registry
        with patch("hermes_cli.config.load_config", side_effect=RuntimeError("boom")):
            self.assertFalse(registry._keyless_tier_enabled())
        with patch("hermes_cli.config.load_config", return_value=[]):
            self.assertFalse(registry._keyless_tier_enabled())
        with patch("hermes_cli.config.load_config", return_value={}):
            self.assertTrue(registry._keyless_tier_enabled())
        with patch("hermes_cli.config.load_config", return_value={"web": {}}):
            self.assertTrue(registry._keyless_tier_enabled())
        with patch("hermes_cli.config.load_config", return_value={"web": {"keyless_fallback": False}}):
            self.assertFalse(registry._keyless_tier_enabled())

class YouTubeDeadlineTests(unittest.TestCase):
    def setUp(self):
        safety_ok(self)

    def test_slow_transcript_times_out_within_budget(self):
        def slow_transcript(video_id, deadline=None):
            threading.Event().wait(3)  # library ignoring any deadline
            return "too late"
        deadline = hm._monotonic() + 0.3
        started = time.monotonic()
        with patch.object(hm, "_youtube_transcript_text", slow_transcript), \
             patch.object(hm, "_create_safe_client",
                          client_factory(lambda url, **kw: FakeResponse(json_data={"title": "T"}))):
            entry = hm.extract_url("https://www.youtube.com/watch?v=abc123XYZ_-", deadline=deadline)
        elapsed = time.monotonic() - started
        self.assertLess(elapsed, 2.0)
        self.assertIn("timed out", entry.get("error", "").lower())
        self.assertFalse(entry.get("content"))

    def test_expired_deadline_never_starts_transcript_fetch(self):
        calls = []
        def counting(video_id, deadline=None):
            calls.append(video_id)
            return "should not happen"
        with patch.object(hm, "_youtube_transcript_text", counting), \
             patch.object(hm, "_create_safe_client",
                          client_factory(lambda url, **kw: FakeResponse(json_data={"title": "T"}))):
            entry = hm.extract_url("https://www.youtube.com/watch?v=abc123XYZ_-",
                                   deadline=hm._monotonic() - 1)
        self.assertEqual(calls, [])
        self.assertIn("timed out", entry.get("error", "").lower())

    def test_transcript_within_budget_still_extracts(self):
        def fast_transcript(video_id, deadline=None):
            return " ".join(["quickword"] * 30)
        with patch.object(hm, "_youtube_transcript_text", fast_transcript), \
             patch.object(hm, "_create_safe_client",
                          client_factory(lambda url, **kw: FakeResponse(json_data={
                              "title": "Quick Talk", "author_name": "Speaker"}))):
            entry = hm.extract_url("https://www.youtube.com/watch?v=abc123XYZ_-",
                                   deadline=hm._monotonic() + 10)
        self.assertEqual(entry["title"], "Quick Talk")
        self.assertIn("quickword", entry["content"])

    def test_keyless_fallback_gate_fails_closed_on_config_error(self):
        with patch("hermes_cli.config.load_config", side_effect=RuntimeError("boom")):
            self.assertFalse(hm._keyless_fallback_allowed())
        with patch("hermes_cli.config.load_config", return_value={"web": {"keyless_fallback": False}}):
            self.assertFalse(hm._keyless_fallback_allowed())
        with patch("hermes_cli.config.load_config", return_value={}):
            self.assertTrue(hm._keyless_fallback_allowed())
if __name__ == "__main__":
    unittest.main()