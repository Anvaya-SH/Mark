"""Mark sovereign parallel multi-engine fusion search (zero API keys).

Fans a query out concurrently to public zero-key sources (Bing RSS,
Wikipedia, Hacker News Algolia, GitHub, arXiv, Stack Exchange, and the
keyless MCP ring), URL-canonicalizes and deduplicates hits, fuses them with
weighted Reciprocal Rank Fusion, reranks with BM25-like term coverage /
exact-phrase / title / domain-authority signals, and enforces hard
operators (``site:``, ``intitle:``, ``-term``, ``filetype:``). A per-source
circuit breaker sidelines throttled engines (HTTP 429/5xx/timeouts) for
180s so one sick source never stalls the others. Overall deadline ~5.5s,
per-source timeout ~4.5s.
"""

from __future__ import annotations

import concurrent.futures
import json
import logging
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field
from urllib.parse import parse_qsl, quote, urlencode, urljoin, urlparse, urlunparse

from plugins.web._common import search_fail, search_ok
from plugins.web.mark_search.html_markdown import EXTRACT_DEADLINE_SECONDS, parse_arxiv_atom

logger = logging.getLogger(__name__)

OVERALL_DEADLINE_SECONDS = 5.5
PER_SOURCE_TIMEOUT_SECONDS = 4.5
CIRCUIT_COOLDOWN_SECONDS = 180.0
RRF_K = 60
# Hard streamed cap for every source response (JSON/XML/RSS): abort as soon
# as the cap is exceeded instead of buffering an unbounded body.
MAX_RESPONSE_BYTES = 2 * 1024 * 1024


class _ResponseTooLarge(Exception):
    pass


def _create_safe_client(**kwargs):
    """SSRF-safe client factory seam (connect-time pinned resolution).
    Mirrors utils.url_safety.create_ssrf_safe_client; tests patch this."""
    from utils.url_safety import create_ssrf_safe_client
    return create_ssrf_safe_client(**kwargs)


def _redact_text(text, max_len: int = 300) -> str:
    redacted = re.sub(r"https?://[^\s\"'<>]+", "<redacted-url>", str(text or ""))
    redacted = re.sub(
        r"(?i)\b(api[-_]?key|access[-_]?token|token|secret|password)\b\s*[:=]\s*[^\s,;\"']+",
        r"\1=REDACTED", redacted)
    return redacted[:max_len]

SOURCE_WEIGHTS = {
    "bing": 1.0, "wikipedia": 0.9, "hackernews": 0.8, "github": 1.0,
    "arxiv": 1.0, "stackexchange": 0.9,
    "keyless-exa": 0.55, "keyless-parallel": 0.55,
    "keyless-firecrawl": 0.55, "keyless-keenable": 0.55,
}
_KEYLESS_VENDORS = ("exa", "parallel", "firecrawl", "keenable")

_DOMAIN_AUTHORITY = {
    "github.com": 0.10, "wikipedia.org": 0.10, "arxiv.org": 0.10,
    "developer.mozilla.org": 0.10, "python.org": 0.08, "stackoverflow.com": 0.08,
}


def is_interrupted() -> bool:
    try:
        from tools.context import is_interrupted as _live
        return bool(_live())
    except Exception:
        return False


# --------------------------------------------------------------------------
# Query parsing + intent classification
# --------------------------------------------------------------------------
@dataclass
class ParsedQuery:
    raw: str
    plain: str = ""
    terms: list = field(default_factory=list)
    phrases: list = field(default_factory=list)
    site: str = ""
    filetype: str = ""
    intitle_terms: list = field(default_factory=list)
    intitle_phrases: list = field(default_factory=list)
    exclude_terms: list = field(default_factory=list)
    exclude_phrases: list = field(default_factory=list)
    intent: str = "general"


def _tokens(text: str) -> list:
    return re.findall(r"[a-z0-9]+", (text or "").lower())


def classify_intent(query) -> str:
    """Intent label for a query string or a ParsedQuery."""
    if isinstance(query, ParsedQuery):
        parsed = query
        raw = parsed.raw
        plain = (parsed.plain + " " + " ".join(parsed.phrases)).lower()
        site = parsed.site
    else:
        raw = str(query or "")
        plain = raw.lower()
        match = re.search(r"site:([\w.\-]+)", plain)
        site = match.group(1) if match else ""
    text = plain
    if "arxiv" in plain or site == "arxiv.org" or site.endswith(".arxiv.org"):
        return "paper/academic"
    if site == "github.com" or site.endswith(".github.com") or re.search(
            r"\b(github|repos?|repository|repositories|library|libraries|framework|"
            r"npm package|pip package|open[- ]source|sdk)\b", text):
        return "code/repo"
    if re.search(r"\b(paper|papers|preprint|research|journal|thesis|arxiv|"
                 r"machine learning|deep learning|neural network|study|studies|"
                 r"scientific|science)\b", text) or re.search(r"\bml\b", text):
        return "paper/academic"
    if re.search(r"\b(error|exception|traceback|stackoverflow|stack overflow|debug|debugger|"
                r"bug|bugs|fix|broken|crashes?|fails?|failure)\b", text) \
            or re.search(r"\b[A-Za-z_][\w]*(?:Error|Exception)\b", raw) \
            or "not working" in text or "how to fix" in text:
        return "qa/debug"
    if re.search(r"\b(news|latest|today|breaking|announcement|release|released|"
                r"hacker news)\b", text):
        return "tech/news"
    if re.search(r"\b(wikipedia|documentation|docs|reference|manual|mdn|api docs)\b", text):
        return "reference"
    return "general"


def parse_query(query: str) -> ParsedQuery:
    raw = str(query or "")
    working = raw
    phrases: list[str] = []
    intitle_phrases: list[str] = []

    def _grab_intitle_phrase(match):
        phrase = match.group(1).strip()
        if phrase:
            intitle_phrases.append(phrase)
        return " "

    # Quoted operators first: stripping generic quotes before this point would
    # turn -"phrase" into a positive phrase and lose site:/filetype: values.
    working = re.sub(r'\bintitle:"([^"]+)"', _grab_intitle_phrase, working, flags=re.IGNORECASE)

    exclude_phrases: list[str] = []

    def _grab_exclude_phrase(match):
        phrase = match.group(1).strip()
        if phrase:
            exclude_phrases.append(phrase)
        return " "

    working = re.sub(r'(?<!\S)-"([^"]+)"', _grab_exclude_phrase, working)

    site = ""
    match = re.search(r"\bsite:\"?([\w.\-]+)\"?", working, re.IGNORECASE)
    if match:
        site = match.group(1).lower().removeprefix("www.")
        working = working[:match.start()] + " " + working[match.end():]
    filetype = ""
    match = re.search(r"\bfiletype:\"?([\w]+)\"?", working, re.IGNORECASE)
    if match:
        filetype = match.group(1).lower().lstrip(".")
        working = working[:match.start()] + " " + working[match.end():]
    intitle_terms: list[str] = []
    if not intitle_phrases:
        match = re.search(r"\bintitle:([\w\s]+?)(?=\s+(?:site:|filetype:|-)|$)", working, re.IGNORECASE)
        if match:
            intitle_terms = _tokens(match.group(1))
            working = working[:match.start()] + " " + working[match.end():]

    def _grab_phrase(match):
        phrase = match.group(1).strip()
        if phrase:
            phrases.append(phrase)
        return " "

    working = re.sub(r'"([^"]+)"', _grab_phrase, working)
    exclude_terms: list[str] = []
    for match in re.finditer(r"(?<!\S)-([A-Za-z0-9_.\-]+)", working):
        exclude_terms.append(match.group(1).lower())
    working = re.sub(r"(?<!\S)-[A-Za-z0-9_.\-]+", " ", working)
    plain = re.sub(r"\s+", " ", working).strip()
    terms: list[str] = []
    _seen_tokens: set = set()
    for token in _tokens(plain) + _tokens(" ".join(phrases)):
        if token not in _seen_tokens:
            _seen_tokens.add(token)
            terms.append(token)
    parsed = ParsedQuery(
        raw=raw, plain=plain, terms=terms, phrases=phrases, site=site,
        filetype=filetype, intitle_terms=intitle_terms,
        intitle_phrases=intitle_phrases, exclude_terms=exclude_terms,
        exclude_phrases=exclude_phrases)
    parsed.intent = classify_intent(parsed)
    return parsed


# --------------------------------------------------------------------------
# URL canonicalization
# --------------------------------------------------------------------------
_TRACKING_PARAMS = {"fbclid", "gclid", "mc_cid", "mc_eid", "ref", "ref_src", "spm", "igshid"}


_MAX_URL_LENGTH = 8192
_SCHEME_LIKE_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")
_HOST_PORT_RE = re.compile(r"^[A-Za-z0-9.-]+:\d+(?:[/?#]|$)")


def canonicalize_url(url: str) -> str:
    """Canonical https URL for dedupe, or "" for unusable/non-http(s) input.

    Never raises on untrusted URLs: overlong input, non-http(s) schemes
    (javascript:/file:/data:/... must not be laundered into https listings),
    missing hosts, invalid ports and backslash-in-authority parser tricks
    are all rejected. Userinfo is dropped by rebuilding from the hostname.
    """
    try:
        text = str(url or "").strip()
    except Exception:
        return ""
    if not text or len(text) > _MAX_URL_LENGTH:
        return ""
    if text.startswith("//"):
        text = "https:" + text
    elif "://" in text:
        if text.split("://", 1)[0].strip().lower() not in ("http", "https"):
            return ""
    else:
        if _SCHEME_LIKE_RE.match(text) and not _HOST_PORT_RE.match(text):
            return ""
        text = "https://" + text
    authority = text.split("://", 1)[1].split("/")[0].split("?")[0].split("#")[0]
    if "\\" in authority:
        return ""
    try:
        parsed = urlparse(text)
        host = (parsed.hostname or "").lower().rstrip(".")
        if not host or re.search(r"[\s\\]", host):
            return ""
        if host.startswith("www."):
            host = host[4:]
            if not host:
                return ""
        try:
            port = parsed.port
        except ValueError:
            return ""
        netloc = f"[{host}]" if ":" in host else host
        if port and port not in (80, 443):
            netloc = f"{netloc}:{port}"
        path = parsed.path or ""
        if path not in ("", "/"):
            path = path.rstrip("/")
        else:
            path = ""
        kept = [(k, v) for k, v in parse_qsl(parsed.query, keep_blank_values=True)
                if not (k.lower().startswith("utm_") or k.lower().startswith("mc_")
                        or k.lower() in _TRACKING_PARAMS)]
        kept.sort(key=lambda kv: (kv[0], kv[1]))
        query = urlencode(kept)
        return urlunparse(("https", netloc, path, "", query, ""))
    except Exception:
        return ""


canonical_url = canonicalize_url


# --------------------------------------------------------------------------
# Per-source circuit breaker (180s cooldown on 429 / 5xx / timeouts)
# --------------------------------------------------------------------------
_breaker_lock = threading.Lock()
_BREAKER_OPEN_UNTIL: dict[str, float] = {}


def _breaker_is_open(name: str, now: float = None) -> bool:
    current = time.time() if now is None else now
    with _breaker_lock:
        until = _BREAKER_OPEN_UNTIL.get(name)
        if not until:
            return False
        if until > current:
            return True
        _BREAKER_OPEN_UNTIL.pop(name, None)
        return False


def _status_code_of(exc):
    status = getattr(exc, "status", None) or getattr(exc, "status_code", None)
    response = getattr(exc, "response", None)
    if status is None and response is not None:
        status = getattr(response, "status_code", None)
    if isinstance(status, str) and status.strip().isdigit():
        return int(status.strip())
    if isinstance(status, int) and not isinstance(status, bool):
        return status
    return None


def _should_trip(exc) -> bool:
    if exc is None:
        return False
    if isinstance(exc, (int, float)) and not isinstance(exc, bool):
        code = int(exc)
        return code == 429 or 500 <= code <= 599
    status = _status_code_of(exc)
    if status is not None:
        return status == 429 or 500 <= status <= 599
    name = type(exc).__name__.lower()
    message = str(exc).lower()
    if ("toolarge" in name.replace("_", "") or "byte cap" in message
            or "response too large" in message or "response exceeded" in message):
        return True
    if "timeout" in name or "timed out" in message or "timeout" in message:
        return True
    return bool(re.search(r"\b(429|5\d\d)\b", message))


def _breaker_record_failure(name: str, exc=None) -> bool:
    if not _should_trip(exc):
        return False
    with _breaker_lock:
        _BREAKER_OPEN_UNTIL[name] = time.time() + CIRCUIT_COOLDOWN_SECONDS
    logger.debug("mark_search circuit breaker opened for %s (180s)", name)
    return True


def _breaker_record_success(name: str) -> None:
    with _breaker_lock:
        _BREAKER_OPEN_UNTIL.pop(name, None)


def reset_circuit_breakers() -> None:
    with _breaker_lock:
        _BREAKER_OPEN_UNTIL.clear()


class _SourceHTTPError(Exception):
    def __init__(self, status: int, message: str = ""):
        super().__init__(message or f"HTTP {status}")
        self.status = status


def _raise_for_status(response) -> None:
    try:
        status = int(getattr(response, "status_code", 200))
    except (TypeError, ValueError):
        return
    if status >= 400:
        raise _SourceHTTPError(status, f"HTTP {status}")


_REDIRECT_STATUSES = frozenset((301, 302, 303, 307, 308))
_MAX_REDIRECTS = 5


def _response_header_value(response, name: str) -> str:
    headers = getattr(response, "headers", None) or {}
    try:
        value = headers.get(name) or headers.get(name.lower()) or ""
        if not value and hasattr(headers, "items"):
            wanted = name.lower()
            for key, item in dict(headers).items():
                if str(key).lower() == wanted:
                    value = item
                    break
    except Exception:
        return ""
    return "" if value is None else str(value)


def _declared_length_too_large(response, max_bytes: int) -> bool:
    # Only for unencoded bodies: a compressed Content-Length is wire size,
    # and the streamed cap below is the authority for decoded bytes.
    encoding = _response_header_value(response, "content-encoding").lower().strip()
    if encoding not in ("", "identity"):
        return False
    try:
        return int(_response_header_value(response, "content-length").strip()) > max_bytes
    except (TypeError, ValueError):
        return False


def _get_bytes(url, params=None, headers=None, timeout=PER_SOURCE_TIMEOUT_SECONDS,
               max_bytes: int = MAX_RESPONSE_BYTES) -> bytes:
    """Streamed GET through the SSRF-safe client with a hard size cap.

    *timeout* bounds the whole fetch (all hops + body), not just each socket
    operation, so a slow-drip source cannot hold a pool thread indefinitely.
    Redirects are followed manually (one fresh pinned client per hop, so
    connect-time SSRF validation applies to every hop) for at most
    _MAX_REDIRECTS hops and only to http(s) targets.
    """
    try:
        timeout_value = float(timeout) if timeout is not None else None
    except (TypeError, ValueError):
        timeout_value = None
    enforce_timeout = timeout_value if timeout_value and timeout_value > 0 else None
    try:
        max_bytes = max(int(max_bytes), 0)
    except (TypeError, ValueError):
        max_bytes = MAX_RESPONSE_BYTES
    started = time.monotonic()
    current = str(url)
    current_params = params
    for hop in range(_MAX_REDIRECTS + 1):
        if enforce_timeout is not None and time.monotonic() - started > enforce_timeout:
            raise TimeoutError(f"source timed out after {enforce_timeout:g} seconds")
        with _create_safe_client(timeout=timeout_value, follow_redirects=False) as client:
            with client.stream("GET", current, params=current_params,
                               headers=headers or _default_headers()) as response:
                try:
                    status = int(getattr(response, "status_code", 200))
                except (TypeError, ValueError):
                    status = 200
                if status in _REDIRECT_STATUSES:
                    location = _response_header_value(response, "location").strip()
                    if not location:
                        raise _SourceHTTPError(status, f"HTTP {status} redirect without Location from search source")
                    if hop >= _MAX_REDIRECTS:
                        raise _SourceHTTPError(status, f"HTTP {status} too many redirects from search source")
                    next_url = urljoin(current, location)
                    target = urlparse(next_url)
                    if target.scheme.lower() not in ("http", "https") or not target.hostname:
                        raise RuntimeError("refusing non-http(s) redirect from search source")
                    current = next_url
                    current_params = None
                    continue
                _raise_for_status(response)
                if _declared_length_too_large(response, max_bytes):
                    raise _ResponseTooLarge(f"source response exceeded {max_bytes}-byte cap")
                chunks: list[bytes] = []
                total = 0
                for chunk in response.iter_bytes():
                    if enforce_timeout is not None and time.monotonic() - started > enforce_timeout:
                        raise TimeoutError(f"source timed out after {enforce_timeout:g} seconds")
                    if not chunk:
                        continue
                    if isinstance(chunk, str):
                        chunk = chunk.encode("utf-8", errors="replace")
                    total += len(chunk)
                    if total > max_bytes:
                        raise _ResponseTooLarge(f"source response exceeded {max_bytes}-byte cap")
                    chunks.append(chunk)
                return b"".join(chunks)
    raise RuntimeError("too many redirects from search source")


def _get_json(url, params=None, headers=None, timeout=PER_SOURCE_TIMEOUT_SECONDS,
              max_bytes: int = MAX_RESPONSE_BYTES):
    return json.loads(_get_bytes(url, params=params, headers=headers,
                                 timeout=timeout, max_bytes=max_bytes).decode("utf-8", errors="replace"))


def _get_text(url, params=None, headers=None, timeout=PER_SOURCE_TIMEOUT_SECONDS,
              max_bytes: int = MAX_RESPONSE_BYTES) -> str:
    return _get_bytes(url, params=params, headers=headers,
                      timeout=timeout, max_bytes=max_bytes).decode("utf-8", errors="replace")


def _default_headers(extra=None):
    headers = {"User-Agent": "Mozilla/5.0 (compatible; MarkWebSearch/1.0)",
               "Accept-Language": "en-US,en;q=0.9"}
    if extra:
        headers.update(extra)
    return headers


def _strip_html(text: str) -> str:
    cleaned = re.sub(r"<[^>]+>", " ", text or "")
    import html as _html_mod
    return re.sub(r"\s+", " ", _html_mod.unescape(cleaned)).strip()


def _xml_fromstring(xml_text):
    """Fail closed: defusedxml only — never the stdlib parser on remote XML.
    Callers treat the raised RuntimeError as that source being unavailable."""
    try:
        from defusedxml.ElementTree import fromstring as _safe
    except Exception as exc:
        raise RuntimeError("defusedxml unavailable; refusing unsafe XML parse") from exc
    return _safe(xml_text.encode("utf-8") if isinstance(xml_text, str) else xml_text)


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _child_text(entry, name: str) -> str:
    for child in entry:
        if _local(child.tag) == name:
            return "".join(child.itertext()) if hasattr(child, "itertext") else (child.text or "")
    return ""


def _hit(source, rank, url, title, description=""):
    return {"source": source, "rank": rank, "url": url or "",
            "title": (title or "").strip(), "description": (description or "").strip()}


# --------------------------------------------------------------------------
# Zero-key source fetchers (each returns [_hit, ...])
# --------------------------------------------------------------------------
def _fetch_bing(parsed: ParsedQuery, limit: int, timeout: float):
    xml_text = _get_text("https://www.bing.com/search",
                         params={"q": parsed.raw, "format": "rss", "count": str(limit)},
                         headers=_default_headers({"Accept": "application/rss+xml"}), timeout=timeout)
    return parse_bing_rss(xml_text, limit)


def parse_bing_rss(xml_text: str, limit: int = 20) -> list:
    root = _xml_fromstring(xml_text)
    hits = []
    for entry in root.iter():
        if _local(entry.tag) != "item":
            continue
        link = _child_text(entry, "link").strip()
        if not link:
            continue
        hits.append(_hit("bing", len(hits) + 1, link,
                         _strip_html(_child_text(entry, "title")),
                         _strip_html(_child_text(entry, "description"))))
        if len(hits) >= limit:
            break
    return hits


def _fetch_wikipedia(parsed: ParsedQuery, limit: int, timeout: float):
    data = _get_json("https://en.wikipedia.org/w/api.php", params={
        "action": "query", "list": "search", "srsearch": parsed.plain or parsed.raw,
        "srlimit": str(limit), "format": "json"}, timeout=timeout)
    rows = (((data or {}).get("query") or {}).get("search") or [])
    if not isinstance(rows, (list, tuple)):
        rows = []
    hits = []
    for row in rows[:limit]:
        if not isinstance(row, dict):
            continue
        title = str(row.get("title") or "")
        if not title:
            continue
        url = "https://en.wikipedia.org/wiki/" + quote(title.replace(" ", "_"), safe="()_/:-")
        hits.append(_hit("wikipedia", len(hits) + 1, url, title,
                         _strip_html(str(row.get("snippet") or ""))))
    return hits


def _fetch_hackernews(parsed: ParsedQuery, limit: int, timeout: float):
    data = _get_json("https://hn.algolia.com/api/v1/search", params={
        "query": parsed.plain or parsed.raw, "hitsPerPage": str(limit)}, timeout=timeout)
    rows = (data or {}).get("hits") or []
    if not isinstance(rows, (list, tuple)):
        rows = []
    hits = []
    for row in rows[:limit]:
        if not isinstance(row, dict):
            continue
        url = str(row.get("url") or "")
        if not url and row.get("objectID"):
            url = f"https://news.ycombinator.com/item?id={row['objectID']}"
        title = str(row.get("title") or row.get("story_title") or "")
        snippet = str(row.get("story_text") or row.get("comment_text") or "")
        hits.append(_hit("hackernews", len(hits) + 1, url, title, _strip_html(snippet)))
    return [h for h in hits if h["url"]]


def _fetch_github(parsed: ParsedQuery, limit: int, timeout: float):
    data = _get_json("https://api.github.com/search/repositories", params={
        "q": parsed.plain or parsed.raw, "per_page": str(limit), "sort": "stars", "order": "desc"},
        headers=_default_headers({"Accept": "application/vnd.github+json"}), timeout=timeout)
    rows = (data or {}).get("items") or []
    if not isinstance(rows, (list, tuple)):
        rows = []
    hits = []
    for row in rows[:limit]:
        if not isinstance(row, dict):
            continue
        url = str(row.get("html_url") or "")
        if not url:
            continue
        description = str(row.get("description") or "")
        if row.get("stargazers_count") is not None:
            description = f"{description} ★ {row['stargazers_count']}".strip()
        hits.append(_hit("github", len(hits) + 1, url, str(row.get("full_name") or ""), description))
    return hits


def _fetch_arxiv(parsed: ParsedQuery, limit: int, timeout: float):
    terms = parsed.terms or _tokens(parsed.plain or parsed.raw)
    search_query = "+AND+".join(f"all:{t}" for t in terms) or f"all:{quote(parsed.raw)}"
    xml_text = _get_text("https://export.arxiv.org/api/query", params={
        "search_query": search_query, "start": "0", "max_results": str(limit)}, timeout=timeout)
    hits = []
    for entry in parse_arxiv_atom(xml_text)[:limit]:
        url = (entry.get("id") or "").replace("http://", "https://", 1)
        if "/pdf/" in url:
            url = url.replace("/pdf/", "/abs/")
        if not url:
            continue
        hits.append(_hit("arxiv", len(hits) + 1, url, entry.get("title") or "", entry.get("summary") or ""))
    return hits


def _fetch_stackexchange(parsed: ParsedQuery, limit: int, timeout: float):
    data = _get_json("https://api.stackexchange.com/2.3/search/advanced", params={
        "site": "stackoverflow", "q": parsed.plain or parsed.raw,
        "pagesize": str(limit), "sort": "relevance", "order": "desc"}, timeout=timeout)
    rows = (data or {}).get("items") or []
    if not isinstance(rows, (list, tuple)):
        rows = []
    hits = []
    for row in rows[:limit]:
        if not isinstance(row, dict):
            continue
        url = str(row.get("link") or "")
        if not url:
            continue
        description = str(row.get("excerpt") or row.get("body_snippet") or "")
        tags = row.get("tags") or []
        if not isinstance(tags, (list, tuple)):
            tags = []
        if tags and not description:
            description = " ".join(str(t) for t in tags)
        hits.append(_hit("stackexchange", len(hits) + 1, url,
                         _strip_html(str(row.get("title") or "")), _strip_html(description)))
    return hits


def _call_keyless_searcher(searcher, query: str, limit: int, timeout: float):
    """Run a keyless searcher under the per-source timeout (searchers take
    no timeout argument, so a hung vendor would otherwise hold its pool
    thread past the overall deadline and never trip the breaker)."""
    try:
        eff_timeout = float(timeout) if timeout is not None else None
    except (TypeError, ValueError):
        eff_timeout = None
    if not eff_timeout or eff_timeout <= 0 or eff_timeout == float("inf"):
        return searcher(query, limit)
    executor = ThreadPoolExecutor(max_workers=1)
    future = executor.submit(searcher, query, limit)
    try:
        return future.result(timeout=eff_timeout)
    except (TimeoutError, concurrent.futures.TimeoutError) as exc:
        raise TimeoutError(f"keyless search timed out after {eff_timeout:g} seconds") from exc
    finally:
        executor.shutdown(wait=False, cancel_futures=True)


def _fetch_keyless_vendor(vendor: str, parsed: ParsedQuery, limit: int, timeout: float):
    from plugins.web import keyless_mcp
    searcher = (keyless_mcp._KEYLESS_SEARCHERS or {}).get(vendor) \
        or getattr(keyless_mcp, f"{vendor}_search_keyless", None)
    if searcher is None:
        raise RuntimeError(f"keyless vendor {vendor} unavailable")
    result = _call_keyless_searcher(searcher, parsed.raw, limit, timeout)
    if not isinstance(result, dict) or not result.get("success"):
        message = str((result or {}).get("error", "keyless search failed")) if isinstance(result, dict) else "keyless search failed"
        raise RuntimeError(message)
    data = result.get("data")
    rows = data.get("web") if isinstance(data, dict) else []
    if isinstance(rows, dict):
        rows = [rows]
    if not isinstance(rows, (list, tuple)):
        rows = []
    hits = []
    for row in rows[:limit]:
        if isinstance(row, dict) and isinstance(row.get("url"), str) and row["url"].strip():
            hits.append(_hit(f"keyless-{vendor}", len(hits) + 1, str(row["url"]),
                             str(row.get("title") or ""), str(row.get("description") or "")))
    return hits


_FETCHERS = {
    "bing": lambda p, n, t: _fetch_bing(p, n, t),
    "wikipedia": lambda p, n, t: _fetch_wikipedia(p, n, t),
    "hackernews": lambda p, n, t: _fetch_hackernews(p, n, t),
    "github": lambda p, n, t: _fetch_github(p, n, t),
    "arxiv": lambda p, n, t: _fetch_arxiv(p, n, t),
    "stackexchange": lambda p, n, t: _fetch_stackexchange(p, n, t),
}


def _fetch_source(name: str, parsed: ParsedQuery, limit: int, timeout: float):
    if name.startswith("keyless-"):
        return _fetch_keyless_vendor(name[len("keyless-"):], parsed, limit, timeout)
    fetcher = _FETCHERS[name]
    return fetcher(parsed, limit, timeout)


def _planned_sources(parsed: ParsedQuery) -> list:
    sources = ["bing", "wikipedia", "hackernews"]
    site = parsed.site or ""
    if parsed.intent == "code/repo" or site == "github.com" or site.endswith(".github.com"):
        sources.append("github")
    if parsed.intent == "paper/academic":
        sources.append("arxiv")
    if parsed.intent == "qa/debug":
        sources.append("stackexchange")
    try:
        from plugins.web.keyless_mcp import keyless_enabled, provider_tier
        if keyless_enabled():
            for vendor in _KEYLESS_VENDORS:
                if provider_tier(vendor) != "paid":
                    sources.append(f"keyless-{vendor}")
    except Exception as exc:
        logger.debug("mark_search keyless ring unavailable: %s", _redact_text(str(exc), 200))
    return sources


def planned_sources(parsed: ParsedQuery) -> list:
    return _planned_sources(parsed)


# --------------------------------------------------------------------------
# Hard operator filters + RRF fusion + reranking
# --------------------------------------------------------------------------
def _passes_filters(hit: dict, parsed: ParsedQuery) -> bool:
    url = hit.get("url") or ""
    if not isinstance(url, str):
        return False
    parsed_url = urlparse(url)
    host = (parsed_url.hostname or "").lower()
    title = str(hit.get("title") or "").lower()
    haystack = f"{title} {str(hit.get('description') or '').lower()} {url.lower()}"
    if parsed.site:
        site = parsed.site.lower()
        if not (host == site or host.endswith("." + site)):
            return False
    if parsed.filetype:
        path = parsed_url.path.lower()
        if not path.endswith("." + parsed.filetype.lower()):
            return False
    for term in parsed.intitle_terms:
        if term not in title:
            return False
    for phrase in parsed.intitle_phrases:
        if phrase.lower() not in title:
            return False
    for term in parsed.exclude_terms:
        if term.lower() in haystack:
            return False
    for phrase in parsed.exclude_phrases:
        if phrase.lower() in haystack:
            return False
    return True


def _authority_bonus(url: str) -> float:
    host = (urlparse(url).hostname or "").lower()
    for domain, bonus in _DOMAIN_AUTHORITY.items():
        if host == domain or host.endswith("." + domain):
            return bonus
    if host.startswith("docs."):
        return 0.08
    return 0.0


def _source_weight(source: str, parsed: ParsedQuery) -> float:
    weight = SOURCE_WEIGHTS.get(source, 0.5)
    if source == "github" and parsed.intent == "code/repo":
        weight *= 1.35
    elif source == "arxiv" and parsed.intent == "paper/academic":
        weight *= 1.3
    elif source == "stackexchange" and parsed.intent == "qa/debug":
        weight *= 1.25
    return weight


def _safe_rank(value, fallback: int) -> int:
    if isinstance(value, bool):
        return fallback
    try:
        rank = int(value)
    except (TypeError, ValueError, OverflowError):
        try:
            rank = int(float(value))
        except (TypeError, ValueError, OverflowError):
            return fallback
    return rank if rank >= 1 else fallback


def fuse_results(per_source: dict, parsed: ParsedQuery, limit: int = 5) -> list:
    try:
        limit = int(limit)
    except (TypeError, ValueError, OverflowError):
        limit = 5
    limit = max(limit, 0)
    if not isinstance(per_source, dict):
        return []
    merged: dict[str, dict] = {}
    for source, hits in per_source.items():
        if not isinstance(hits, (list, tuple)):
            continue
        for index, hit in enumerate(hits):
            if not isinstance(hit, dict):
                continue
            raw_url = hit.get("url")
            if not isinstance(raw_url, str) or not raw_url.strip():
                continue
            if not _passes_filters(hit, parsed):
                continue
            rank = _safe_rank(hit.get("rank"), index + 1)
            canonical = canonicalize_url(raw_url)
            if not canonical:
                continue
            entry = merged.get(canonical)
            if entry is None:
                entry = merged[canonical] = {
                    "url": canonical, "title": str(hit.get("title") or ""),
                    "description": str(hit.get("description") or ""),
                    "sources": set(), "rrf": 0.0, "best_rank": rank,
                    "source_ranks": {},
                }
            # One RRF contribution per source (its best rank for this URL):
            # duplicate variants from one engine must not masquerade as
            # multi-engine consensus.
            source_name = str(source)
            source_ranks = entry["source_ranks"]
            if source_name not in source_ranks or rank < source_ranks[source_name]:
                source_ranks[source_name] = rank
            entry["sources"].add(source_name)
            entry["best_rank"] = min(entry["best_rank"], rank)
            if len(str(hit.get("title") or "")) > len(entry["title"]):
                entry["title"] = str(hit.get("title") or "")
            if len(str(hit.get("description") or "")) > len(entry["description"]):
                entry["description"] = str(hit.get("description") or "")
    for entry in merged.values():
        entry["rrf"] = sum(
            _source_weight(src, parsed) / (RRF_K + rank)
            for src, rank in entry["source_ranks"].items())
    term_tokens = list(dict.fromkeys(
        token for term in (parsed.terms or []) for token in _tokens(str(term))))
    scored = []
    for entry in merged.values():
        title_l = entry["title"].lower()
        text_l = f"{title_l} {entry['description'].lower()}"
        if term_tokens:
            # Token coverage, not substring: query term "ai" must not be
            # credited for the unrelated word "said".
            title_token_set = set(_tokens(entry["title"]))
            text_token_set = set(_tokens(f"{entry['title']} {entry['description']}"))
            coverage = sum(1 for t in term_tokens if t in text_token_set) / len(term_tokens)
            title_coverage = sum(1 for t in term_tokens if t in title_token_set) / len(term_tokens)
        else:
            coverage = title_coverage = 0.0
        phrase_bonus = 1.0 if any(isinstance(p, str) and p.strip() and p.lower() in text_l
                                  for p in (parsed.phrases or [])) else 0.0
        authority = _authority_bonus(entry["url"])
        score = entry["rrf"] * (1.0 + 0.35 * coverage + 0.25 * title_coverage
                                + 0.20 * phrase_bonus + authority) \
            + 0.0001 * authority
        scored.append((score, entry))
    scored.sort(key=lambda pair: (-pair[0], -len(pair[1]["sources"]), pair[1]["best_rank"], pair[1]["url"]))
    rows = []
    for position, (_score, entry) in enumerate(scored[:max(limit, 0)], start=1):
        rows.append({
            "url": entry["url"],
            "title": entry["title"] or entry["url"],
            "description": entry["description"],
            "position": position,
            "sources": sorted(entry["sources"]),
            "snippet": entry["description"],
        })
    return rows


rank_results = fuse_results
reciprocal_rank_fusion = fuse_results


def _enrich_top(rows: list, top_n: int = 3) -> list:
    try:
        top_n = int(top_n)
    except (TypeError, ValueError):
        top_n = 3
    if not rows or top_n < 1:
        return rows
    try:
        from plugins.web.mark_search.html_markdown import extract_url
    except Exception as exc:
        logger.debug("mark_search content enrichment unavailable: %s", _redact_text(str(exc), 200))
        return rows
    targets = rows[:top_n]

    def _one(row):
        try:
            # Same overall per-URL extract deadline as web_extract, threaded
            # through adapters; the 8s is only the per-fetch timeout.
            entry = extract_url(row["url"], timeout=8.0,
                                deadline=time.monotonic() + EXTRACT_DEADLINE_SECONDS)
        except Exception:
            return row
        content = (entry.get("content") or "").strip()
        if content:
            row = dict(row)
            row["content"] = content[:2000]
            if len((row.get("description") or "").strip()) < 80:
                row["description"] = content[:300]
                row["snippet"] = row["description"]
        return row

    with ThreadPoolExecutor(max_workers=min(top_n, 3)) as pool:
        enriched = list(pool.map(_one, targets))
    return enriched + rows[top_n:]


# --------------------------------------------------------------------------
# Fused search entry point
# --------------------------------------------------------------------------
def _source_error_summary(exc) -> str:
    status = _status_code_of(exc)
    if status is not None:
        return f"HTTP {status}"
    return _redact_text(str(exc), 80).strip() or type(exc).__name__


def fused_search(query: str, limit: int = 5, include_content: bool = False) -> dict:
    if is_interrupted():
        return search_fail("Interrupted")
    if not isinstance(query, str) or not query.strip():
        return search_fail("Mark Web Search needs a non-empty query.")
    try:
        limit = min(max(int(limit), 1), 100)
    except (TypeError, ValueError):
        limit = 5
    parsed = parse_query(query)
    fetch_limit = min(20, max(limit * 3, 10))
    planned_all = _planned_sources(parsed)
    breaker_open = [s for s in planned_all if _breaker_is_open(s)]
    planned = [s for s in planned_all if s not in breaker_open]
    per_source: dict[str, list] = {}
    source_errors: dict[str, str] = {}
    succeeded: list[str] = []
    if planned:
        executor = ThreadPoolExecutor(max_workers=min(12, len(planned)))
        future_to_source = {}
        accounted: set = set()
        try:
            for source in planned:
                future = executor.submit(_fetch_source, source, parsed, fetch_limit,
                                         PER_SOURCE_TIMEOUT_SECONDS)
                future_to_source[future] = source
            try:
                for future in as_completed(future_to_source, timeout=OVERALL_DEADLINE_SECONDS):
                    source = future_to_source[future]
                    accounted.add(source)
                    try:
                        results = future.result()
                    except Exception as exc:
                        source_errors[source] = _source_error_summary(exc)
                        _breaker_record_failure(source, exc)
                        logger.debug("mark_search source %s failed: %s", source, _redact_text(str(exc), 200))
                        continue
                    _breaker_record_success(source)
                    succeeded.append(source)
                    per_source[source] = results or []
            except TimeoutError:
                logger.debug("mark_search overall deadline reached; using completed sources")
                for future, source in future_to_source.items():
                    if source in accounted:
                        continue
                    accounted.add(source)
                    if future.done() and not future.cancelled():
                        try:
                            per_source[source] = future.result() or []
                            _breaker_record_success(source)
                            succeeded.append(source)
                        except Exception as exc:
                            source_errors[source] = _source_error_summary(exc)
                            _breaker_record_failure(source, exc)
                    else:
                        # Still running past the overall deadline is a
                        # timeout: sideline it so the next query does not
                        # pay for the same hung engine again.
                        source_errors[source] = f"timed out after {OVERALL_DEADLINE_SECONDS:g}s overall deadline"
                        _breaker_record_failure(source, TimeoutError(source_errors[source]))
        finally:
            try:
                executor.shutdown(wait=False, cancel_futures=True)
            except TypeError:  # very old Python fallback
                executor.shutdown(wait=False)
    if is_interrupted():
        return search_fail("Interrupted")
    rows = fuse_results(per_source, parsed, limit)
    if not rows:
        if not planned_all:
            return search_fail("Mark Web Search found no results (no sources were available).")
        if not planned:
            return search_fail(
                "Mark Web Search temporarily unavailable: every planned engine is "
                f"circuit-broken after recent failures ({', '.join(breaker_open)}); "
                "none was tried. Retry later.")
        if not succeeded:
            details = "; ".join(
                f"{source}: {source_errors.get(source, 'failed')}" for source in planned)
            skipped = (f" Skipped as circuit-broken: {', '.join(breaker_open)}."
                       if breaker_open else "")
            return search_fail(
                f"Mark Web Search failed: every engine was unavailable ({details}). "
                "Engine outage, not an empty result set - retry later."
                f"{skipped}")
        failures = ", ".join(planned)
        return search_fail(f"Mark Web Search found no results (sources tried: {failures}).")
    if include_content and not is_interrupted():
        rows = _enrich_top(rows, top_n=3)
    return search_ok(rows)


mark_search = fused_search
search = fused_search