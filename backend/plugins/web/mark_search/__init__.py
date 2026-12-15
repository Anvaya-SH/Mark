"""Mark sovereign web search + extract plugin — bundled, auto-loaded."""
from __future__ import annotations

from plugins.web.mark_search.provider import MarkWebSearchProvider


def register(ctx) -> None:
    ctx.register_web_search_provider(MarkWebSearchProvider())
