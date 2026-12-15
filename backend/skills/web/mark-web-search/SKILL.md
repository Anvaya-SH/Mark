---
name: mark-web-search
description: "Mark sovereign web research: multi-engine fused web_search (operators + include_content) and web_extract to clean Markdown — articles, docs, GitHub, arXiv, Wikipedia, HN, Reddit, YouTube transcripts, PDFs — before any browsing."
version: 1.0.0
author: Mark
license: MIT
platforms: [linux, macos, windows]
metadata:
  hermes:
    tags: [Web, Search, Research, web_search, web_extract, Mark]
    related_skills: [blocked-page-recovery]
---

# Mark Sovereign Web Search

Mark's built-in fused search + extraction gives Firecrawl-grade research without an external search API or a browsing session. **Search first, extract primary sources, browse last.**

## When to Use

- Any research: news, facts, documentation, products, papers, repos, forums, transcripts
- Reading a known URL: article, doc, GitHub repo/issue, arXiv paper, Wikipedia page, Hacker News / Reddit thread, YouTube transcript, PDF

## When NOT to Use

- Interactive pages, forms, authenticated apps, clicks, checkout/transactions → `mark_browser_control` only there
- Typing into a page just to search it — never navigate Google/Bing/DuckDuckGo/Yahoo search in the browser

## Workflow

1. **Search first** with `web_search`. Narrow with operators (below) instead of opening result after result.
2. **Want content in the search itself?** Set `include_content: true` to get inline extracted Markdown snippets — often enough for a quick fact, and it saves follow-up extracts.
3. **Extract primary sources** with `web_extract` and read the clean Markdown. Prefer official docs, the repo/paper itself, and first reporting over aggregators/snippets.
4. **Cross-verify** fast-changing or contested topics with multiple queries/angles (see below) before answering.

## Operators & Patterns

- `site:docs.example.com retries` — restrict to one host
- `filetype:pdf "exact phrase"` — PDFs / verbatim text
- `intitle:release notes migration` — title match
- `-term` — exclude noise (e.g. `apple iphone -case`)
- `"exact phrase"` — verbatim phrases, error strings, API names

Start broad with one `web_search`, then tighten with operators on the weakest results. If snippets + `include_content` don't settle it, extract — don't keep re-searching the same angle.

## web_extract Targets (clean Markdown)

Articles and long-form reporting; product/API documentation; GitHub repos and issues; arXiv papers; Wikipedia; Hacker News and Reddit threads; YouTube transcripts; PDFs. Extract the source itself for any load-bearing claim — a search snippet is a lead, not evidence.

## Cross-Verification (fast-changing topics)

- Run 2–3 angles in parallel: official/primary source, recent reporting, and a differently-worded query (synonyms, site:, date-relevant terms).
- Compare dates and versions; prefer the primary/current source over a newer-but-secondary write-up.
- If sources conflict, say so and show both — don't silently pick the snippet you liked.
- State what you verified vs inferred, and cite title + URL for claims that matter.

## Browser: Last Resort Only

Reserve `mark_browser_control` strictly for interactive pages, forms, authenticated apps, and user-demonstrated workflows. If a page shows a CAPTCHA / robot check, stop browser actions there and escalate to the user — never auto-solve or bypass it. If `web_extract` fails on a public page (403/429/paywall), follow the blocked-page recovery ladder instead of brute-forcing with the browser.

## Answer Discipline

- Lead with the answer, then evidence. Link sources, note dates, flag uncertainty.
- No fabricated URLs, quotes, prices, versions, or dates — only what search/extract actually returned.
