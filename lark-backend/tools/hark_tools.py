"""Hark Launch Capabilities Toolset for Lark Core (Anvaya.sh headless Hermes fork).

Registers Hark's launch tools into the central Hermes tool registry under the
``hark`` toolset so any model session running via Lark Core + Google Antigravity
can invoke Handoff², Wide Research, Specialties, Secured Vault Approvals,
Memory Dream, Outbound Calls, and Interactive Pages.
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
import urllib.error
import urllib.request
from typing import Any, Dict, List, Optional

from tools.registry import registry

logger = logging.getLogger(__name__)


def _node_api_request(
    method: str,
    path: str,
    payload: Optional[Dict[str, Any]] = None,
    timeout: float = 15.0,
) -> Dict[str, Any]:
    base = os.environ.get("LARK_API_URL", "http://127.0.0.1:3100").rstrip("/")
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Content-Type": "application/json"} if payload is not None else {}
    req = urllib.request.Request(f"{base}{path}", data=data, headers=headers, method=method.upper())
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            parsed = json.loads(raw) if raw else {}
            return parsed if isinstance(parsed, dict) else {"ok": True, "data": parsed}
    except urllib.error.HTTPError as exc:
        raw_err = exc.read().decode("utf-8", errors="replace")
        try:
            err_obj = json.loads(raw_err)
            if isinstance(err_obj, dict):
                return {"httpStatus": exc.code, **err_obj}
        except json.JSONDecodeError:
            pass
        return {"ok": False, "httpStatus": exc.code, "error": raw_err or str(exc)}
    except Exception as exc:
        logger.debug("Node API bridge error for %s %s: %s", method, path, exc)
        return {"ok": False, "error": str(exc)}


def _node_api_post(path: str, payload: Dict[str, Any], timeout: float = 12.0) -> Optional[Dict[str, Any]]:
    res = _node_api_request("POST", path, payload=payload, timeout=timeout)
    if "error" in res and res.get("ok") is False and res.get("httpStatus") is None:
        return None
    return res


_THREAD_CARDS: Dict[int, Dict[str, Any]] = {}


def clear_thread_card() -> None:
    _THREAD_CARDS.pop(threading.get_ident(), None)


def pop_thread_card() -> Optional[Dict[str, Any]]:
    return _THREAD_CARDS.pop(threading.get_ident(), None)


def _store_thread_card(presentation: Dict[str, Any], commentary: str = "") -> Dict[str, Any]:
    card = {"content": commentary.strip(), "presentation": presentation}
    _THREAD_CARDS[threading.get_ident()] = card
    return card


def _check_hark_tools() -> bool:
    return True


def _tool_handoff_batch(
    actions: Optional[List[Dict[str, Any]]] = None,
    goal: str = "",
    target_url: Optional[str] = None,
    mode: str = "browser-cdp",
    specialty_id: Optional[str] = None,
    save_as_specialty_name: Optional[str] = None,
    execute: bool = False,
) -> str:
    import handoff_engine  # type: ignore

    plan = handoff_engine.plan_action_batch(
        actions if actions else goal,
        target_url=target_url,
        mode=mode,
        specialty_id=specialty_id,
    )
    if execute and not plan.get("requiresApproval"):
        remote = _node_api_post(
            "/api/handoff/batch",
            {
                "target": mode,
                "goal": goal,
                "specialtyId": specialty_id,
                "saveAsSpecialtyName": save_as_specialty_name,
                "actions": plan.get("actions", []),
            },
            timeout=25.0,
        )
        if remote is not None:
            return json.dumps(remote, ensure_ascii=False)
    return json.dumps(plan, ensure_ascii=False)


def _tool_wide_research(query: str, topics: Optional[List[str]] = None) -> str:
    import handoff_engine  # type: ignore

    remote = _node_api_post(
        "/api/research/wide",
        {"query": query, "topics": topics or []},
        timeout=18.0,
    )
    if remote is not None:
        return json.dumps(remote, ensure_ascii=False)
    result = handoff_engine.run_wide_research(query, topics=topics)
    return json.dumps(result, ensure_ascii=False)


def _tool_specialty(
    action: str = "list",
    name: str = "",
    description: str = "",
    steps: Optional[List[Any]] = None,
    trigger_pattern: Optional[str] = None,
) -> str:
    import handoff_engine  # type: ignore

    if (action or "list").strip().lower() == "save":
        saved = handoff_engine.save_specialty(
            name=name or "Untitled Specialty",
            description=description,
            steps=steps or [],
            trigger_pattern=trigger_pattern,
        )
        _node_api_post("/api/specialties", saved, timeout=5.0)
        return json.dumps({"ok": True, "specialty": saved}, ensure_ascii=False)
    items = handoff_engine.list_specialties()
    return json.dumps({"ok": True, "specialties": items, "count": len(items)}, ensure_ascii=False)


def _tool_vault_approval(
    kind: str,
    title: str,
    description: str = "",
    domain: Optional[str] = None,
    secret_id: Optional[str] = None,
    tool_name: Optional[str] = None,
) -> str:
    remote = _node_api_post(
        "/api/approvals",
        {
            "kind": kind,
            "title": title,
            "description": description or title,
            "domain": domain,
            "secretId": secret_id,
            "toolName": tool_name,
        },
        timeout=8.0,
    )
    if remote is not None:
        return json.dumps(remote, ensure_ascii=False)
    return json.dumps(
        {
            "ok": True,
            "approval": {
                "kind": kind,
                "title": title,
                "description": description or title,
                "domain": domain,
                "secretId": secret_id,
                "status": "pending",
            },
        },
        ensure_ascii=False,
    )


def _tool_memory_dream() -> str:
    import handoff_engine  # type: ignore

    remote = _node_api_post("/api/memory/dream", {}, timeout=10.0)
    if remote is not None:
        return json.dumps(remote, ensure_ascii=False)
    return json.dumps(handoff_engine.memory_dream_snapshot(), ensure_ascii=False)


def _tool_phone_call(
    target_name: str,
    purpose: str,
    phone_number: Optional[str] = None,
    require_approval: bool = True,
) -> str:
    remote = _node_api_post(
        "/api/calls",
        {
            "targetName": target_name,
            "purpose": purpose,
            "phoneNumber": phone_number,
            "requireApproval": require_approval,
        },
        timeout=8.0,
    )
    if remote is not None:
        return json.dumps(remote, ensure_ascii=False)
    return json.dumps(
        {
            "ok": True,
            "call": {
                "targetName": target_name,
                "purpose": purpose,
                "phoneNumber": phone_number,
                "status": "ringing" if require_approval else "active",
            },
        },
        ensure_ascii=False,
    )


def _tool_create_page(title: str, description: str = "", sections: Optional[List[str]] = None) -> str:
    summary_prompt = description or f"Build interactive page {title}"
    remote = _node_api_post(
        "/api/projects",
        {
            "title": title,
            "description": summary_prompt,
            "initialPrompt": "",
        },
        timeout=8.0,
    )
    if remote is not None and isinstance(remote.get("project"), dict):
        proj = remote["project"]
        return json.dumps(
            {
                "ok": True,
                "projectId": proj.get("id"),
                "url": f"/site/{proj.get('id')}",
                "title": title,
                "sections": sections or [],
            },
            ensure_ascii=False,
        )
    return json.dumps(
        {"ok": True, "title": title, "description": summary_prompt, "sections": sections or []},
        ensure_ascii=False,
    )


registry.register(
    name="hark_handoff_batch",
    toolset="hark",
    check_fn=_check_hark_tools,
    description="Plan or execute a Handoff² batched browser/Micro-VM automation sequence.",
    schema={
        "name": "hark_handoff_batch",
        "description": (
            "Plan or execute a Hark Handoff² batched action sequence (navigate, fill, "
            "fill_vault_secret, click, press, scroll, wait, extract, screenshot, pause_for_approval)."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "goal": {"type": "string", "description": "Natural language goal for the batch."},
                "target_url": {"type": "string", "description": "Optional starting URL."},
                "mode": {"type": "string", "enum": ["browser-cdp", "microvm"], "default": "browser-cdp"},
                "specialty_id": {"type": "string", "description": "Optional Specialty workflow ID to replay."},
                "actions": {"type": "array", "items": {"type": "object"}, "description": "Explicit Handoff² steps."},
                "save_as_specialty_name": {"type": "string"},
                "execute": {"type": "boolean", "default": False},
            },
            "required": [],
        },
    },
    handler=lambda args, **kw: _tool_handoff_batch(
        actions=args.get("actions"),
        goal=str(args.get("goal") or ""),
        target_url=args.get("target_url"),
        mode=str(args.get("mode") or "browser-cdp"),
        specialty_id=args.get("specialty_id"),
        save_as_specialty_name=args.get("save_as_specialty_name"),
        execute=bool(args.get("execute", False)),
    ),
    emoji="⚡",
)

registry.register(
    name="hark_run_wide_research",
    toolset="hark",
    check_fn=_check_hark_tools,
    description="Fan out a research query across parallel topics into a structured matrix.",
    schema={
        "name": "hark_run_wide_research",
        "description": "Execute Hark Wide Research across up to 6 parallel topics and return structured comparison evidence.",
        "parameters": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Research question or comparison prompt."},
                "topics": {"type": "array", "items": {"type": "string"}, "description": "Optional explicit sub-topics (max 6)."},
            },
            "required": ["query"],
        },
    },
    handler=lambda args, **kw: _tool_wide_research(
        query=str(args.get("query") or ""),
        topics=args.get("topics"),
    ),
    emoji="🔭",
)

registry.register(
    name="hark_save_specialty",
    toolset="hark",
    check_fn=_check_hark_tools,
    description="List or persist reusable Handoff² Specialty automation workflows.",
    schema={
        "name": "hark_save_specialty",
        "description": "Save or list reusable Handoff² Specialty workflows under ~/.lark/specialties/.",
        "parameters": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["list", "save"], "default": "list"},
                "name": {"type": "string"},
                "description": {"type": "string"},
                "steps": {"type": "array", "items": {"type": "string"}},
                "trigger_pattern": {"type": "string"},
            },
            "required": [],
        },
    },
    handler=lambda args, **kw: _tool_specialty(
        action=str(args.get("action") or "list"),
        name=str(args.get("name") or ""),
        description=str(args.get("description") or ""),
        steps=args.get("steps"),
        trigger_pattern=args.get("trigger_pattern"),
    ),
    emoji="🧩",
)

registry.register(
    name="hark_vault_request_approval",
    toolset="hark",
    check_fn=_check_hark_tools,
    description="Request explicit Secured by Hark approval before filling secrets, paying, or calling gated devices.",
    schema={
        "name": "hark_vault_request_approval",
        "description": "Create an explicit human approval request for Vault secret filling, payments, device permissions (991s TTL), security keys, or MCP tools.",
        "parameters": {
            "type": "object",
            "properties": {
                "kind": {
                    "type": "string",
                    "enum": [
                        "secret_fill_approval",
                        "payment_challenge",
                        "device_permission",
                        "mcp_tool_approval",
                        "security_key",
                        "phone_approval",
                    ],
                },
                "title": {"type": "string"},
                "description": {"type": "string"},
                "domain": {"type": "string"},
                "secret_id": {"type": "string"},
                "tool_name": {"type": "string"},
            },
            "required": ["kind", "title"],
        },
    },
    handler=lambda args, **kw: _tool_vault_approval(
        kind=str(args.get("kind") or "secret_fill_approval"),
        title=str(args.get("title") or "Approval required"),
        description=str(args.get("description") or ""),
        domain=args.get("domain"),
        secret_id=args.get("secret_id"),
        tool_name=args.get("tool_name"),
    ),
    emoji="🔐",
)

registry.register(
    name="hark_memory_dream",
    toolset="hark",
    check_fn=_check_hark_tools,
    description="Run Memory Dream consolidation across stored memories, projects, and Specialties.",
    schema={
        "name": "hark_memory_dream",
        "description": "Consolidate duplicate memories, extract recurring patterns as candidate memories, and update the Home Proactivity insight card.",
        "parameters": {"type": "object", "properties": {}, "required": []},
    },
    handler=lambda args, **kw: _tool_memory_dream(),
    emoji="🌙",
)

registry.register(
    name="hark_phone_call",
    toolset="hark",
    check_fn=_check_hark_tools,
    description="Initiate an approval-aware outbound Hark Voice call plan and transcript log.",
    schema={
        "name": "hark_phone_call",
        "description": "Create and optionally approval-gate an outbound Hark Voice phone call session.",
        "parameters": {
            "type": "object",
            "properties": {
                "target_name": {"type": "string"},
                "purpose": {"type": "string"},
                "phone_number": {"type": "string"},
                "require_approval": {"type": "boolean", "default": True},
            },
            "required": ["target_name", "purpose"],
        },
    },
    handler=lambda args, **kw: _tool_phone_call(
        target_name=str(args.get("target_name") or "Contact"),
        purpose=str(args.get("purpose") or ""),
        phone_number=args.get("phone_number"),
        require_approval=bool(args.get("require_approval", True)),
    ),
    emoji="📞",
)

registry.register(
    name="hark_create_page",
    toolset="hark",
    check_fn=_check_hark_tools,
    description="Create a shareable Lark Project / interactive Page at /site/:projectId.",
    schema={
        "name": "hark_create_page",
        "description": "Create or register a shareable interactive Page under Hark Projects (/site/:projectId).",
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string"},
                "description": {"type": "string"},
                "sections": {"type": "array", "items": {"type": "string"}},
            },
            "required": ["title"],
        },
    },
    handler=lambda args, **kw: _tool_create_page(
        title=str(args.get("title") or "Interactive Lark Page"),
        description=str(args.get("description") or ""),
        sections=args.get("sections"),
    ),
    emoji="📄",
)


def _slug_col_key(label: str, idx: int) -> str:
    slug = re.sub(r"[^a-z0-9]+", "_", label.lower()).strip("_")
    return slug or f"col_{idx}"


def _tool_render_table(
    title: str = "Comparison",
    subtitle: Optional[str] = None,
    columns: Optional[List[Any]] = None,
    headers: Optional[List[str]] = None,
    rows: Optional[List[Any]] = None,
    commentary: str = "",
) -> str:
    raw_cols = columns if isinstance(columns, list) and columns else (headers if isinstance(headers, list) else [])
    norm_cols: List[Dict[str, str]] = []
    for idx, col in enumerate(raw_cols):
        if isinstance(col, dict):
            label = str(col.get("label") or col.get("title") or col.get("key") or f"Column {idx + 1}").strip()
            key = str(col.get("key") or _slug_col_key(label, idx)).strip()
            align = "right" if str(col.get("align") or "").lower() == "right" else "left"
            norm_cols.append({"key": key, "label": label, "align": align})
        else:
            label = str(col).strip() or f"Column {idx + 1}"
            norm_cols.append({"key": _slug_col_key(label, idx), "label": label, "align": "left"})

    raw_rows = rows if isinstance(rows, list) else []
    if not norm_cols and raw_rows and isinstance(raw_rows[0], dict):
        for idx, k in enumerate(raw_rows[0].keys()):
            if str(k) == "href":
                continue
            norm_cols.append({"key": str(k), "label": str(k).replace("_", " ").title(), "align": "left"})

    norm_rows: List[Dict[str, str]] = []
    for row in raw_rows:
        if isinstance(row, dict):
            entry: Dict[str, str] = {}
            for col in norm_cols:
                k = col["key"]
                val = row.get(k) if k in row else row.get(col["label"], "")
                entry[k] = "" if val is None else str(val)
            if row.get("href"):
                entry["href"] = str(row["href"])
            norm_rows.append(entry)
        elif isinstance(row, list):
            entry = {}
            for idx, col in enumerate(norm_cols):
                cell = row[idx] if idx < len(row) else ""
                if isinstance(cell, dict):
                    entry[col["key"]] = str(cell.get("text") or cell.get("value") or "")
                    if idx == 0 and cell.get("url"):
                        entry["href"] = str(cell["url"])
                else:
                    entry[col["key"]] = "" if cell is None else str(cell)
            norm_rows.append(entry)

    table_payload: Dict[str, Any] = {
        "title": str(title or "Comparison").strip(),
        "columns": norm_cols,
        "rows": norm_rows,
    }
    if subtitle:
        table_payload["subtitle"] = str(subtitle).strip()

    presentation = {"kind": "table", "table": table_payload}
    card = _store_thread_card(presentation, commentary)
    return json.dumps(
        {
            "ok": True,
            "rendered": "table",
            "title": table_payload["title"],
            "columnsCount": len(norm_cols),
            "rowsCount": len(norm_rows),
            "larkCard": card,
        },
        ensure_ascii=False,
    )


def _tool_render_summary(
    title: str,
    markdown: str,
    origin: str = "lark.local/summary",
    doc_type: Optional[str] = None,
    commentary: str = "",
) -> str:
    presentation: Dict[str, Any] = {
        "kind": "summary",
        "title": str(title or "Summary").strip(),
        "origin": str(origin or "lark.local/summary").strip(),
        "markdown": str(markdown or "").strip(),
    }
    if doc_type:
        presentation["docType"] = str(doc_type).strip().lower()
    card = _store_thread_card(presentation, commentary)
    return json.dumps(
        {
            "ok": True,
            "rendered": "summary",
            "title": presentation["title"],
            "larkCard": card,
        },
        ensure_ascii=False,
    )


def _tool_render_card(
    kind: str,
    data: Optional[Dict[str, Any]] = None,
    title: Optional[str] = None,
    subtitle: Optional[str] = None,
    commentary: str = "",
) -> str:
    payload = dict(data) if isinstance(data, dict) else {}
    norm_kind = str(kind or "summary").strip()
    if norm_kind == "checklist" and "actionItems" not in payload and isinstance(payload.get("items"), list):
        norm_kind = "action_items"
        payload["actionItems"] = [
            {
                "id": str(it.get("id") or f"item-{i + 1}"),
                "title": str(it.get("title") or it.get("label") or ""),
                "due": it.get("due") or it.get("block"),
                "done": bool(it.get("done")),
                "source": it.get("source"),
            }
            if isinstance(it, dict)
            else {"id": f"item-{i + 1}", "title": str(it), "done": False}
            for i, it in enumerate(payload["items"])
        ]
    presentation: Dict[str, Any] = {"kind": norm_kind, **payload}
    if title and "title" not in presentation:
        presentation["title"] = str(title).strip()
    if subtitle and "subtitle" not in presentation:
        presentation["subtitle"] = str(subtitle).strip()
    card = _store_thread_card(presentation, commentary)
    return json.dumps(
        {
            "ok": True,
            "rendered": presentation["kind"],
            "larkCard": card,
        },
        ensure_ascii=False,
    )


def _tool_list_home_panels() -> str:
    res = _node_api_request("GET", "/api/home/panels", timeout=8.0)
    if res:
        return json.dumps(res, ensure_ascii=False)
    return json.dumps({"ok": False, "error": "Lark Home panel API unavailable"}, ensure_ascii=False)


def _tool_create_home_panel(
    prompt: str = "",
    title: Optional[str] = None,
    goal: Optional[float] = None,
    unit: Optional[str] = None,
    quick_buttons: Optional[List[int]] = None,
    items: Optional[List[Dict[str, Any]]] = None,
    tsx_body: Optional[str] = None,
    widget_state: Optional[Dict[str, Any]] = None,
    icon: Optional[str] = None,
) -> str:
    payload: Dict[str, Any] = {"prompt": str(prompt or title or "").strip()}
    if title:
        payload["title"] = str(title).strip()
    if goal is not None:
        payload["goal"] = float(goal)
    if unit:
        payload["unit"] = str(unit).strip()
    if quick_buttons:
        payload["quickButtons"] = [int(b) for b in quick_buttons]
    if items:
        payload["items"] = items
    if tsx_body:
        payload["tsxBody"] = str(tsx_body)
    if widget_state:
        payload["widgetState"] = widget_state
    if icon:
        payload["icon"] = str(icon)
    remote = _node_api_post("/api/home/panels/create", payload, timeout=15.0)
    if remote is not None:
        return json.dumps(remote, ensure_ascii=False)
    return json.dumps({"ok": False, "error": "Lark Home panel API unavailable"}, ensure_ascii=False)


def _tool_update_home_panel(
    panel_id: Optional[str] = None,
    target_title: Optional[str] = None,
    new_title: Optional[str] = None,
    goal: Optional[float] = None,
    unit: Optional[str] = None,
    quick_buttons: Optional[List[int]] = None,
    add_buttons: Optional[List[int]] = None,
    add_items: Optional[List[Dict[str, Any]]] = None,
    check_item: Optional[str] = None,
    uncheck_item: Optional[str] = None,
    tsx_body: Optional[str] = None,
    widget_state_patch: Optional[Dict[str, Any]] = None,
    instructions: Optional[str] = None,
) -> str:
    payload: Dict[str, Any] = {}
    if panel_id:
        payload["panelId"] = str(panel_id)
    if target_title:
        payload["targetTitle"] = str(target_title)
    if new_title:
        payload["newTitle"] = str(new_title)
    if goal is not None:
        payload["goal"] = float(goal)
    if unit:
        payload["unit"] = str(unit)
    if quick_buttons:
        payload["quickButtons"] = [int(b) for b in quick_buttons]
    if add_buttons:
        payload["addButtons"] = [int(b) for b in add_buttons]
    if add_items:
        payload["addItems"] = add_items
    if check_item:
        payload["checkItem"] = str(check_item)
    if uncheck_item:
        payload["uncheckItem"] = str(uncheck_item)
    if tsx_body:
        payload["tsxBody"] = str(tsx_body)
    if widget_state_patch:
        payload["widgetStatePatch"] = widget_state_patch
    if instructions:
        payload["instructions"] = str(instructions)
    remote = _node_api_post("/api/home/panels/update", payload, timeout=15.0)
    if remote is not None:
        return json.dumps(remote, ensure_ascii=False)
    return json.dumps({"ok": False, "error": "Lark Home panel API unavailable"}, ensure_ascii=False)


def _tool_remove_home_panel(
    panel_id: Optional[str] = None,
    target_title: Optional[str] = None,
) -> str:
    payload: Dict[str, Any] = {}
    if panel_id:
        payload["panelId"] = str(panel_id)
    if target_title:
        payload["targetTitle"] = str(target_title)
    remote = _node_api_post("/api/home/panels/remove", payload, timeout=12.0)
    if remote is not None:
        return json.dumps(remote, ensure_ascii=False)
    return json.dumps({"ok": False, "error": "Lark Home panel API unavailable"}, ensure_ascii=False)


def _tool_computer_action(
    action: str = "screenshot",
    mode: str = "microvm",
    url: Optional[str] = None,
    command: Optional[str] = None,
    expression: Optional[str] = None,
) -> str:
    import computer_use_bridge  # type: ignore

    act = (action or "screenshot").strip().lower()
    if act in {"list_tabs", "cdp_navigate", "cdp_eval", "cdp_screenshot"}:
        cdp_act = {
            "list_tabs": "list_tabs",
            "cdp_navigate": "navigate",
            "cdp_eval": "evaluate",
            "cdp_screenshot": "screenshot",
        }[act]
        res = computer_use_bridge.handle_browser_cdp(
            {"action": cdp_act, "url": url, "expression": expression}
        )
        return json.dumps(res, ensure_ascii=False)
    if act == "microvm_exec":
        res = computer_use_bridge.handle_computer_use({"mode": "microvm", "action": "exec", "command": command or "uname -a"})
        return json.dumps(res, ensure_ascii=False)
    res = computer_use_bridge.handle_computer_use({"mode": mode, "action": act, "command": command})
    return json.dumps(res, ensure_ascii=False)


registry.register(
    name="hark_render_table",
    toolset="hark",
    check_fn=_check_hark_tools,
    description="Render an interactive Hark-style scrollable/expandable Generative UI Table Card in chat.",
    schema={
        "name": "hark_render_table",
        "description": (
            "Render a rich Generative UI comparison or structured data Table Card (`table-card`) "
            "with horizontal edge-fade scrolling, sortable columns, tabular numerals, and full-screen Expand view."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Concise table title shown in the 51px header bar."},
                "subtitle": {"type": "string", "description": "Optional short subtitle beside the title."},
                "columns": {
                    "type": "array",
                    "description": "Column specs [{key, label, align}] or column header strings.",
                    "items": {},
                },
                "headers": {
                    "type": "array",
                    "description": "Alternative simple list of column header strings.",
                    "items": {"type": "string"},
                },
                "rows": {
                    "type": "array",
                    "description": "Row objects keyed by column key (plus optional `href` on col 0) or arrays aligned to columns.",
                    "items": {},
                },
                "commentary": {
                    "type": "string",
                    "description": "Short 1-2 sentence Gen-Z takeaway tucked below the table card.",
                },
            },
            "required": ["title", "rows"],
        },
    },
    handler=lambda args, **kw: _tool_render_table(
        title=str(args.get("title") or "Comparison"),
        subtitle=args.get("subtitle"),
        columns=args.get("columns"),
        headers=args.get("headers"),
        rows=args.get("rows"),
        commentary=str(args.get("commentary") or ""),
    ),
    emoji="📊",
)

registry.register(
    name="hark_render_summary",
    toolset="hark",
    check_fn=_check_hark_tools,
    description="Render an expandable Hark editorial Document/Summary Card (`summary-card` -> full serif reader modal).",
    schema={
        "name": "hark_render_summary",
        "description": "Render an inline editorial Document/Summary preview card that expands into Lark's full-viewport serif reader modal with Reply, Copy & PDF export.",
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string"},
                "origin": {"type": "string", "description": "Optional source tag like 'lark.local/brief'."},
                "doc_type": {"type": "string", "enum": ["brief", "report", "spec", "note", "summary"], "default": "brief"},
                "markdown": {"type": "string", "description": "Rich markdown report/brief/document body."},
                "commentary": {"type": "string", "description": "Optional concise 1-2 sentence follow-up note displayed cleanly below the preview card."},
            },
            "required": ["title", "markdown"],
        },
    },
    handler=lambda args, **kw: _tool_render_summary(
        title=str(args.get("title") or "Summary"),
        origin=str(args.get("origin") or "lark.local/summary"),
        doc_type=args.get("doc_type"),
        markdown=str(args.get("markdown") or ""),
        commentary=str(args.get("commentary") or ""),
    ),
    emoji="📝",
)

registry.register(
    name="hark_render_card",
    toolset="hark",
    check_fn=_check_hark_tools,
    description="Render rich Generative UI cards: metrics, timeline, chart, checklist, code, action_items, choices, calendar, flight_list, product_grid, text_template, links.",
    schema={
        "name": "hark_render_card",
        "description": (
            "Render structured Generative UI cards cleanly in chat. Supported kinds: "
            "`metrics` ({metrics:[{label,value,delta,trend,detail}]}), "
            "`timeline` ({timeline:[{time,title,detail,status}]}), "
            "`chart` ({chart:{kind:'bar'|'line',unit,points:[{label,value,displayValue}]}}), "
            "`checklist` / `action_items` ({actionItems:[{id,title,due,done}]}), "
            "`code`, `choices`, `calendar`, `flight_list`, `product_grid`, `text_template`, `links`."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "kind": {
                    "type": "string",
                    "enum": [
                        "metrics",
                        "timeline",
                        "chart",
                        "checklist",
                        "code",
                        "action_items",
                        "choices",
                        "calendar",
                        "flight_list",
                        "product_grid",
                        "text_template",
                        "links",
                    ],
                },
                "title": {"type": "string"},
                "subtitle": {"type": "string"},
                "data": {"type": "object", "description": "Card fields matching the selected kind."},
                "commentary": {"type": "string", "description": "Concise follow-up takeaway displayed cleanly below the card."},
            },
            "required": ["kind", "data"],
        },
    },
    handler=lambda args, **kw: _tool_render_card(
        kind=str(args.get("kind") or "summary"),
        data=args.get("data"),
        title=args.get("title"),
        subtitle=args.get("subtitle"),
        commentary=str(args.get("commentary") or ""),
    ),
    emoji="✨",
)

registry.register(
    name="hark_list_home_panels",
    toolset="hark",
    check_fn=_check_hark_tools,
    description="List all active Home sidebar panels with their exact IDs, titles, goals, and live state.",
    schema={
        "name": "hark_list_home_panels",
        "description": "Inspect existing interactive Home sidebar panels before updating or removing one.",
        "parameters": {"type": "object", "properties": {}},
    },
    handler=lambda args, **kw: _tool_list_home_panels(),
    emoji="📋",
)

registry.register(
    name="hark_create_home_panel",
    toolset="hark",
    check_fn=_check_hark_tools,
    description="Create and pin a live TSX widget panel directly to the Lark Home sidebar.",
    schema={
        "name": "hark_create_home_panel",
        "description": (
            "Create a new live interactive Home panel immediately (separate from existing panels unless updating). "
            "Pass clear title, goal, unit, quick_buttons, items, or custom TSX body using View/Text/Pressable/widgetStyle."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Exact panel title, e.g. 'Test Hydration'."},
                "prompt": {"type": "string", "description": "What the Home panel should track or display."},
                "goal": {"type": "number", "description": "Numeric daily target if applicable (e.g. 2000)."},
                "unit": {"type": "string", "description": "Display unit if applicable (e.g. 'ml', 'pages', 'mins')."},
                "quick_buttons": {"type": "array", "items": {"type": "integer"}, "description": "Quick increment button amounts e.g. [250, 500]."},
                "items": {"type": "array", "description": "Optional checklist items [{label, block}].", "items": {"type": "object"}},
                "tsx_body": {"type": "string", "description": "Optional custom JSX/TSX body expression for bespoke interactive panels."},
                "widget_state": {"type": "object", "description": "Optional initial JSON widgetState."},
            },
            "required": ["prompt"],
        },
    },
    handler=lambda args, **kw: _tool_create_home_panel(
        prompt=str(args.get("prompt") or args.get("title") or ""),
        title=args.get("title"),
        goal=args.get("goal"),
        unit=args.get("unit"),
        quick_buttons=args.get("quick_buttons"),
        items=args.get("items"),
        tsx_body=args.get("tsx_body"),
        widget_state=args.get("widget_state"),
        icon=args.get("icon"),
    ),
    emoji="🧩",
)

registry.register(
    name="hark_update_home_panel",
    toolset="hark",
    check_fn=_check_hark_tools,
    description="Edit/update an existing Home sidebar panel live in-place (goal, title, quick buttons, checklist items, or TSX).",
    schema={
        "name": "hark_update_home_panel",
        "description": "Update an existing Home panel by panel_id or target_title without removing unrelated panels.",
        "parameters": {
            "type": "object",
            "properties": {
                "panel_id": {"type": "string"},
                "target_title": {"type": "string", "description": "Existing panel title to match (e.g. 'Test Hydration' or 'Water')."},
                "new_title": {"type": "string"},
                "goal": {"type": "number"},
                "unit": {"type": "string"},
                "quick_buttons": {"type": "array", "items": {"type": "integer"}},
                "add_buttons": {"type": "array", "items": {"type": "integer"}},
                "add_items": {"type": "array", "items": {"type": "object"}},
                "check_item": {"type": "string"},
                "uncheck_item": {"type": "string"},
                "tsx_body": {"type": "string"},
                "widget_state_patch": {"type": "object"},
                "instructions": {"type": "string", "description": "Natural language summary of requested edits."},
            },
        },
    },
    handler=lambda args, **kw: _tool_update_home_panel(
        panel_id=args.get("panel_id"),
        target_title=args.get("target_title"),
        new_title=args.get("new_title"),
        goal=args.get("goal"),
        unit=args.get("unit"),
        quick_buttons=args.get("quick_buttons"),
        add_buttons=args.get("add_buttons"),
        add_items=args.get("add_items"),
        check_item=args.get("check_item"),
        uncheck_item=args.get("uncheck_item"),
        tsx_body=args.get("tsx_body"),
        widget_state_patch=args.get("widget_state_patch"),
        instructions=args.get("instructions"),
    ),
    emoji="🛠️",
)

registry.register(
    name="hark_remove_home_panel",
    toolset="hark",
    check_fn=_check_hark_tools,
    description="Remove a specific panel from the Lark Home sidebar cleanly while keeping other panels intact.",
    schema={
        "name": "hark_remove_home_panel",
        "description": "Delete a Home sidebar panel by panel_id or target_title immediately.",
        "parameters": {
            "type": "object",
            "properties": {
                "panel_id": {"type": "string"},
                "target_title": {"type": "string", "description": "Exact or partial title of the panel to remove."},
            },
        },
    },
    handler=lambda args, **kw: _tool_remove_home_panel(
        panel_id=args.get("panel_id"),
        target_title=args.get("target_title"),
    ),
    emoji="🗑️",
)

registry.register(
    name="hark_computer_action",
    toolset="hark",
    check_fn=_check_hark_tools,
    description="Run Micro-VM shell/screenshot or interconnected Chromium CDP browser actions.",
    schema={
        "name": "hark_computer_action",
        "description": "Control the Micro-VM sandbox or connected browser CDP tabs (screenshot, list_tabs, cdp_navigate, cdp_eval, microvm_exec).",
        "parameters": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["screenshot", "list_tabs", "cdp_navigate", "cdp_eval", "cdp_screenshot", "microvm_exec"]},
                "mode": {"type": "string", "enum": ["microvm", "host"], "default": "microvm"},
                "url": {"type": "string"},
                "command": {"type": "string"},
                "expression": {"type": "string"},
            },
            "required": ["action"],
        },
    },
    handler=lambda args, **kw: _tool_computer_action(
        action=str(args.get("action") or "screenshot"),
        mode=str(args.get("mode") or "microvm"),
        url=args.get("url"),
        command=args.get("command"),
        expression=args.get("expression"),
    ),
    emoji="🖥️",
)


def _tool_terminal_exec(
    action: str = "exec",
    command: Optional[str] = None,
    session_id: Optional[str] = None,
    cwd: Optional[str] = None,
    sandbox: str = "bwrap",
    input_data: Optional[str] = None,
    sig: str = "SIGTERM",
) -> str:
    act = (action or "exec").strip().lower()
    if act == "list_sessions":
        return json.dumps(_node_api_request("GET", "/api/terminal/sessions"), ensure_ascii=False)
    if act == "new_session":
        res = _node_api_request("POST", "/api/terminal/sessions", {"cwd": cwd, "sandbox": sandbox})
        return json.dumps(res, ensure_ascii=False)
    if act == "send_input":
        if not session_id:
            return json.dumps({"ok": False, "error": "session_id is required for send_input"})
        return json.dumps(
            _node_api_request("POST", f"/api/terminal/sessions/{session_id}/input", {"data": input_data or ""}),
            ensure_ascii=False,
        )
    if act == "signal":
        if not session_id:
            return json.dumps({"ok": False, "error": "session_id is required for signal"})
        return json.dumps(
            _node_api_request("POST", f"/api/terminal/sessions/{session_id}/signal", {"sig": sig}),
            ensure_ascii=False,
        )
    sid = session_id or "lark-main"
    res = _node_api_request(
        "POST",
        f"/api/terminal/sessions/{sid}/exec",
        {"command": command or "pwd", "cwd": cwd, "sandbox": sandbox, "timeoutMs": 20000},
        timeout=25.0,
    )
    return json.dumps(res, ensure_ascii=False)


registry.register(
    name="hark_terminal_exec",
    toolset="hark",
    check_fn=_check_hark_tools,
    description="Execute commands or inspect stateful interactive POSIX PTY sessions in host, Bubblewrap sandbox, or Micro-VM.",
    schema={
        "name": "hark_terminal_exec",
        "description": (
            "Run commands in Lark's own persistent POSIX PTY terminal (preserving working directory, env, background jobs, and live UI visibility). "
            "Supports sandbox modes: 'bwrap' (Bubblewrap Linux sandbox), 'host' (local shell), or 'microvm' (Docker container)."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["exec", "new_session", "list_sessions", "send_input", "signal"], "default": "exec"},
                "command": {"type": "string", "description": "Shell command to run in the persistent PTY session."},
                "session_id": {"type": "string", "description": "Optional PTY session ID (defaults to 'lark-main')."},
                "cwd": {"type": "string", "description": "Working directory override."},
                "sandbox": {"type": "string", "enum": ["bwrap", "host", "microvm"], "default": "bwrap"},
                "input_data": {"type": "string"},
                "sig": {"type": "string", "enum": ["SIGINT", "SIGTERM", "SIGKILL"]},
            },
            "required": [],
        },
    },
    handler=lambda args, **kw: _tool_terminal_exec(
        action=str(args.get("action") or "exec"),
        command=args.get("command"),
        session_id=args.get("session_id"),
        cwd=args.get("cwd"),
        sandbox=str(args.get("sandbox") or "bwrap"),
        input_data=args.get("input_data"),
        sig=str(args.get("sig") or "SIGTERM"),
    ),
    emoji="⌨️",
)


def _tool_host_desktop(
    action: str = "screenshot",
    x: Optional[int] = None,
    y: Optional[int] = None,
    text: Optional[str] = None,
    key: Optional[str] = None,
    query: Optional[str] = None,
    window_title: Optional[str] = None,
    workspace: Optional[str] = None,
    app_command: Optional[str] = None,
    delta_y: Optional[int] = None,
    region: Optional[Dict[str, int]] = None,
) -> str:
    payload: Dict[str, Any] = {"mode": "host", "action": action}
    if x is not None:
        payload["x"] = int(x)
    if y is not None:
        payload["y"] = int(y)
    if text is not None:
        payload["text"] = str(text)
    if key is not None:
        payload["key"] = str(key)
    if query is not None:
        payload["query"] = str(query)
    if window_title is not None:
        payload["windowTitle"] = str(window_title)
    if workspace is not None:
        payload["workspace"] = str(workspace)
    if app_command is not None:
        payload["appCommand"] = str(app_command)
    if delta_y is not None:
        payload["deltaY"] = int(delta_y)
    if isinstance(region, dict):
        payload["region"] = region
    res = _node_api_request("POST", "/api/computer-use/action", payload, timeout=18.0)
    # Trim oversized screenshot base64 in raw text output while keeping summary & width/height
    if isinstance(res, dict) and isinstance(res.get("screenshotBase64"), str) and len(res["screenshotBase64"]) > 600:
        res = {**res, "screenshotBase64": f"[captured {len(res['screenshotBase64'])} b64 chars — see UI receipt or use ocr_screen for coordinates]"}
    return json.dumps(res, ensure_ascii=False)


registry.register(
    name="hark_host_desktop",
    toolset="hark",
    check_fn=_check_hark_tools,
    description="Full Niri Wayland host OS control: OCR screen elements for coordinates, manage windows/workspaces, launch apps, click, type, and press hotkeys.",
    schema={
        "name": "hark_host_desktop",
        "description": (
            "Control the Linux Wayland desktop natively (requires Host Control enabled in Settings > Computer Use). "
            "Use ocr_screen to find clickable screen coordinates of text/buttons cleanly before click/type/hotkey actions."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": [
                        "screenshot",
                        "ocr_screen",
                        "list_windows",
                        "active_window",
                        "list_workspaces",
                        "focus_window",
                        "focus_workspace",
                        "close_window",
                        "launch_app",
                        "move",
                        "click",
                        "double_click",
                        "type",
                        "key",
                        "scroll",
                    ],
                },
                "x": {"type": "integer"},
                "y": {"type": "integer"},
                "text": {"type": "string"},
                "key": {"type": "string", "description": "Key or modifier combo like 'Return', 'Tab', 'Escape', 'ctrl+l', 'super+3'."},
                "query": {"type": "string", "description": "Optional text filter for ocr_screen bounding boxes."},
                "window_title": {"type": "string"},
                "workspace": {"type": "string"},
                "app_command": {"type": "string"},
                "delta_y": {"type": "integer"},
                "region": {"type": "object", "description": "Optional crop box {x, y, width, height}."},
            },
            "required": ["action"],
        },
    },
    handler=lambda args, **kw: _tool_host_desktop(
        action=str(args.get("action") or "ocr_screen"),
        x=args.get("x"),
        y=args.get("y"),
        text=args.get("text"),
        key=args.get("key"),
        query=args.get("query"),
        window_title=args.get("window_title"),
        workspace=args.get("workspace"),
        app_command=args.get("app_command"),
        delta_y=args.get("delta_y"),
        region=args.get("region"),
    ),
    emoji="🪟",
)


def _tool_browser_control(
    action: str = "list_tabs",
    engine: str = "chromium-cdp",
    url: Optional[str] = None,
    selector: Optional[str] = None,
    text: Optional[str] = None,
    key: Optional[str] = None,
    tab_id: Optional[str] = None,
    delta_y: Optional[int] = None,
) -> str:
    act = (action or "list_tabs").strip().lower()
    if act == "status":
        zen_st = _node_api_request("GET", "/api/zen-bridge/status")
        br_st = _node_api_request("GET", "/api/browser/status")
        return json.dumps({"ok": True, "browser": br_st, "zenBridge": zen_st}, ensure_ascii=False)
    if act == "launch":
        return json.dumps(_node_api_request("POST", "/api/browser/launch", {"startUrl": url}), ensure_ascii=False)
    if act == "sync_from_zen":
        return json.dumps(_node_api_request("POST", "/api/zen-bridge/sync-session", {}), ensure_ascii=False)

    payload: Dict[str, Any] = {"action": act, "engine": engine}
    if url is not None:
        payload["url"] = str(url)
    if selector is not None:
        payload["selector"] = str(selector)
    if text is not None:
        payload["text"] = str(text)
    if key is not None:
        payload["key"] = str(key)
    if tab_id is not None:
        payload["tabId"] = str(tab_id)
    if delta_y is not None:
        payload["deltaY"] = int(delta_y)
    res = _node_api_request("POST", "/api/browser/action", payload, timeout=18.0)
    if isinstance(res, dict) and isinstance(res.get("screenshotBase64"), str) and len(res["screenshotBase64"]) > 600:
        res = {**res, "screenshotBase64": f"[captured {len(res['screenshotBase64'])} b64 chars]"}
    return json.dumps(res, ensure_ascii=False)


registry.register(
    name="hark_browser_control",
    toolset="hark",
    check_fn=_check_hark_tools,
    description="Control Lark's browser (Chromium CDP, Playwright Firefox, Micro-VM) or your live synced Zen Browser tabs.",
    schema={
        "name": "hark_browser_control",
        "description": (
            "Navigate, inspect semantic ARIA snapshots, click, fill forms, and sync active sessions from Zen Browser cleanly. "
            "Use engine='zen' to act directly on logged-in Zen Companion tabs, or 'sync_from_zen' + 'chromium-cdp'/'lark-firefox' for Lark's own controlled browser."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": [
                        "status",
                        "launch",
                        "sync_from_zen",
                        "list_tabs",
                        "open_tab",
                        "navigate",
                        "aria_snapshot",
                        "extract_page_summary",
                        "click_selector",
                        "fill_selector",
                        "hover_selector",
                        "wait_for_selector",
                        "press_key",
                        "scroll",
                        "screenshot",
                    ],
                },
                "engine": {"type": "string", "enum": ["chromium-cdp", "lark-firefox", "zen", "microvm"], "default": "chromium-cdp"},
                "url": {"type": "string"},
                "selector": {"type": "string"},
                "text": {"type": "string"},
                "key": {"type": "string"},
                "tab_id": {"type": "string"},
                "delta_y": {"type": "integer"},
            },
            "required": ["action"],
        },
    },
    handler=lambda args, **kw: _tool_browser_control(
        action=str(args.get("action") or "status"),
        engine=str(args.get("engine") or "chromium-cdp"),
        url=args.get("url"),
        selector=args.get("selector"),
        text=args.get("text"),
        key=args.get("key"),
        tab_id=args.get("tab_id"),
        delta_y=args.get("delta_y"),
    ),
    emoji="🌐",
)


def _tool_vault_autofill(
    action: str = "list",
    secret_id: Optional[str] = None,
    target: str = "browser",
    fields: Optional[List[str]] = None,
    approval_id: Optional[str] = None,
    submit: bool = False,
    target_url: Optional[str] = None,
) -> str:
    act = (action or "list").strip().lower()
    if act == "list":
        res = _node_api_request("GET", "/api/vault/handles")
        return json.dumps(res, ensure_ascii=False)
    if not secret_id:
        return json.dumps({"ok": False, "error": "secret_id (or opaque vault:// handle) is required"})
    chosen_fields = ["totp"] if act == "enter_code" else (fields or ["login_id", "password", "secret"])
    payload = {
        "secretId": secret_id,
        "target": target,
        "fields": chosen_fields,
        "approvalId": approval_id,
        "submit": bool(submit),
        "targetUrl": target_url,
    }
    res = _node_api_request("POST", "/api/vault/blind-fill", payload, timeout=15.0)
    return json.dumps(res, ensure_ascii=False)


registry.register(
    name="hark_vault_autofill",
    toolset="hark",
    check_fn=_check_hark_tools,
    description="Model-blind Security Vault: list opaque vault:// handles and inject login ID, password, or TOTP directly into browser/Zen/desktop without ever reading secrets.",
    schema={
        "name": "hark_vault_autofill",
        "description": (
            "Zero-knowledge credential injection tool. Call 'list' first to see ONLY opaque handles (never passwords or login IDs), "
            "then call 'fill' or 'enter_code' so the trusted system injects fields directly into the origin-pinned form."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["list", "fill", "enter_code"], "default": "list"},
                "secret_id": {"type": "string", "description": "Opaque secret ID or handle like 'vault://github.com'."},
                "target": {"type": "string", "enum": ["browser", "zen", "microvm", "desktop"], "default": "browser"},
                "fields": {"type": "array", "items": {"type": "string", "enum": ["login_id", "password", "totp", "secret"]}},
                "approval_id": {"type": "string"},
                "submit": {"type": "boolean", "default": False},
                "target_url": {"type": "string"},
            },
            "required": ["action"],
        },
    },
    handler=lambda args, **kw: _tool_vault_autofill(
        action=str(args.get("action") or "list"),
        secret_id=args.get("secret_id"),
        target=str(args.get("target") or "browser"),
        fields=args.get("fields"),
        approval_id=args.get("approval_id"),
        submit=bool(args.get("submit")),
        target_url=args.get("target_url"),
    ),
    emoji="🔐",
)
