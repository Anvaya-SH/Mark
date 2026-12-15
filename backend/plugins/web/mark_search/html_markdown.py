"""Sovereign local extraction: HTML -> clean GFM Markdown plus domain adapters.

Zero API keys. Pure-stdlib HTML parsing (``html.parser``), bounded fetches,
SSRF + website-policy gated on the initial URL and on every redirect, and a
keyless-ring fallback only when the origin refuses (403/429/503) or serves a
JS-only shell. No headless-browser / CAPTCHA bypass is ever attempted.
"""

from __future__ import annotations

import html as _html
import json
import logging
import re
import time
from html.parser import HTMLParser
from typing import Any, Callable, Optional
from urllib.parse import parse_qs, parse_qsl, quote, unquote, urlencode, urljoin, urlparse, urlunparse

from plugins.web._common import document, page_error, with_origin_status
from utils.url_safety import SSRFConnectionBlocked as _SSRFBlocked
from utils.url_safety import is_safe_url as _orig_is_safe_url
from tools.website_policy import check_website_access as _orig_check_website_access

logger = logging.getLogger(__name__)

# Resolved through globals()/live module attrs at call time so tests patching
# either this module or the source modules are both honored.
is_safe_url = _orig_is_safe_url
check_website_access = _orig_check_website_access

MAX_HTML_BYTES = 5 * 1024 * 1024
MAX_PDF_BYTES = 15 * 1024 * 1024
DEFAULT_TIMEOUT_SECONDS = 15
EMPTY_SHELL_CHARS = 120
# One overall budget per extract_url call, threaded through every adapter
# fetch so a slow adapter (many sequential API calls) cannot run unbounded.
EXTRACT_DEADLINE_SECONDS = 45.0
MAX_DOM_DEPTH = 100

_ACCEPT = "text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.8"


def _live_is_safe_url(url: str) -> bool:
    if globals().get("is_safe_url") is not _orig_is_safe_url:
        return bool(is_safe_url(url))
    from utils.url_safety import is_safe_url as live
    return bool(live(url))


def _live_check_website_access(url: str):
    if globals().get("check_website_access") is not _orig_check_website_access:
        return check_website_access(url)
    from tools.website_policy import check_website_access as live
    return live(url)


_SENSITIVE_PARAM_RE = re.compile(
    r"key|token|secret|password|passwd|auth|credential|signature|session", re.IGNORECASE)
_SECRET_ASSIGNMENT_RE = re.compile(
    r"(?i)\b(api[-_]?key|access[-_]?token|token|secret|password|passwd|authorization)\b\s*[:=]\s*[^\s,;\"']+")


def _redact_url(url: Any, max_len: int = 160) -> str:
    """URL safe to log/return in an error: userinfo stripped, sensitive query
    values replaced, length capped. Unparseable input is never echoed."""
    text = str(url or "")
    try:
        parsed = urlparse(text)
        host = parsed.hostname or ""
        if not host:
            return "<invalid-url>"
        netloc = host
        try:
            if parsed.port:
                netloc = f"{host}:{parsed.port}"
        except ValueError:
            pass
        pairs = [(k, "REDACTED" if _SENSITIVE_PARAM_RE.search(k) else v)
                 for k, v in parse_qsl(parsed.query, keep_blank_values=True)]
        rebuilt = urlunparse((parsed.scheme or "https", netloc, parsed.path or "",
                              "", urlencode(pairs), ""))
    except Exception:
        return "<invalid-url>"
    return rebuilt[:max_len]


def _redact_text(text: Any, max_len: int = 300) -> str:
    """Redact URLs and credential assignments embedded in free-text errors."""
    redacted = re.sub(r"https?://[^\s\"'<>]+", lambda m: _redact_url(m.group(0)), str(text or ""))
    redacted = _SECRET_ASSIGNMENT_RE.sub(lambda m: f"{m.group(1)}=REDACTED", redacted)
    return redacted[:max_len]


def _error_entry(url: str, message: str) -> dict:
    """page_error with the URL and message redacted (never echo secrets)."""
    return page_error(_redact_url(url), _redact_text(message))


def _url_has_secret(url: str) -> bool:
    """Fail CLOSED: detector errors and unparseable URLs count as secret-bearing."""
    try:
        parsed = urlparse(str(url or ""))
        if not parsed.scheme or not parsed.hostname:
            return True
    except Exception:
        return True
    try:
        from agent.redaction.url import url_carries_secret
        return bool(url_carries_secret(url))
    except Exception:
        return True


def _safety_error(url: str):
    """(message, blocked_dict|None) when *url* must not be fetched, else None."""
    if _url_has_secret(url):
        return ("Blocked: URL contains what appears to be an API key or token. "
                "Secrets must not be sent in URLs.", None)
    try:
        blocked = _live_check_website_access(url)
    except Exception as exc:
        return (f"Website policy check failed for {_redact_url(url)}: {_redact_text(str(exc), 160)}", None)
    if blocked:
        message = blocked.get("message") or f"Blocked by website policy: {blocked.get('host', _redact_url(url))}"
        return (_redact_text(message), blocked)
    try:
        if not _live_is_safe_url(url):
            return ("Blocked: URL targets a private or internal network address", None)
    except Exception as exc:
        return (f"Blocked: URL safety check failed: {_redact_text(str(exc), 160)}", None)
    return None


# --------------------------------------------------------------------------
# Minimal DOM over html.parser
# --------------------------------------------------------------------------
class _Node:
    __slots__ = ("tag", "attrs", "children")

    def __init__(self, tag: str, attrs: dict):
        self.tag = tag
        self.attrs = attrs
        self.children: list = []


_VOID_TAGS = {"area", "base", "br", "col", "embed", "hr", "img", "input",
              "link", "meta", "param", "source", "track", "wbr"}
_SKIP_TAGS = {"script", "style", "noscript", "svg", "nav", "footer", "aside",
              "form", "iframe", "object", "embed", "canvas", "video", "audio",
              "select", "textarea", "button"}
_BOILERPLATE_RE = re.compile(
    r"cookie|consent|banner|sidebar|popup|modal|newsletter|subscribe|"
    r"breadcrumb|social-share|sharing|advertisement|masthead|topbar|"
    r"site-header|site-footer|global-nav|nav-menu")
_INLINE_TAGS = {"a", "strong", "b", "em", "i", "code", "span", "small", "sub",
                "sup", "s", "del", "u", "abbr", "mark", "time", "br", "img",
                "font", "wbr"}


class _DomParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.root = _Node("[root]", {})
        self._stack = [self.root]

    def handle_starttag(self, tag, attrs):
        node = _Node(tag.lower(), {k.lower(): (v or "") for k, v in attrs})
        self._stack[-1].children.append(node)
        # Depth cap: beyond MAX_DOM_DEPTH the node stays a leaf so pathological
        # nesting can never make the recursive converters overflow the stack.
        if node.tag not in _VOID_TAGS and len(self._stack) <= MAX_DOM_DEPTH:
            self._stack.append(node)

    def handle_startendtag(self, tag, attrs):
        self._stack[-1].children.append(
            _Node(tag.lower(), {k.lower(): (v or "") for k, v in attrs}))

    def handle_endtag(self, tag):
        tag = tag.lower()
        for i in range(len(self._stack) - 1, 0, -1):
            if self._stack[i].tag == tag:
                del self._stack[i:]
                break

    def handle_data(self, data):
        if data:
            self._stack[-1].children.append(data)


def _parse(html_text: str) -> _Node:
    parser = _DomParser()
    try:
        parser.feed(html_text or "")
        parser.close()
    except Exception as exc:  # malformed HTML must never sink extraction
        logger.debug("html_markdown parse error: %s", _redact_text(str(exc), 200))
    return parser.root


def _walk(node: _Node):
    """Iterative preorder walk (no recursion limit on wide/shallow trees)."""
    stack = [node]
    while stack:
        current = stack.pop()
        yield current
        for child in reversed(current.children):
            if isinstance(child, _Node):
                stack.append(child)


def _is_boilerplate(node: _Node) -> bool:
    if node.tag in _SKIP_TAGS:
        return True
    if node.attrs.get("aria-hidden", "").strip().lower() == "true":
        return True
    if "hidden" in node.attrs:
        return True
    style = re.sub(r"\s+", "", node.attrs.get("style", "").lower())
    if "display:none" in style or "visibility:hidden" in style:
        return True
    ident = f"{node.attrs.get('class', '')} {node.attrs.get('id', '')}".lower()
    if _BOILERPLATE_RE.search(ident):
        return True
    role = node.attrs.get("role", "").strip().lower()
    if role in ("navigation", "banner", "contentinfo", "complementary", "search"):
        return True
    if node.tag == "header" and any(d.tag == "nav" for d in _walk(node)):
        return True
    return False


def _raw_text(node) -> str:
    if isinstance(node, str):
        return node
    parts: list[str] = []
    stack = [node]
    while stack:
        current = stack.pop()
        if isinstance(current, str):
            parts.append(current)
            continue
        for child in reversed(current.children):
            if isinstance(child, _Node) and _is_boilerplate(child):
                continue
            stack.append(child)
    return "".join(parts)


def _text_len(node, links_only: bool = False, _in_link: bool = False) -> int:
    if isinstance(node, str):
        return len(node) if (not links_only or _in_link) else 0
    total = 0
    child_in_link = _in_link or node.tag == "a"
    for child in node.children:
        if isinstance(child, _Node) and _is_boilerplate(child):
            continue
        total += _text_len(child, links_only, child_in_link)
    return total


def _collapse(text: str) -> str:
    return re.sub(r"\s+", " ", text or "").strip()


def _strip_html(text: str) -> str:
    return _collapse(_html.unescape(re.sub(r"<[^>]+>", " ", text or "")))


# --------------------------------------------------------------------------
# Metadata: title / meta / OpenGraph / JSON-LD / __NEXT_DATA__
# --------------------------------------------------------------------------
def _flatten_json_ld(value: Any):
    if isinstance(value, dict):
        yield value
        graph = value.get("@graph")
        if isinstance(graph, list):
            for item in graph:
                yield from _flatten_json_ld(item)
    elif isinstance(value, list):
        for item in value:
            yield from _flatten_json_ld(item)


def _collect_strings(value: Any, out: list, limit: int = 400):
    if len(out) >= limit:
        return
    if isinstance(value, str):
        out.append(value)
    elif isinstance(value, dict):
        for item in value.values():
            _collect_strings(item, out, limit)
    elif isinstance(value, list):
        for item in value:
            _collect_strings(item, out, limit)


def _extract_metadata(root: _Node) -> dict:
    meta: dict[str, Any] = {"title": "", "description": "", "json_ld": {}, "next_data_text": ""}
    json_ld_candidates: list[dict] = []
    for node in _walk(root):
        if node.tag == "title" and not meta["title"]:
            meta["title"] = _collapse(_raw_text(node))
        elif node.tag == "meta":
            name = (node.attrs.get("name") or node.attrs.get("property") or "").lower()
            content = node.attrs.get("content", "")
            if name == "description" and not meta["description"]:
                meta["description"] = content.strip()
            elif name == "og:description" and not meta["description"]:
                meta["description"] = content.strip()
            elif name == "og:title" and not meta["title"]:
                meta["title"] = content.strip()
        elif node.tag == "script":
            script_type = node.attrs.get("type", "").lower()
            if script_type == "application/ld+json":
                raw = _raw_text(node)
                # _raw_text skips boilerplate (script is one) — read children directly.
                raw = "".join(c for c in node.children if isinstance(c, str))
                try:
                    for candidate in _flatten_json_ld(json.loads(raw)):
                        json_ld_candidates.append(candidate)
                except Exception:
                    pass
            elif node.attrs.get("id") == "__NEXT_DATA__":
                raw = "".join(c for c in node.children if isinstance(c, str))
                try:
                    strings: list[str] = []
                    _collect_strings(json.loads(raw), strings)
                    long_texts = [s.strip() for s in strings if len(s.strip()) >= 40]
                    meta["next_data_text"] = _collapse(" ".join(long_texts))[:8000]
                except Exception:
                    pass
    for cand in json_ld_candidates:
        if cand.get("articleBody") or cand.get("headline"):
            picked = {
                "headline": str(cand.get("headline") or cand.get("name") or ""),
                "description": str(cand.get("description") or ""),
                "articleBody": str(cand.get("articleBody") or ""),
                "datePublished": str(cand.get("datePublished") or ""),
            }
            meta["json_ld"] = picked
            if not meta["title"]:
                meta["title"] = picked["headline"]
            if not meta["description"]:
                meta["description"] = picked["description"]
            break
    return meta


# --------------------------------------------------------------------------
# DOM -> GFM Markdown
# --------------------------------------------------------------------------
def _longest_backtick_run(text: str) -> int:
    return max((len(m.group(0)) for m in re.finditer(r"`+", text or "")), default=0)


def _fence_for(text: str, minimum: int = 3) -> str:
    """Backtick fence strictly longer than any run inside *text* (no breakout)."""
    return "`" * max(minimum, _longest_backtick_run(text) + 1)


def _inline_code_span(text: str) -> str:
    fence = "`" * (_longest_backtick_run(text) + 1)
    if text.startswith("`") or text.endswith("`"):
        return f"{fence} {text} {fence}"
    return f"{fence}{text}{fence}"


def _escape_link_text(text: str) -> str:
    return re.sub(r"([\\\[\]`])", r"\\\1", text or "")


def _allowed_link_url(raw: Any, base_url: str) -> Optional[str]:
    """Markdown-safe destination, or None: http/https, fragment, or relative
    only — checked case-insensitively after stripping tab/newline/control
    tricks (``java\\tscript:`` etc.). Spaces/parens are percent-encoded."""
    if raw is None:
        return None
    cleaned = re.sub(r"[\t\r\n]+", "", str(raw))
    cleaned = cleaned.lstrip("".join(chr(i) for i in range(0x21)))
    if not cleaned.strip():
        return None
    probe = re.sub(r"[\x00-\x20]+", "", cleaned)
    scheme_match = re.match(r"^([A-Za-z][A-Za-z0-9+.\-]*):", probe)
    if scheme_match and scheme_match.group(1).lower() not in ("http", "https"):
        return None
    joined = urljoin(base_url, cleaned) if base_url else cleaned
    return quote(joined, safe=":/?#[]@!$&'*+,;=-._~%")


def _inline(node, base_url: str) -> str:
    if isinstance(node, str):
        return re.sub(r"[ \t\r\n]+", " ", node)
    if _is_boilerplate(node):
        return ""
    tag = node.tag
    if tag == "br":
        return " "
    if tag == "img":
        url = _allowed_link_url(node.attrs.get("src", ""), base_url)
        if not url:
            return ""
        alt = _escape_link_text(_collapse(node.attrs.get("alt", "")))
        return f"![{alt}]({url})"
    inner = "".join(_inline(c, base_url) for c in node.children)
    if tag in ("strong", "b"):
        text = inner.strip()
        return f"**{text}**" if text else ""
    if tag in ("em", "i"):
        text = inner.strip()
        return f"*{text}*" if text else ""
    if tag == "code":
        text = _collapse(inner)
        if not text:
            return ""
        return _inline_code_span(text)
    if tag == "a":
        text = inner.strip()
        url = _allowed_link_url(node.attrs.get("href", ""), base_url)
        if not url:
            return text
        return f"[{_escape_link_text(text or url)}]({url})"
    if tag in ("s", "del"):
        text = inner.strip()
        return f"~~{text}~~" if text else ""
    return inner


def _pre_markdown(node: _Node) -> str:
    lang = ""
    raw = ""
    for desc in _walk(node):
        if desc.tag == "code":
            raw = "".join(c for c in desc.children if isinstance(c, str)) \
                if all(isinstance(c, str) for c in desc.children) else _raw_text(desc)
            for cls in desc.attrs.get("class", "").split():
                if cls.startswith(("language-", "lang-")):
                    lang = cls.split("-", 1)[1]
            break
    if not raw:
        raw = _raw_text(node)
    if not raw.strip():
        return ""
    lang = re.sub(r"[^\w+\-]", "", lang)[:32]
    fence = _fence_for(raw)
    return f"{fence}{lang}\n{raw.rstrip()}\n{fence}"


def _list_lines(node: _Node, base_url: str, depth: int = 0) -> list:
    lines: list[str] = []
    index = 1
    for child in node.children:
        if not (isinstance(child, _Node) and child.tag == "li"):
            continue
        if _is_boilerplate(child):
            continue
        parts: list[str] = []
        nested: list[_Node] = []
        for item in child.children:
            if isinstance(item, _Node) and item.tag in ("ul", "ol"):
                nested.append(item)
            elif isinstance(item, _Node) and item.tag in ("p", "div"):
                parts.append(_inline(item, base_url))
            else:
                parts.append(_inline(item, base_url))
        text = _collapse("".join(parts))
        marker = "- " if node.tag == "ul" else f"{index}. "
        index += 1
        lines.append(f"{'  ' * depth}{marker}{text}".rstrip())
        for sub in nested:
            lines.extend(_list_lines(sub, base_url, depth + 1))
    return lines


def _table_markdown(node: _Node, base_url: str) -> str:
    rows: list[list[str]] = []
    for desc in _walk(node):
        if desc.tag != "tr":
            continue
        cells = []
        for cell in desc.children:
            if isinstance(cell, _Node) and cell.tag in ("th", "td"):
                cells.append(_collapse(_inline(cell, base_url)).replace("|", "\\|"))
        if cells:
            rows.append(cells)
    if not rows:
        return ""
    width = max(len(r) for r in rows)
    rows = [r + [""] * (width - len(r)) for r in rows]
    out = ["| " + " | ".join(rows[0]) + " |",
           "| " + " | ".join(["---"] * width) + " |"]
    out += ["| " + " | ".join(r) + " |" for r in rows[1:]]
    return "\n".join(out)


def _blocks(node, base_url: str) -> list:
    if isinstance(node, str):
        text = _collapse(node)
        return [text] if text else []
    if _is_boilerplate(node):
        return []
    tag = node.tag
    if re.fullmatch(r"h[1-6]", tag):
        text = _collapse(_inline(node, base_url))
        return [f"{'#' * int(tag[1])} {text}"] if text else []
    if tag == "p":
        text = _collapse(_inline(node, base_url))
        return [text] if text else []
    if tag == "pre":
        block = _pre_markdown(node)
        return [block] if block else []
    if tag == "blockquote":
        inner: list[str] = []
        for child in node.children:
            inner.extend(_blocks(child, base_url))
        if not inner:
            text = _collapse(_inline(node, base_url))
            inner = [text] if text else []
        joined = "\n\n".join(inner)
        return ["\n".join(f"> {line}" if line else ">" for line in joined.splitlines())]
    if tag in ("ul", "ol"):
        lines = _list_lines(node, base_url)
        return ["\n".join(lines)] if lines else []
    if tag == "table":
        block = _table_markdown(node, base_url)
        return [block] if block else []
    if tag == "hr":
        return ["---"]
    if tag == "figure":
        out: list[str] = []
        for child in node.children:
            if isinstance(child, _Node) and child.tag == "figcaption":
                text = _collapse(_inline(child, base_url))
                if text:
                    out.append(text)
            elif isinstance(child, _Node) and child.tag == "img":
                out.extend(_blocks(child, base_url))
        return out
    if tag == "img":
        text = _inline(node, base_url).strip()
        return [text] if text else []
    # Generic container: accumulate inline runs, flush around block children.
    blocks: list[str] = []
    buf: list[str] = []

    def flush():
        text = _collapse("".join(buf))
        buf.clear()
        if text:
            blocks.append(text)

    for child in node.children:
        if isinstance(child, str) or (isinstance(child, _Node) and child.tag in _INLINE_TAGS):
            buf.append(_inline(child, base_url))
        else:
            flush()
            blocks.extend(_blocks(child, base_url))
    flush()
    return blocks


def _select_content_root(root: _Node) -> _Node:
    semantic = [n for n in _walk(root)
                if n.tag in ("main", "article") or n.attrs.get("role", "").lower() == "main"]
    def score(n: _Node) -> float:
        text_len = _text_len(n)
        if text_len == 0:
            return -1.0
        descendants = sum(1 for _ in _walk(n))
        return (text_len - 2 * _text_len(n, links_only=True)) - 0.5 * descendants
    with_text = [n for n in semantic if _text_len(n) >= 40]
    if with_text:
        return max(with_text, key=score)
    candidates = [n for n in _walk(root)
                  if n.tag in ("div", "section", "article", "main", "body")
                  and not _is_boilerplate(n)]
    if not candidates:
        return root
    best = max(candidates, key=score)
    return best if _text_len(best) > 0 else root


def extract_from_html(html_text: str, base_url: str = "") -> dict:
    """Parse *html_text* -> {"title", "content", "description", "metadata"}."""
    root = _parse(html_text)
    meta = _extract_metadata(root)
    try:
        content_root = _select_content_root(root)
        blocks = _blocks(content_root, base_url)
    except RecursionError:
        logger.debug("html_markdown: deeply nested page exceeded converter recursion")
        return {"title": meta.get("title", ""), "content": "", "description": meta.get("description", ""),
                "metadata": {"description": meta.get("description", ""), "datePublished": "",
                             "sourceURL": base_url, "error": "too deeply nested"}}
    content = "\n\n".join(b.strip() for b in blocks if b and b.strip())
    content = re.sub(r"\n{3,}", "\n\n", "\n".join(line.rstrip() for line in content.splitlines()))
    title = meta["title"]
    if len(content.strip()) < EMPTY_SHELL_CHARS:
        fallbacks = [meta["json_ld"].get("articleBody", ""),
                     meta["next_data_text"],
                     meta["json_ld"].get("description", "")]
        for candidate in fallbacks:
            candidate = (candidate or "").strip()
            if len(candidate) > len(content.strip()):
                content = candidate
                break
    if not title and meta["json_ld"].get("headline"):
        title = meta["json_ld"]["headline"]
    return {
        "title": title,
        "content": content.strip(),
        "description": meta["description"],
        "metadata": {
            "description": meta["description"],
            "datePublished": meta["json_ld"].get("datePublished", ""),
            "sourceURL": base_url,
        },
    }


def html_to_markdown(html_text: str, base_url: str = "") -> str:
    return extract_from_html(html_text, base_url)["content"]


# --------------------------------------------------------------------------
# Bounded, redirect-gated fetching. Every hop goes through the SSRF-safe
# client (connect-time pinned resolution, no DNS-rebinding TOCTOU) with
# manual redirect gating, streamed bodies with hard caps, and a threaded
# overall deadline. Tests patch ``_create_safe_client`` (the factory seam
# mirroring ``utils.url_safety.create_ssrf_safe_client`` callers).
# --------------------------------------------------------------------------
class _DeadlineExceeded(Exception):
    pass


class _ResponseTooLarge(Exception):
    pass


def _monotonic() -> float:
    return time.monotonic()


def _remaining(deadline: Optional[float]) -> Optional[float]:
    return None if deadline is None else deadline - _monotonic()


def _check_deadline(deadline: Optional[float]) -> None:
    remaining = _remaining(deadline)
    if remaining is not None and remaining <= 0:
        raise _DeadlineExceeded("extract deadline exceeded")


def _create_safe_client(**kwargs):
    from utils.url_safety import create_ssrf_safe_client
    return create_ssrf_safe_client(**kwargs)
class _OriginFailure(Exception):
    def __init__(self, status: int, reason: str = "", body: str = ""):
        super().__init__(f"HTTP {status} from origin: {reason}" if reason else f"HTTP {status} from origin")
        self.status = status
        self.reason = reason
        self.body = body


class _BlockedRedirect(Exception):
    pass


def _default_headers(extra: Optional[dict] = None) -> dict:
    headers = {
        "User-Agent": "Mozilla/5.0 (compatible; MarkWebSearch/1.0)",
        "Accept": _ACCEPT,
        "Accept-Language": "en-US,en;q=0.9",
    }
    if extra:
        headers.update(extra)
    return headers


def _response_header(response: Any, name: str) -> str:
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
        value = ""
    return value if isinstance(value, str) else ""


def _declared_length_too_large(response: Any, max_bytes: int) -> bool:
    # Only for unencoded bodies: a compressed Content-Length is wire size,
    # and the streamed cap in _http_get is the authority for decoded bytes.
    encoding = _response_header(response, "content-encoding").lower().strip()
    if encoding not in ("", "identity"):
        return False
    try:
        return int(_response_header(response, "content-length").strip()) > int(max_bytes)
    except (TypeError, ValueError):
        return False


def _http_get(url: str, timeout: float = DEFAULT_TIMEOUT_SECONDS,
              headers: Optional[dict] = None, max_bytes: int = MAX_HTML_BYTES,
              deadline: Optional[float] = None):
    """GET one hop at a time through the SSRF-safe client: safety-check the
    URL, stream the body with a hard ``max_bytes`` abort, and re-gate every
    redirect before connecting to it. Returns (bytes, final_url, status, headers)."""
    current = url
    body = b""
    status = 200
    header_dict: dict[str, str] = {}
    for redirect in range(6):
        _check_deadline(deadline)
        blocked = _safety_error(current)
        if blocked:
            raise _BlockedRedirect(blocked[0])
        remaining = _remaining(deadline)
        eff_timeout = timeout if remaining is None else max(0.001, min(timeout, remaining))
        next_url: Optional[str] = None
        redirect_error: Optional[_OriginFailure] = None
        try:
            with _create_safe_client(timeout=eff_timeout, follow_redirects=False) as client:
                with client.stream("GET", current, headers=headers or _default_headers()) as response:
                    try:
                        status = int(getattr(response, "status_code", 200))
                    except (TypeError, ValueError):
                        status = 200
                    resp_headers = getattr(response, "headers", None) or {}
                    try:
                        header_dict = {str(k).lower(): str(v) for k, v in dict(resp_headers).items()}
                    except Exception:
                        header_dict = {"content-type": _response_header(response, "content-type")}
                    if status in (301, 302, 303, 307, 308):
                        location = _response_header(response, "location")
                        if location and redirect < 5:
                            next_url = urljoin(current, location)
                        elif location:
                            redirect_error = _OriginFailure(status, "too many redirects")
                        else:
                            redirect_error = _OriginFailure(status, "redirect without Location")
                    else:
                        if _declared_length_too_large(response, max_bytes):
                            raise _ResponseTooLarge(
                                f"Response exceeded {max_bytes}-byte cap for {_redact_url(current)}")
                        chunks: list[bytes] = []
                        total = 0
                        for chunk in response.iter_bytes():
                            # A slow-drip body must not outlive the overall
                            # deadline just because each read is fast.
                            _check_deadline(deadline)
                            if not chunk:
                                continue
                            if isinstance(chunk, str):
                                chunk = chunk.encode("utf-8", errors="replace")
                            total += len(chunk)
                            if total > max_bytes:
                                raise _ResponseTooLarge(
                                    f"Response exceeded {max_bytes}-byte cap for {_redact_url(current)}")
                            chunks.append(chunk)
                        body = b"".join(chunks)
        except _SSRFBlocked as exc:
            raise _BlockedRedirect(_redact_text(f"Blocked at connect time: {exc}", 200)) from exc
        if next_url is not None:
            current = next_url
            continue
        if redirect_error is not None:
            raise redirect_error
        return body, current, status, header_dict
    return body, current, status, header_dict


def _decode(data: bytes, content_type: str = "") -> str:
    match = re.search(r"charset=([\w\-]+)", content_type or "", re.IGNORECASE)
    encoding = match.group(1) if match else "utf-8"
    try:
        return data.decode(encoding, errors="replace")
    except (LookupError, UnicodeDecodeError):
        return data.decode("utf-8", errors="replace")


def _fetch_bytes(url: str, timeout: float = DEFAULT_TIMEOUT_SECONDS,
                 headers: Optional[dict] = None, max_bytes: int = MAX_HTML_BYTES,
                 deadline: Optional[float] = None):
    # _http_get safety-checks this URL (the initial hop) before connecting.
    data, final, status, header_dict = _http_get(url, timeout=timeout, headers=headers,
                                                 max_bytes=max_bytes, deadline=deadline)
    if status >= 400:
        raise _OriginFailure(status, body=_decode(data, header_dict.get("content-type", ""))[:500])
    return data, final, header_dict


def _fetch_json(url: str, timeout: float = DEFAULT_TIMEOUT_SECONDS, headers: Optional[dict] = None,
                deadline: Optional[float] = None):
    data, final, header_dict = _fetch_bytes(url, timeout=timeout, headers=_default_headers(
        {"Accept": "application/json", **(headers or {})}), deadline=deadline)
    return json.loads(_decode(data, header_dict.get("content-type", ""))), final


def _fetch_text(url: str, timeout: float = DEFAULT_TIMEOUT_SECONDS, headers: Optional[dict] = None,
                max_bytes: int = MAX_HTML_BYTES, deadline: Optional[float] = None):
    data, final, header_dict = _fetch_bytes(url, timeout=timeout, headers=headers,
                                            max_bytes=max_bytes, deadline=deadline)
    return _decode(data, header_dict.get("content-type", "")), final


def _keyless_fallback_allowed() -> bool:
    """Direct ``web.keyless_fallback`` gate for the local fallback path.

    The registry (``_keyless_tier_enabled``) now fails closed on config-load
    errors, but ``keyless_mcp.keyless_enabled()`` catches registry exceptions
    and fails OPEN — so re-check config here: absent -> allowed (default),
    explicit false or any load/malformed failure -> not allowed.
    """
    try:
        from hermes_cli.config import load_config
        cfg = load_config()
    except Exception:
        return False
    if not isinstance(cfg, dict):
        return False
    web_cfg = cfg.get("web") or {}
    if not isinstance(web_cfg, dict):
        return False
    return bool(web_cfg.get("keyless_fallback", True))


def _keyless_entry(url: str, origin_status: Optional[int] = None, reason: str = "", deadline=None):
    try:
        _check_deadline(deadline)
        if not _keyless_fallback_allowed():
            return None
        from plugins.web.keyless_mcp import keyless_enabled
        if not keyless_enabled():
            return None
        from plugins.web._common import keyless_extract
        # The vendor fetch takes no timeout: bound it by the remaining extract
        # deadline in a worker thread so a hung vendor cannot hold the caller
        # (or search enrichment) past the budget.
        try:
            results = _run_blocking_with_deadline(
                lambda: keyless_extract("Mark Web Search", "mark", [url], logger), deadline)
        except _DeadlineExceeded:
            logger.debug("mark_search keyless extract deadline exceeded for %s", _redact_url(url))
            return None
        if not results:
            return None
        entry = dict(results[0])
        if origin_status is not None:
            entry = with_origin_status(entry, origin_status, _redact_text(reason, 200))
        return entry
    except Exception as exc:
        logger.debug("mark_search keyless extract fallback failed for %s: %s", _redact_url(url), _redact_text(str(exc), 200))
        return None


# --------------------------------------------------------------------------
# PDF via firecrawl-anydoc (import name: anydoc)
# --------------------------------------------------------------------------
def _pdf_bytes_to_markdown(data: bytes, deadline=None) -> str:
    try:
        import anydoc
    except Exception as exc:
        raise RuntimeError(f"firecrawl-anydoc unavailable: {exc}") from exc
    text = _run_blocking_with_deadline(lambda: anydoc.to_markdown_bytes(data), deadline)
    if not isinstance(text, str) or not text.strip():
        raise RuntimeError("firecrawl-anydoc returned no text for PDF")
    return text


def _extract_pdf_bytes(data: bytes, url: str, deadline=None):
    import inspect as _inspect
    _fn = _pdf_bytes_to_markdown
    try:
        _params = _inspect.signature(_fn).parameters
        _accepts_deadline = "deadline" in _params or any(
            pp.kind == _inspect.Parameter.VAR_KEYWORD for pp in _params.values()
        )
    except (TypeError, ValueError):
        _accepts_deadline = True
    markdown = _fn(data, deadline=deadline) if _accepts_deadline else _fn(data)
    stem = urlparse(url).path.rsplit("/", 1)[-1]
    stem = re.sub(r"\.pdf$", "", stem, flags=re.IGNORECASE) or "document"
    heading = re.search(r"^#\s+(.+)$", markdown, re.MULTILINE)
    return (heading.group(1).strip() if heading else stem.replace("-", " ").replace("_", " ")), markdown


# --------------------------------------------------------------------------
# Domain adapters — each returns (title, markdown) or None (fall back to HTML)
# --------------------------------------------------------------------------
def _adapter(name: str):
    def deco(fn):
        fn._adapter_name = name  # type: ignore[attr-defined]
        return fn
    return deco


def _lang_from_ext(path: str) -> str:
    ext = path.rsplit(".", 1)[-1].lower() if "." in path else ""
    return {"py": "python", "js": "javascript", "ts": "typescript", "md": "markdown",
            "rs": "rust", "go": "go", "java": "java", "c": "c", "h": "c", "cpp": "cpp",
            "rb": "ruby", "sh": "bash", "yml": "yaml", "yaml": "yaml", "json": "json"}.get(ext, ext)


_GITHUB_SEGMENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.\-]*$")


def _valid_github_segment(segment: str) -> bool:
    decoded = unquote(segment or "")
    return (bool(decoded) and ".." not in decoded and "/" not in decoded
            and "\\" not in decoded and bool(_GITHUB_SEGMENT_RE.match(decoded)))


def _adapter_target_error(url: str) -> Optional[str]:
    """Fail-closed validation of user-supplied adapter target segments.
    Checked in extract_url before ANY fetch (including the generic fallback)."""
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower()
    if host in ("github.com", "www.github.com"):
        parts = [p for p in parsed.path.split("/") if p]
        if len(parts) >= 2:
            repo = parts[1].removesuffix(".git")
            if not (_valid_github_segment(parts[0]) and _valid_github_segment(repo)):
                return "Blocked: invalid GitHub repository URL"
        if len(parts) >= 4 and parts[2] in ("issues", "pull") and not parts[3].isdigit():
            return "Blocked: invalid GitHub issue/pull number"
    if host == "news.ycombinator.com" and parsed.path.startswith("/item"):
        ids = parse_qs(parsed.query).get("id") or []
        if not ids or not re.fullmatch(r"\d+", ids[0]):
            return "Blocked: invalid Hacker News item id"
    return None


@_adapter("github")
def _extract_github(url: str, timeout: float = DEFAULT_TIMEOUT_SECONDS, deadline=None):
    parts = [p for p in urlparse(url).path.split("/") if p]
    if len(parts) < 2:
        return None
    owner, repo = parts[0], parts[1].removesuffix(".git")
    if not (_valid_github_segment(owner) and _valid_github_segment(repo)):
        raise ValueError("invalid GitHub owner/repo segments")
    headers = {"Accept": "application/vnd.github+json"}
    if len(parts) >= 5 and parts[2] == "blob":
        branch = parts[3]
        if ".." in unquote(branch) or "\\" in unquote(branch):
            raise ValueError("invalid GitHub branch segment")
        if any(".." in unquote(p) or "\\" in unquote(p) for p in parts[4:]):
            raise ValueError("invalid GitHub file path segment")
        file_path = "/".join(quote(p, safe="") for p in parts[4:])
        raw_url = f"https://raw.githubusercontent.com/{owner}/{repo}/{quote(branch, safe='')}/{file_path}"
        text, _final = _fetch_text(raw_url, timeout=timeout, deadline=deadline, headers=_default_headers(headers))
        plain_path = "/".join(parts[4:])
        if plain_path.lower().endswith((".md", ".markdown")):
            return plain_path.rsplit("/", 1)[-1], text
        lang = re.sub(r"[^\w+\-]", "", _lang_from_ext(plain_path))[:32]
        fence = _fence_for(text)
        return plain_path, f"# {plain_path}\n\n{fence}{lang}\n{text.rstrip()}\n{fence}"
    if len(parts) >= 4 and parts[2] in ("issues", "pull") and parts[3].isdigit():
        number = parts[3]
        issue, _ = _fetch_json(f"https://api.github.com/repos/{owner}/{repo}/issues/{number}",
                               timeout=timeout, deadline=deadline, headers=headers)
        title = str(issue.get("title") or f"{owner}/{repo} #{number}")
        lines = [f"# {title}", "",
                 f"State: {issue.get('state', '')} · Author: @{issue.get('user', {}).get('login', '')} · {issue.get('comments', 0)} comment(s)"]
        if issue.get("body"):
            lines += ["", str(issue["body"]).strip()]
        comments_url = issue.get("comments_url") or \
            f"https://api.github.com/repos/{owner}/{repo}/issues/{number}/comments"
        try:
            comments, _ = _fetch_json(comments_url, timeout=timeout, deadline=deadline, headers=headers)
        except Exception:
            comments = []
        if isinstance(comments, list) and comments:
            lines += ["", "## Comments"]
            for comment in comments[:10]:
                if isinstance(comment, dict) and comment.get("body"):
                    lines += ["", f"### @{comment.get('user', {}).get('login', 'unknown')}", "",
                              str(comment["body"]).strip()]
        return title, "\n".join(lines)
    if len(parts) == 2:
        repo_data, _ = _fetch_json(f"https://api.github.com/repos/{owner}/{repo}",
                                   timeout=timeout, deadline=deadline, headers=headers)
        full_name = str(repo_data.get("full_name") or f"{owner}/{repo}")
        lines = [f"# {full_name}", ""]
        if repo_data.get("description"):
            lines.append(str(repo_data["description"]).strip())
        stats = []
        if repo_data.get("stargazers_count") is not None:
            stats.append(f"★ {repo_data['stargazers_count']}")
        if repo_data.get("forks_count") is not None:
            stats.append(f"{repo_data['forks_count']} forks")
        if repo_data.get("language"):
            stats.append(str(repo_data["language"]))
        if repo_data.get("license", {}).get("spdx_id"):
            stats.append(str(repo_data["license"]["spdx_id"]))
        if stats:
            lines += ["", " · ".join(stats)]
        if repo_data.get("homepage"):
            lines += ["", f"Homepage: {repo_data['homepage']}"]
        branch = str(repo_data.get("default_branch") or "HEAD")
        readme = ""
        for name in ("README.md", "readme.md", "README.rst", "README.txt", "README"):
            try:
                text, _f = _fetch_text(
                    f"https://raw.githubusercontent.com/{owner}/{repo}/{quote(branch, safe='')}/{name}",
                    timeout=timeout, deadline=deadline, headers=_default_headers(headers))
                if text.strip() and "<html" not in text[:200].lower():
                    readme = text
                    break
            except Exception:
                continue
        if not readme:
            try:
                import base64
                data, _ = _fetch_json(f"https://api.github.com/repos/{owner}/{repo}/readme",
                                      timeout=timeout, deadline=deadline, headers=headers)
                if isinstance(data, dict) and data.get("content"):
                    readme = base64.b64decode(data["content"]).decode("utf-8", errors="replace")
                elif isinstance(data, dict) and data.get("download_url"):
                    readme, _f = _fetch_text(str(data["download_url"]), timeout=timeout, deadline=deadline)
            except Exception:
                readme = ""
        if readme.strip():
            lines += ["", "---", "", readme.strip()]
        return full_name, "\n".join(lines)
    return None


@_adapter("wikipedia")
def _extract_wikipedia(url: str, timeout: float = DEFAULT_TIMEOUT_SECONDS, deadline=None):
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower()
    if "/wiki/" not in parsed.path:
        return None
    title_part = parsed.path.split("/wiki/", 1)[1]
    if not title_part or title_part.startswith("Special:"):
        return None
    lang = host.split(".")[0] if host.count(".") >= 2 else "en"
    if lang in ("www", "") or not re.fullmatch(r"[a-z][a-z0-9-]*", lang):
        lang = "en"
    from urllib.parse import urlencode
    from urllib.parse import unquote
    api = f"https://{lang}.wikipedia.org/w/api.php?" + urlencode({
        "action": "query", "prop": "extracts", "explaintext": "1",
        "titles": unquote(title_part), "format": "json", "formatversion": "2",
    })
    data, _ = _fetch_json(api, timeout=timeout, deadline=deadline)
    pages = (((data or {}).get("query") or {}).get("pages") or [])
    if not pages or pages[0].get("missing"):
        return None
    page = pages[0]
    extract = str(page.get("extract") or "").strip()
    if not extract:
        return None
    title = str(page.get("title") or title_part.replace("_", " "))
    paragraphs = [re.sub(r"\s+", " ", p).strip() for p in re.split(r"\n\s*\n", extract) if p.strip()]
    return title, f"# {title}\n\n" + "\n\n".join(paragraphs)


def _xml_local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _xml_child_text(entry, name: str) -> str:
    for child in entry:
        if _xml_local(child.tag) == name:
            return "".join(child.itertext()) if hasattr(child, "itertext") else (child.text or "")
    return ""


def parse_arxiv_atom(xml_text: str) -> list:
    """Parse an arXiv Atom feed with defusedxml. Fail closed if unavailable:
    never fall back to the stdlib parser on untrusted XML."""
    try:
        from defusedxml.ElementTree import fromstring as _parse_xml
    except Exception as exc:
        raise RuntimeError("defusedxml unavailable; refusing unsafe XML parse") from exc
    root = _parse_xml(xml_text.encode("utf-8") if isinstance(xml_text, str) else xml_text)
    entries = []
    for entry in root.iter():
        if _xml_local(entry.tag) != "entry":
            continue
        authors = []
        for child in entry:
            if _xml_local(child.tag) == "author":
                name = _xml_child_text(child, "name")
                if name:
                    authors.append(_collapse(name))
        entries.append({
            "id": _collapse(_xml_child_text(entry, "id")),
            "title": _collapse(_xml_child_text(entry, "title")),
            "summary": _collapse(_xml_child_text(entry, "summary")),
            "authors": authors,
            "published": _collapse(_xml_child_text(entry, "published")),
        })
    return entries


@_adapter("arxiv")
def _extract_arxiv(url: str, timeout: float = DEFAULT_TIMEOUT_SECONDS, deadline=None):
    parsed = urlparse(url)
    parts = [p for p in parsed.path.split("/") if p]
    if not parts:
        return None
    kind, arxiv_id = parts[0], (parts[1] if len(parts) > 1 else "")
    if kind == "pdf" and arxiv_id:
        try:
            data, _final, _hdrs = _fetch_bytes(url, timeout=timeout, deadline=deadline, max_bytes=MAX_PDF_BYTES)
            title, markdown = _extract_pdf_bytes(data, url, deadline=deadline)
            if markdown.strip():
                return title, markdown
        except Exception as exc:
            logger.debug("arxiv pdf extraction failed (%s); trying Atom metadata", _redact_text(str(exc), 200))
    if kind in ("abs", "pdf") and arxiv_id:
        from urllib.parse import urlencode
        api = "https://export.arxiv.org/api/query?" + urlencode(
            {"id_list": arxiv_id, "max_results": "1"})
        xml_text, _ = _fetch_text(api, timeout=timeout, deadline=deadline)
        entries = parse_arxiv_atom(xml_text)
        if not entries:
            return None
        entry = entries[0]
        page_url = entry["id"] or f"https://arxiv.org/abs/{arxiv_id}"
        page_url = page_url.replace("http://", "https://", 1)
        lines = [f"# {entry['title']}", ""]
        if entry["summary"]:
            lines += [entry["summary"], ""]
        if entry["authors"]:
            lines.append(f"Authors: {', '.join(entry['authors'])}")
        if entry["published"]:
            lines.append(f"Published: {entry['published']}")
        lines.append(f"arXiv: {page_url}")
        return entry["title"], "\n".join(lines)
    return None


@_adapter("hackernews")
def _extract_hackernews(url: str, timeout: float = DEFAULT_TIMEOUT_SECONDS, deadline=None):
    ids = parse_qs(urlparse(url).query).get("id") or []
    if not ids or not re.fullmatch(r"\d+", str(ids[0])):
        raise ValueError("invalid Hacker News item id")
    item_id = str(ids[0])

    def load(number):
        if not re.fullmatch(r"\d+", str(number)):
            raise ValueError("invalid Hacker News item id")
        data, _ = _fetch_json(f"https://hacker-news.firebaseio.com/v0/item/{number}.json", timeout=timeout, deadline=deadline)
        return data if isinstance(data, dict) else {}

    item = load(item_id)
    if not item or item.get("deleted") or item.get("dead"):
        return None
    title = str(item.get("title") or f"Hacker News item {item_id}")
    lines = [f"# {title}", ""]
    if item.get("url"):
        lines += [f"Link: {item['url']}", ""]
    if item.get("text"):
        lines += [_strip_html(str(item["text"])), ""]
    lines.append(f"By @{item.get('by', 'unknown')} · {item.get('score', 0)} points")

    def comment_lines(kid_ids, depth):
        out: list[str] = []
        for kid in (kid_ids or [])[:5 if depth == 0 else 3]:
            try:
                _check_deadline(deadline)
                comment = load(kid)
            except _DeadlineExceeded:
                return out  # partial comment tree beats none
            except Exception:
                continue
            if not comment or comment.get("deleted") or comment.get("dead") or comment.get("type") != "comment":
                continue
            text = _strip_html(str(comment.get("text") or ""))
            if text:
                out.append(f"{'  ' * depth}- **@{comment.get('by', 'unknown')}**: {text}")
            if depth < 2:
                out.extend(comment_lines(comment.get("kids") or [], depth + 1))
        return out

    comments = comment_lines(item.get("kids") or [], 0)
    if comments:
        lines += ["", "## Comments", ""] + comments
    return title, "\n".join(lines)


@_adapter("reddit")
def _extract_reddit(url: str, timeout: float = DEFAULT_TIMEOUT_SECONDS, deadline=None):
    if "/comments/" not in urlparse(url).path:
        return None
    json_url = url.split("#", 1)[0]
    if not json_url.endswith(".json"):
        json_url = json_url.rstrip("/") + ".json"
    data, _ = _fetch_json(json_url, timeout=timeout, deadline=deadline,
                          headers=_default_headers({"User-Agent": "MarkWebSearch/1.0 (reddit reader)"}))
    if not isinstance(data, list) or len(data) < 2:
        return None
    try:
        post = data[0]["data"]["children"][0]["data"]
    except (KeyError, IndexError, TypeError):
        return None
    title = str(post.get("title") or "Reddit post")
    lines = [f"# {title}", "",
             f"r/{post.get('subreddit', '')} · u/{post.get('author', '')} · {post.get('score', 0)} points"]
    if post.get("selftext"):
        lines += ["", str(post["selftext"]).strip()]
    elif post.get("url"):
        lines += ["", f"Link: {post['url']}"]
    comment_lines: list[str] = []

    def walk(children, depth):
        for child in children or []:
            if not isinstance(child, dict) or child.get("kind") != "t1":
                continue
            body_data = child.get("data") or {}
            body = _collapse(str(body_data.get("body") or ""))
            if body and depth <= 3 and len(comment_lines) < 30:
                comment_lines.append(f"{'  ' * depth}- **u/{body_data.get('author', '')}**: {body}")
            replies = body_data.get("replies")
            if isinstance(replies, dict):
                walk((((replies.get("data") or {}).get("children")) or []), depth + 1)

    try:
        walk(data[1]["data"]["children"], 0)
    except (KeyError, TypeError):
        pass
    if comment_lines:
        lines += ["", "## Comments", ""] + comment_lines
    return title, "\n".join(lines)


def _youtube_video_id(url: str) -> str:
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower()
    candidate = ""
    if host == "youtu.be":
        candidate = parsed.path.strip("/").split("/")[0]
    elif host == "youtube.com" or host.endswith(".youtube.com"):
        if parsed.path == "/watch":
            candidate = (parse_qs(parsed.query).get("v") or [""])[0]
        else:
            parts = [p for p in parsed.path.split("/") if p]
            if len(parts) >= 2 and parts[0] in ("shorts", "embed", "v", "live"):
                candidate = parts[1]
    # The id is interpolated into transcript/oEmbed requests downstream;
    # anything outside the real id alphabet is a parsing trick, not an id.
    if candidate and len(candidate) <= 64 and re.fullmatch(r"[A-Za-z0-9_-]+", candidate):
        return candidate
    return ""


def _run_blocking_with_deadline(fn, deadline: Optional[float]):
    """Run a blocking library call in a single bounded worker thread and wait
    only up to the remaining extract budget. On expiry raise
    _DeadlineExceeded (the worker is abandoned via shutdown(wait=False) —
    one bounded thread, same pattern as search enrichment, never unbounded
    pool growth; the caller's deadline is never overrun)."""
    _check_deadline(deadline)
    remaining = _remaining(deadline)
    if remaining is None:
        return fn()
    import concurrent.futures
    executor = concurrent.futures.ThreadPoolExecutor(
        max_workers=1, thread_name_prefix="mark-youtube")
    future = executor.submit(fn)
    try:
        return future.result(timeout=remaining)
    except concurrent.futures.TimeoutError as exc:
        raise _DeadlineExceeded("extract deadline exceeded during blocking fetch") from exc
    finally:
        executor.shutdown(wait=False, cancel_futures=True)


def _youtube_transcript_text(video_id: str, deadline: Optional[float] = None) -> str:
    _check_deadline(deadline)
    from youtube_transcript_api import YouTubeTranscriptApi
    api = YouTubeTranscriptApi()
    fetched = None
    errors = []
    if hasattr(api, "fetch"):
        try:
            fetched = api.fetch(video_id)
        except Exception as exc:  # fall through to the legacy getter
            errors.append(exc)
    if fetched is None and hasattr(api, "get_transcript"):
        fetched = api.get_transcript(video_id)
    if fetched is None:
        raise RuntimeError(f"YouTube transcript unavailable: {errors[0] if errors else 'no transcript API'}")
    snippets = getattr(fetched, "snippets", fetched)
    pieces = []
    for snippet in snippets or []:
        text = getattr(snippet, "text", None)
        if text is None and isinstance(snippet, dict):
            text = snippet.get("text", "")
        if text:
            pieces.append(str(text))
    return _collapse(" ".join(pieces))


@_adapter("youtube")
def _extract_youtube(url: str, timeout: float = DEFAULT_TIMEOUT_SECONDS, deadline=None):
    video_id = _youtube_video_id(url)
    if not video_id:
        return None
    _check_deadline(deadline)  # never start the blocking fetch without budget
    transcript = _run_blocking_with_deadline(
        lambda: _youtube_transcript_text(video_id, deadline=deadline), deadline)
    if not transcript.strip():
        return None
    title = f"YouTube video {video_id}"
    author = ""
    try:
        from urllib.parse import urlencode
        meta, _ = _fetch_json("https://www.youtube.com/oembed?" + urlencode(
            {"url": f"https://www.youtube.com/watch?v={video_id}", "format": "json"}), timeout=timeout, deadline=deadline)
        if isinstance(meta, dict):
            title = str(meta.get("title") or title)
            author = str(meta.get("author_name") or "")
    except Exception:
        pass
    lines = [f"# {title}", ""]
    if author:
        lines += [f"By {author}", ""]
    lines.append("## Transcript")
    words = transcript.split()
    paragraphs = [" ".join(words[i:i + 80]) for i in range(0, len(words), 80)] or [transcript]
    lines += ["", "\n\n".join(paragraphs)]
    return title, "\n".join(lines)


_ADAPTERS: dict[str, Callable] = {}


def _register_adapters():
    for fn in (_extract_github, _extract_wikipedia, _extract_arxiv, _extract_hackernews,
               _extract_reddit, _extract_youtube):
        _ADAPTERS[getattr(fn, "_adapter_name")] = fn


_register_adapters()


def domain_adapter_for_url(url: str):
    host = (urlparse(url).hostname or "").lower()
    path = urlparse(url).path
    if host in ("github.com", "www.github.com"):
        return _ADAPTERS.get("github")
    if host == "wikipedia.org" or host.endswith(".wikipedia.org"):
        return _ADAPTERS.get("wikipedia")
    if host in ("arxiv.org", "www.arxiv.org", "export.arxiv.org"):
        return _ADAPTERS.get("arxiv")
    if host == "news.ycombinator.com":
        return _ADAPTERS.get("hackernews")
    if host == "reddit.com" or host.endswith(".reddit.com"):
        return _ADAPTERS.get("reddit")
    if host == "youtu.be" or host == "youtube.com" or host.endswith(".youtube.com"):
        return _ADAPTERS.get("youtube")
    return None


adapter_for_url = domain_adapter_for_url


# --------------------------------------------------------------------------
# Public entry point
# --------------------------------------------------------------------------
def extract_url(url: str, timeout: float = DEFAULT_TIMEOUT_SECONDS,
                deadline: Optional[float] = None) -> dict:
    """Extract one URL -> document/page_error entry (never raises per-URL).

    One overall deadline (default EXTRACT_DEADLINE_SECONDS) is threaded
    through the adapter and every fetch; error entries never echo raw URLs
    or exception strings (redacted via _error_entry)."""
    if deadline is None:
        deadline = _monotonic() + EXTRACT_DEADLINE_SECONDS
    if not isinstance(url, str) or not url.strip():
        return _error_entry(url, "Blocked: invalid URL")
    blocked = _safety_error(url)
    if blocked:
        message, policy = blocked
        entry = _error_entry(url, message)
        if policy:
            entry["blocked_by_policy"] = {k: policy[k] for k in ("host", "rule", "source") if k in policy}
        return entry
    target_error = _adapter_target_error(url)
    if target_error:
        return _error_entry(url, target_error)

    adapter = domain_adapter_for_url(url)
    if adapter is not None:
        try:
            result = adapter(url, timeout=timeout, deadline=deadline)
        except _DeadlineExceeded:
            return _error_entry(url, "Timed out extracting this URL (overall deadline exceeded)")
        except Exception as exc:
            logger.debug("mark_search %s adapter failed for %s (%s); falling back to HTML",
                         getattr(adapter, "_adapter_name", "?"), _redact_url(url), _redact_text(str(exc), 200))
            result = None
        if result and result[1].strip():
            return document(url, result[0], result[1], source_url=url)

    is_pdf_url = urlparse(url).path.lower().endswith(".pdf")
    try:
        data, final_url, status, header_dict = _http_get(
            url, timeout=timeout, max_bytes=MAX_PDF_BYTES if is_pdf_url else MAX_HTML_BYTES,
            deadline=deadline)
    except _DeadlineExceeded:
        return _error_entry(url, "Timed out extracting this URL (overall deadline exceeded)")
    except _ResponseTooLarge as exc:
        return _error_entry(url, f"Response too large: {_redact_text(str(exc), 160)}")
    except _BlockedRedirect as exc:
        return _error_entry(url, str(exc))
    except Exception as exc:
        logger.debug("mark_search fetch failed for %s: %s", _redact_url(url), _redact_text(str(exc), 200))
        fallback = _keyless_entry(url, deadline=deadline)
        if fallback and (fallback.get("content") or "").strip():
            return fallback
        return _error_entry(url, f"Could not fetch URL: {_redact_text(str(exc), 200)}")

    content_type = header_dict.get("content-type", "").lower()
    if status >= 400:
        body_text = _decode(data, content_type)
        fallback = _keyless_entry(url, origin_status=status, deadline=deadline,
                                  reason=_redact_text(_collapse(body_text)[:200], 200))
        if fallback:
            return fallback
        entry = document(final_url or url, "", body_text[:2000], source_url=url) \
            if body_text.strip() else _error_entry(url, "")
        return with_origin_status(entry, status, _redact_text(_collapse(body_text)[:200], 200))

    if "application/pdf" in content_type or final_url.lower().split("?")[0].endswith(".pdf"):
        try:
            title, markdown = _extract_pdf_bytes(data, final_url or url, deadline=deadline)
            return document(final_url or url, title, markdown, source_url=url)
        except _DeadlineExceeded:
            return _error_entry(url, "Timed out extracting this URL (overall deadline exceeded)")
        except Exception as exc:
            logger.debug("mark_search PDF extraction failed for %s: %s",
                         _redact_url(url), _redact_text(str(exc), 200))
            fallback = _keyless_entry(url, deadline=deadline)
            if fallback and (fallback.get("content") or "").strip():
                return fallback
            return _error_entry(url, f"Could not extract PDF text: {_redact_text(str(exc), 200)}")

    text = _decode(data, content_type)
    final_path = urlparse(final_url).path.lower()
    if "text/markdown" in content_type or "text/x-markdown" in content_type or \
            (final_path.endswith((".md", ".markdown")) and "html" not in content_type):
        heading = re.search(r"^#\s+(.+)$", text, re.MULTILINE)
        title = heading.group(1).strip() if heading else final_path.rsplit("/", 1)[-1]
        return document(final_url or url, title, text.strip(), source_url=url)

    try:
        result = extract_from_html(text, final_url or url)
    except RecursionError:
        logger.debug("mark_search page too deeply nested for %s", _redact_url(url))
        fallback = _keyless_entry(url, deadline=deadline)
        if fallback and (fallback.get("content") or "").strip():
            return fallback
        return _error_entry(url, "Page is too deeply nested to parse")
    content = result["content"]
    if len(content.strip()) < EMPTY_SHELL_CHARS:
        fallback = _keyless_entry(url, deadline=deadline)
        if fallback and len((fallback.get("content") or "").strip()) > len(content.strip()):
            return fallback
    return document(final_url or url, result["title"], content, source_url=url)


def extract_markdown(url: str, timeout: float = DEFAULT_TIMEOUT_SECONDS) -> str:
    """Markdown-only convenience wrapper over :func:`extract_url`."""
    entry = extract_url(url, timeout=timeout)
    return entry.get("content", "") or ""