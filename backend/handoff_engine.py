"""Handoff² action-batching planner, Wide Research runner, Memory Dream helper, Specialties store, and Vault masking."""

from __future__ import annotations

import concurrent.futures
import json
import re
import time
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Union

try:
    from mark_constants import get_mark_home
except ImportError:  # pragma: no cover
    def get_mark_home() -> Path:
        return Path.home() / ".mark"


SUPPORTED_ACTION_TYPES = frozenset({
    "navigate",
    "fill",
    "fill_vault_secret",
    "click",
    "press",
    "scroll",
    "wait",
    "extract",
    "screenshot",
    "pause_for_approval",
})

_SENSITIVE_KEYWORDS = (
    "pay",
    "payment",
    "checkout",
    "purchase",
    "buy now",
    "place order",
    "transfer",
    "wire",
    "delete account",
    "password",
    "credit card",
    "cvv",
)


def get_specialties_dir(specialties_dir: Optional[Union[str, Path]] = None) -> Path:
    """Return the specialties directory (defaults to ~/.mark/specialties or $MARK_HOME/specialties)."""
    if specialties_dir is not None:
        return Path(specialties_dir)
    import os
    mark_home = os.environ.get("MARK_HOME", "").strip()
    if mark_home:
        return Path(mark_home).expanduser() / "specialties"
    mark_default = Path.home() / ".mark"
    if mark_default.exists():
        return mark_default / "specialties"
    # Fall back to ~/.mark/specialties as canonical storage root
    return mark_default / "specialties"


def _slugify(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", (text or "").strip().lower()).strip("-")
    return slug[:48] or f"specialty-{uuid.uuid4().hex[:8]}"


def mask_vault_secret(value: str, kind: str = "api_key") -> str:
    """Mask a sensitive credential or payment card so raw values are never exposed."""
    raw = (value or "").strip()
    if not raw:
        return ""
    norm_kind = (kind or "api_key").strip().lower()
    if norm_kind == "payment_card":
        digits = re.sub(r"\D", "", raw)
        if len(digits) >= 4:
            return f"•••• •••• •••• {digits[-4:]}"
        return "•••• •••• •••• ••••"
    if len(raw) <= 6:
        return "••••••••"
    if len(raw) <= 12:
        return f"{raw[:2]}••••{raw[-2:]}"
    return f"{raw[:4]}••••••{raw[-4:]}"


def _detect_sensitive_reason(text: str) -> Optional[str]:
    lowered = (text or "").lower()
    for kw in _SENSITIVE_KEYWORDS:
        if kw in lowered:
            return f"Sensitive action detected ({kw}) — requires explicit user approval"
    return None


def _normalize_action(item: Any) -> Dict[str, Any]:
    if isinstance(item, dict):
        act_type = str(item.get("type") or item.get("action") or "click").strip().lower()
        if act_type not in SUPPORTED_ACTION_TYPES:
            act_type = "click"
        normalized: Dict[str, Any] = {"type": act_type}
        for key in ("url", "selector", "value", "text", "key", "deltaY", "ms", "note"):
            if key in item and item[key] is not None:
                normalized[key] = item[key]
        if "text" in normalized and "value" not in normalized and act_type == "fill":
            normalized["value"] = normalized.pop("text")
        return normalized

    raw = str(item or "").strip()
    lower = raw.lower()
    if lower.startswith(("http://", "https://")):
        return {"type": "navigate", "url": raw}
    if lower.startswith("navigate "):
        return {"type": "navigate", "url": raw.split(None, 1)[1].strip()}
    if lower.startswith("click "):
        return {"type": "click", "selector": raw.split(None, 1)[1].strip()}
    if lower.startswith("fill "):
        rest = raw.split(None, 1)[1].strip()
        if "=" in rest:
            sel, val = rest.split("=", 1)
            return {"type": "fill", "selector": sel.strip(), "value": val.strip()}
        return {"type": "fill", "selector": "input", "value": rest}
    if lower.startswith("press "):
        return {"type": "press", "key": raw.split(None, 1)[1].strip()}
    if lower.startswith("wait"):
        return {"type": "wait", "ms": 500}
    if "screenshot" in lower:
        return {"type": "screenshot"}
    if "extract" in lower or "read" in lower or "summarize" in lower:
        return {"type": "extract"}
    return {"type": "click", "selector": raw, "note": raw}


def save_specialty(
    name: Union[str, Dict[str, Any]],
    description: str = "",
    steps: Optional[Sequence[str]] = None,
    trigger_pattern: Optional[str] = None,
    *,
    specialty_id: Optional[str] = None,
    specialties_dir: Optional[Union[str, Path]] = None,
) -> Dict[str, Any]:
    """Persist a reusable Specialty macro under ~/.mark/specialties/."""
    if isinstance(name, dict):
        payload = name
        spec_name = str(payload.get("name") or "Untitled Specialty").strip()
        spec_desc = str(payload.get("description") or "").strip()
        spec_steps = [str(s) for s in (payload.get("steps") or []) if str(s).strip()]
        spec_trigger = payload.get("triggerPattern") or payload.get("trigger_pattern")
        spec_id = str(payload.get("id") or "").strip() or _slugify(spec_name)
    else:
        spec_name = str(name or "Untitled Specialty").strip()
        spec_desc = str(description or "").strip()
        spec_steps = [str(s) for s in (steps or []) if str(s).strip()]
        spec_trigger = trigger_pattern
        spec_id = (specialty_id or "").strip() or _slugify(spec_name)

    target_dir = get_specialties_dir(specialties_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    record: Dict[str, Any] = {
        "id": spec_id,
        "name": spec_name,
        "description": spec_desc,
        "steps": spec_steps,
        "triggerPattern": spec_trigger,
        "createdAt": int(time.time() * 1000),
    }
    file_path = target_dir / f"{spec_id}.json"
    file_path.write_text(json.dumps(record, indent=2), encoding="utf-8")
    return record


def list_specialties(
    specialties_dir: Optional[Union[str, Path]] = None,
) -> List[Dict[str, Any]]:
    """List saved Specialties from ~/.mark/specialties/ sorted newest first."""
    target_dir = get_specialties_dir(specialties_dir)
    if not target_dir.is_dir():
        return []
    items: List[Dict[str, Any]] = []
    for path in target_dir.glob("*.json"):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and data.get("name"):
                items.append(data)
        except Exception:
            continue
    items.sort(key=lambda x: int(x.get("createdAt") or 0), reverse=True)
    return items


def plan_action_batch(
    goal_or_actions: Union[str, Sequence[Any]],
    *,
    target_url: Optional[str] = None,
    mode: str = "browser-cdp",
    specialty_id: Optional[str] = None,
    specialties_dir: Optional[Union[str, Path]] = None,
) -> Dict[str, Any]:
    """Compile a goal, specialty, or raw action list into a single Handoff² execution batch."""
    actions: List[Dict[str, Any]] = []
    matched_specialty: Optional[Dict[str, Any]] = None

    if specialty_id:
        for sp in list_specialties(specialties_dir):
            if sp.get("id") == specialty_id:
                matched_specialty = sp
                break

    if target_url:
        actions.append({"type": "navigate", "url": str(target_url).strip()})

    if isinstance(goal_or_actions, str):
        goal_text = goal_or_actions.strip()
        if matched_specialty and matched_specialty.get("steps"):
            for step in matched_specialty["steps"]:
                actions.append(_normalize_action(step))
        elif goal_text:
            # Split multi-step goal phrases cleanly; append extract + screenshot for verification
            parts = [p.strip() for p in re.split(r"\s*(?:->|;|then|, and then)\s*", goal_text) if p.strip()]
            for part in parts:
                actions.append(_normalize_action(part))
            if not any(a["type"] == "extract" for a in actions):
                actions.append({"type": "extract"})
            if not any(a["type"] == "screenshot" for a in actions):
                actions.append({"type": "screenshot"})
    else:
        for raw_act in goal_or_actions:
            actions.append(_normalize_action(raw_act))

    if not actions:
        actions.append({"type": "extract"})
        actions.append({"type": "screenshot"})

    combined_text = json.dumps(actions) + " " + (goal_or_actions if isinstance(goal_or_actions, str) else "")
    approval_reason = _detect_sensitive_reason(combined_text)

    return {
        "batchId": f"handoff-{uuid.uuid4().hex[:10]}",
        "mode": mode,
        "oauthProvider": "google-antigravity",
        "actions": actions,
        "estimatedSteps": len(actions),
        "batchesSaved": max(0, len(actions) - 1),
        "requiresApproval": approval_reason is not None or any(
            a.get("type") in {"fill_vault_secret", "pause_for_approval"} for a in actions
        ),
        "approvalReason": approval_reason,
        "specialtyId": matched_specialty.get("id") if matched_specialty else specialty_id,
    }


def _research_one_topic(topic: str) -> Dict[str, Any]:
    clean = (topic or "").strip()
    if not clean:
        return {"topic": "", "summary": "", "status": "fallback"}
    url = f"https://en.wikipedia.org/api/rest_v1/page/summary/{urllib.parse.quote(clean)}"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "MarkBot/1.0"})
        with urllib.request.urlopen(req, timeout=4.0) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
            if isinstance(data, dict) and data.get("extract"):
                return {
                    "topic": clean,
                    "title": str(data.get("title") or clean),
                    "url": (data.get("content_urls") or {}).get("desktop", {}).get("page"),
                    "summary": str(data["extract"]),
                    "status": "ok",
                }
    except Exception:
        pass
    return {
        "topic": clean,
        "title": clean,
        "summary": f"Research for '{clean}' could not be completed (no sources returned); no synthesis available.",
        "status": "fallback",
    }


def run_wide_research(
    query: str,
    topics: Optional[Sequence[str]] = None,
) -> Dict[str, Any]:
    """Run Mark Wide Research across up to 6 concurrent sub-topics."""
    t0 = time.time()
    clean_topics: List[str] = []
    if topics:
        for item in topics:
            s = str(item or "").strip()
            if s and s not in clean_topics:
                clean_topics.append(s)
    else:
        parts = [p.strip() for p in re.split(r"\s+(?:vs\.?|versus|,|and)\s+", query or "", flags=re.IGNORECASE) if p.strip()]
        clean_topics = parts if len(parts) >= 2 else [query.strip() or "AI Agents"]
    clean_topics = clean_topics[:6]

    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, min(6, len(clean_topics)))) as pool:
        results = list(pool.map(_research_one_topic, clean_topics))

    any_ok = any(isinstance(r, dict) and r.get("status") == "ok" for r in results)
    return {
        "ok": any_ok,
        "reason": None if any_ok else "all_topics_fallback",
        "query": query,
        "topics": clean_topics,
        "durationMs": int((time.time() - t0) * 1000),
        "results": results,
    }


def memory_dream_snapshot(specialties_dir: Optional[Union[str, Path]] = None) -> Dict[str, Any]:
    """Summarize stored Specialties and local memory directory for Memory Dream."""
    specs = list_specialties(specialties_dir)
    mem_dir = get_mark_home() / "memories"
    mem_files = list(mem_dir.glob("*.md")) if mem_dir.is_dir() else []
    return {
        "ok": True,
        "specialtiesCount": len(specs),
        "memoryFilesCount": len(mem_files),
        "summary": f"Mark Memory Dream snapshot: {len(mem_files)} memory digest(s), {len(specs)} Specialty workflow(s).",
    }


__all__ = [
    "SUPPORTED_ACTION_TYPES",
    "get_specialties_dir",
    "mask_vault_secret",
    "save_specialty",
    "list_specialties",
    "plan_action_batch",
    "run_wide_research",
    "memory_dream_snapshot",
]
