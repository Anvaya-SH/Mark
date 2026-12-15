"""Mark sovereign web search + extract provider (zero API keys, always ready)."""

from __future__ import annotations

import logging
from typing import Any

from plugins.web._common import BaseWebSearchProvider, page_error, search_fail, setup_schema


def _interrupted() -> bool:
    try:
        from tools.context import is_interrupted
        return bool(is_interrupted())
    except Exception:
        return False

logger = logging.getLogger(__name__)


class MarkWebSearchProvider(BaseWebSearchProvider):
    """Parallel multi-engine fusion search + sovereign local Markdown extraction.

    Always available with no credentials: Bing RSS, Wikipedia, Hacker News,
    GitHub, arXiv and Stack Exchange public APIs need no key, and the keyless
    MCP ring is fused in (same deadline/circuit-breaker pool) when enabled.
    """

    NAME = "mark"
    DISPLAY_NAME = "Mark Web Search"
    KEY_ENV = ""
    EXTRACT = True
    KEYLESS = True

    def is_available(self) -> bool:
        return True

    def is_keyless_available(self) -> bool:
        return True

    def search(self, query: str, limit: int = 5, include_content: bool = False, **kwargs: Any) -> dict[str, Any]:
        # Handled here (not via _common.run_search) so exception text is
        # redacted BEFORE logging/returning — _common returns it verbatim.
        from plugins.web.mark_search.html_markdown import _redact_text
        if _interrupted():
            return search_fail("Interrupted")
        try:
            from plugins.web.mark_search.search_engine import fused_search
            result = fused_search(query, limit, include_content=bool(include_content))
        except Exception as exc:
            logger.warning("Mark Web Search search failed: %s", _redact_text(str(exc), 200))
            return search_fail(_redact_text(f"Mark Web Search search failed: {exc}"))
        if not isinstance(result, dict):
            return search_fail("Mark Web Search search failed: invalid search result")
        if not result.get("success"):
            result = {**result, "error": _redact_text(result.get("error", ""))}
        return result

    def extract(self, urls: list[str], **kwargs: Any) -> list[dict[str, Any]]:
        from plugins.web.mark_search.html_markdown import _redact_text, _redact_url
        # A bare string is one URL, not an iterable of characters; a
        # non-iterable batch is one honest error shape, not a crash.
        if isinstance(urls, str):
            urls = [urls]
        if urls is None:
            return []
        try:
            urls = list(urls)
        except TypeError:
            return [page_error("<invalid-url>", "Mark Web Search extract needs a list of URLs.")]
        if _interrupted():
            return [{"url": _redact_url(u), "title": "", "content": "", "error": "Interrupted"} for u in urls]
        try:
            from plugins.web.mark_search.html_markdown import extract_url
            # Per-URL isolation: one bad entry must not sink the whole batch
            # (the outer except now only covers the import failing).
            results = []
            for _url in urls:
                if _interrupted():
                    results.append({"url": _redact_url(_url), "title": "", "content": "", "error": "Interrupted"})
                    continue
                try:
                    results.append(extract_url(_url))
                except Exception as _exc:
                    logger.warning("Mark Web Search extract failed: %s", _redact_text(str(_exc), 200))
                    results.append(page_error(
                        _redact_url(_url),
                        _redact_text(f"Mark Web Search extract failed: {_exc}")))
        except Exception as exc:
            logger.warning("Mark Web Search extract failed: %s", _redact_text(str(exc), 200))
            message = _redact_text(f"Mark Web Search extract failed: {exc}")
            return [page_error(_redact_url(u), message) for u in urls]
        cleaned = []
        for entry in results:
            if not isinstance(entry, dict):
                entry = page_error("<invalid-url>", "Mark Web Search extract failed: invalid extractor result")
            elif entry.get("error"):
                entry = {**entry, "error": _redact_text(entry["error"]),
                         "url": _redact_url(entry.get("url", ""))}
            cleaned.append(entry)
        return cleaned

    def get_setup_schema(self) -> dict[str, Any]:
        return setup_schema(
            "Mark Web Search", "free · no key",
            "Sovereign zero-key search: parallel fusion of Bing, Wikipedia, Hacker News, "
            "GitHub, arXiv, Stack Exchange and the keyless ring, with local clean Markdown extraction.",
            web_tier="free")