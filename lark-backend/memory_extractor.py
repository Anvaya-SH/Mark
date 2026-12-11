"""Daily Memory Extraction & Digest helper for Lark (Anvaya.sh).

Leverages the forked Hermes `tools.memory_tool_store` helpers under `~/.lark/memories`
to extract, sanitize, deduplicate, and persist daily memory digests.
"""

from __future__ import annotations

import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

_BACKEND_DIR = Path(__file__).resolve().parent
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

try:
    from tools.memory_tool_store import (
        MemoryStore,
        _normalize_for_match,
        _scan_memory_content,
    )
except Exception:  # pragma: no cover - fallback if invoked outside backend root
    MemoryStore = None  # type: ignore[assignment,misc]

    def _normalize_for_match(text: str) -> str:
        return " ".join(str(text).replace("\\n", " ").split())

    def _scan_memory_content(content: str) -> Optional[str]:
        return None


VALID_CATEGORIES = ("preference", "fact", "project", "contact", "routine", "reminder")
CATEGORY_TO_SCOPE = {
    "preference": "preferences",
    "project": "projects",
    "contact": "organization",
    "fact": "personal",
    "routine": "personal",
    "reminder": "personal",
}

_SECRET_RE = re.compile(
    r"(api[_-]?key|secret|token|password|private[_-]?key|bearer\s+[a-z0-9._-]{10,}|sk-[a-z0-9]{10,})",
    re.IGNORECASE,
)
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def get_lark_memories_dir(memories_dir: Optional[str] = None) -> Path:
    """Return the Lark memories directory (default: `~/.lark/memories`)."""
    if memories_dir:
        return Path(memories_dir).expanduser()
    env_dir = os.environ.get("LARK_MEMORIES_DIR", "").strip()
    if env_dir:
        return Path(env_dir).expanduser()
    lark_home = os.environ.get("LARK_HOME", "").strip()
    base = Path(lark_home).expanduser() if lark_home else (Path.home() / ".lark")
    return base / "memories"


def _normalize_date_str(date_str: Optional[str] = None) -> str:
    if date_str and _DATE_RE.match(date_str.strip()):
        return date_str.strip()
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


def get_daily_digest_path(
    date_str: Optional[str] = None, memories_dir: Optional[str] = None
) -> Path:
    """Return the path to `~/.lark/memories/YYYY-MM-DD.md`."""
    safe_date = _normalize_date_str(date_str)
    return get_lark_memories_dir(memories_dir) / f"{safe_date}.md"


def read_daily_digest(
    date_str: Optional[str] = None, memories_dir: Optional[str] = None
) -> Optional[str]:
    """Read a daily Markdown digest from `~/.lark/memories/YYYY-MM-DD.md`."""
    path = get_daily_digest_path(date_str, memories_dir)
    if not path.is_file():
        return None
    try:
        return path.read_text(encoding="utf-8")
    except OSError:
        return None


def _is_safe_memory(content: str) -> bool:
    if not content or len(content.strip()) < 6:
        return False
    if _SECRET_RE.search(content):
        return False
    threat = _scan_memory_content(content)
    return threat is None


def _clean_snippet(text: str, max_len: int = 180) -> str:
    collapsed = " ".join(str(text).split()).strip(" ,.-")
    return collapsed[:max_len]


def _normalize_key(content: str) -> str:
    folded = _normalize_for_match(content).lower()
    folded = re.sub(
        r"^(user preference:|active project:|scheduled routine:|reminder:|contact:)\s*",
        "",
        folded,
    )
    folded = re.sub(r"[^a-z0-9\s]", " ", folded)
    return " ".join(folded.split())


def _extract_from_text(
    text: str, date_str: str, source: str, source_type: str = "conversation"
) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    if not text or not text.strip():
        return items

    def add(content: str, category: str, confidence: float, subject_key: Optional[str] = None) -> None:
        cleaned = _clean_snippet(content)
        if not _is_safe_memory(cleaned):
            return
        cat = category if category in VALID_CATEGORIES else "fact"
        items.append(
            {
                "content": cleaned,
                "category": cat,
                "scope": CATEGORY_TO_SCOPE[cat],
                "confidence": round(max(0.0, min(1.0, confidence)), 2),
                "extractedDate": date_str,
                "sourceType": source_type,
                "source": source,
                "subjectKey": subject_key,
            }
        )

    m_theme = re.search(
        r"\b(?:prefer|use|switch to|like)\s+(dark|light|system|auto)\s*(?:mode|theme)\b",
        text,
        re.IGNORECASE,
    )
    if m_theme:
        add(f"Prefers {m_theme.group(1).lower()} mode", "preference", 0.92, "pref:theme")

    m_wall = re.search(
        r"\b(?:wallpaper|background)\s*(?:to|mode|:)?\s*(ambient|sky|twilight|kerr|black\s*hole|alpine)\b",
        text,
        re.IGNORECASE,
    )
    if m_wall:
        add(f"Prefers {m_wall.group(1).lower()} wallpaper", "preference", 0.9, "pref:wallpaper")

    m_pref = re.search(
        r"\b(?:i\s+prefer|i\s+always\s+use|my\s+favorite\s+\w+\s+is|call\s+me)\s+([^.!?\n]{4,90})",
        text,
        re.IGNORECASE,
    )
    if m_pref:
        add(f"User preference: {m_pref.group(0)}", "preference", 0.85)

    for p in re.findall(r"(?:~/|/home/[a-zA-Z0-9._-]+/)[^\s\"'`,;)]+", text)[:2]:
        folder = Path(p.rstrip("/")).name or p
        add(
            f"Working on project directory {p} ({folder})",
            "project",
            0.88,
            f"project:path:{p}",
        )

    m_loc = re.search(
        r"\b(?:i\s+(?:live|am\s+based|am)\s+in|location\s*(?:is|:))\s+([A-Z][a-zA-Z\s,]{2,40})",
        text,
        re.IGNORECASE,
    )
    if m_loc:
        add(f"Based in {m_loc.group(1).strip()}", "fact", 0.9, "fact:location")

    env_tags = sorted(
        set(
            s.lower()
            for s in re.findall(
                r"\b(omarchy|hyprland|arch\s+linux|docker|micro-?vm|waybar|wayland)\b",
                text,
                re.IGNORECASE,
            )
        )
    )
    if env_tags:
        add(
            f"Uses {', '.join(env_tags)} environment",
            "fact",
            0.82,
            f"fact:env:{','.join(env_tags)}",
        )

    m_contact = re.search(
        r"\b(?:email|call|meet\s+with|message|ping)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b",
        text,
    )
    if m_contact and m_contact.group(1).lower() not in {
        "lark",
        "today",
        "tomorrow",
        "monday",
        "tuesday",
        "wednesday",
        "thursday",
        "friday",
        "saturday",
        "sunday",
    }:
        add(
            f"Contact: {m_contact.group(1)}",
            "contact",
            0.78,
            f"contact:{m_contact.group(1).lower()}",
        )

    m_routine = re.search(
        r"\b(?:every\s+(?:morning|evening|night|day|week)|daily\s+at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b[^.!?\n]{0,70}",
        text,
        re.IGNORECASE,
    )
    if m_routine:
        add(f"Routine: {m_routine.group(0)}", "routine", 0.82)

    m_rem = re.search(
        r"\b(?:remind\s+me\s+to|remember\s+to|don't\s+forget\s+to)\s+([^.!?\n]{5,90})",
        text,
        re.IGNORECASE,
    )
    if m_rem:
        add(f"Reminder: {m_rem.group(1)}", "reminder", 0.88)

    return items


def _deduplicate_items(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    unique: list[dict[str, Any]] = []
    seen_norm: dict[str, int] = {}
    seen_subject: dict[str, int] = {}

    for item in items:
        norm = _normalize_key(item["content"])
        if not norm or len(norm) < 4:
            continue
        if norm in seen_norm:
            idx = seen_norm[norm]
            if item["confidence"] > unique[idx]["confidence"]:
                unique[idx] = item
            continue
        subj = item.get("subjectKey")
        if subj and subj in seen_subject:
            idx = seen_subject[subj]
            if item["confidence"] >= unique[idx]["confidence"]:
                unique[idx] = item
                seen_norm[norm] = idx
            continue
        if subj:
            seen_subject[subj] = len(unique)
        seen_norm[norm] = len(unique)
        unique.append(item)

    return unique


def write_daily_digest(
    date_str: str,
    memories: list[dict[str, Any]],
    memories_dir: Optional[str] = None,
) -> Path:
    """Write a human-readable daily Markdown digest to `~/.lark/memories/YYYY-MM-DD.md`."""
    dir_path = get_lark_memories_dir(memories_dir)
    dir_path.mkdir(parents=True, exist_ok=True)
    digest_path = get_daily_digest_path(date_str, str(dir_path))

    labels = {
        "preference": "Preferences",
        "project": "Projects & Workspaces",
        "fact": "Personal & Environment Facts",
        "contact": "Contacts & Collaborators",
        "routine": "Routines & Schedules",
        "reminder": "Reminders & Commitments",
    }

    lines = [
        f"# Lark Daily Memory Digest — {date_str}",
        "",
        f"Generated at {datetime.now(timezone.utc).isoformat()}",
        "",
    ]

    for cat, heading in labels.items():
        group = [m for m in memories if m.get("category") == cat]
        if not group:
            continue
        lines.append(f"## {heading}")
        lines.append("")
        for m in group:
            lines.append(
                f"- {m['content']} _(confidence: {m['confidence']:.2f}, source: {m.get('sourceType', 'conversation')})_"
            )
        lines.append("")

    if not memories:
        lines.append("_No new high-signal memories extracted for this date._")
        lines.append("")

    digest_path.write_text("\n".join(lines), encoding="utf-8")
    return digest_path


def extract_memories_from_payload(payload: dict[str, Any]) -> dict[str, Any]:
    """Extract, sanitize, and deduplicate structured memories from a Lark activity payload.

    Payload keys supported:
      - `date`: `'YYYY-MM-DD'` (defaults to today UTC)
      - `messages`: list of `{role, content, conversationId}`
      - `projects`: list of `{id, title, description, rootPath}`
      - `scheduled_tasks`: list of `{id, name, scheduleDescribe, enabled}`
      - `home_cards`: list of `{id, kind, title, text}`
      - `preferences`: dict (`location`, `theme`, `wallpaperMode`)
      - `write_digest`: bool (default False)
      - `memories_dir`: optional override directory (default `~/.lark/memories`)
    """
    date_str = _normalize_date_str(payload.get("date"))
    raw_items: list[dict[str, Any]] = []

    prefs = payload.get("preferences") or {}
    if isinstance(prefs, dict):
        if prefs.get("location"):
            raw_items.append(
                {
                    "content": f"User is based in {prefs['location']}",
                    "category": "fact",
                    "scope": "personal",
                    "confidence": 0.95,
                    "extractedDate": date_str,
                    "sourceType": "workspace",
                    "source": "preferences:location",
                    "subjectKey": "fact:location",
                }
            )
        if prefs.get("theme"):
            wall = f" with {prefs['wallpaperMode']} wallpaper" if prefs.get("wallpaperMode") else ""
            raw_items.append(
                {
                    "content": f"Prefers {prefs['theme']} mode{wall}",
                    "category": "preference",
                    "scope": "preferences",
                    "confidence": 0.92,
                    "extractedDate": date_str,
                    "sourceType": "workspace",
                    "source": "preferences:theme",
                    "subjectKey": "pref:theme",
                }
            )

    for proj in payload.get("projects") or []:
        if not isinstance(proj, dict) or not proj.get("title"):
            continue
        title = str(proj["title"]).strip()
        root_part = f" at {proj['rootPath']}" if proj.get("rootPath") else ""
        desc_part = f" — {_clean_snippet(str(proj['description']), 80)}" if proj.get("description") else ""
        content = f"Active project: {title}{root_part}{desc_part}"
        if _is_safe_memory(content):
            raw_items.append(
                {
                    "content": content,
                    "category": "project",
                    "scope": "projects",
                    "confidence": 0.92,
                    "extractedDate": date_str,
                    "sourceType": "workspace",
                    "source": f"project:{proj.get('id', title)}",
                    "subjectKey": f"project:{title.lower()}",
                }
            )

    for task in payload.get("scheduled_tasks") or []:
        if not isinstance(task, dict) or not task.get("enabled", True) or not task.get("name"):
            continue
        name = str(task["name"]).strip()
        sched = str(task.get("scheduleDescribe") or "").strip()
        content = f"Scheduled routine: {name}" + (f" ({sched})" if sched else "")
        if _is_safe_memory(content):
            raw_items.append(
                {
                    "content": content,
                    "category": "routine",
                    "scope": "personal",
                    "confidence": 0.9,
                    "extractedDate": date_str,
                    "sourceType": "workspace",
                    "source": f"schedule:{task.get('id', name)}",
                    "subjectKey": f"routine:{name.lower()}",
                }
            )

    for msg in payload.get("messages") or []:
        if not isinstance(msg, dict):
            continue
        if msg.get("role", "user") != "user":
            continue
        conv_id = str(msg.get("conversationId") or "chat")
        raw_items.extend(
            _extract_from_text(
                str(msg.get("content") or ""),
                date_str,
                source=f"thread:{conv_id}",
                source_type="conversation",
            )
        )

    deduped = _deduplicate_items(raw_items)
    # Strip internal subjectKey from public response
    memories = [
        {k: v for k, v in item.items() if k != "subjectKey"} for item in deduped
    ]

    digest_path: Optional[str] = None
    if payload.get("write_digest"):
        written = write_daily_digest(date_str, memories, payload.get("memories_dir"))
        digest_path = str(written)

    return {
        "ok": True,
        "date": date_str,
        "extractedCount": len(memories),
        "memories": memories,
        "digestPath": digest_path,
        "hermesStoreAvailable": MemoryStore is not None,
    }
