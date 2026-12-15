"""Mark Launch Capabilities Toolset for Mark Core (Anvaya.sh headless Mark fork).

Registers Mark's launch tools into the central Mark tool registry under the
``mark`` toolset so any model session running via Mark Core + Google Antigravity
can invoke Handoff², Wide Research, Specialties, Secured Vault Approvals,
Memory Dream, Outbound Calls, and Interactive Pages.
"""

from __future__ import annotations

import contextvars
import copy
import json
import logging
import os
import re
import sys
import urllib.error
import urllib.request
from contextlib import contextmanager
from typing import Any, Dict, List, Optional
from urllib.parse import quote, urlparse

from tools.registry import registry

logger = logging.getLogger(__name__)


NODE_API_MAX_RESPONSE_CHARS = 5 * 1024 * 1024


def _read_bounded_text(resp: Any) -> Optional[str]:
    """Read a Node response body, refusing bodies over the cap.

    The real Node peer always sends Content-Length, so an oversized
    declared length is rejected before the body is read. The body is
    otherwise read in bounded chunks and abandoned as soon as the cap
    is exceeded, so a peer that omits the header cannot force an
    unbounded allocation before the check. Returns None when the cap
    is exceeded, so callers surface an honest failure and never a
    truncated success."""
    headers = getattr(resp, "headers", None) or getattr(resp, "hdrs", None)
    if headers is not None:
        try:
            declared = int(headers.get("Content-Length") or 0)
        except (TypeError, ValueError, AttributeError):
            declared = 0
        if declared > NODE_API_MAX_RESPONSE_CHARS:
            return None
    chunks: List[Any] = []
    total = 0
    while True:
        try:
            chunk = resp.read(65536)
        except TypeError:
            # Legacy fakes expose a no-argument read(); fall back to a
            # single read and apply the same cap to its result.
            chunk = resp.read()
            if chunk:
                if len(chunk) > NODE_API_MAX_RESPONSE_CHARS:
                    return None
                chunks.append(chunk)
            break
        if not chunk:
            break
        total += len(chunk)
        if total > NODE_API_MAX_RESPONSE_CHARS:
            return None
        chunks.append(chunk)
    if not chunks:
        return ""
    if isinstance(chunks[0], (bytes, bytearray)):
        return b"".join(bytes(c) for c in chunks).decode("utf-8", errors="replace")
    return "".join(str(c) for c in chunks)


def _node_api_request(
    method: str,
    path: str,
    payload: Optional[Dict[str, Any]] = None,
    timeout: float = 15.0,
    headers: Optional[Dict[str, str]] = None,
    opener: Any = None,
) -> Dict[str, Any]:
    base = os.environ.get("MARK_API_URL", "http://127.0.0.1:3100").rstrip("/")
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    # Extra headers (e.g. the per-request CUA token) travel only on this
    # request; they are never logged here.
    req_headers = dict(headers) if headers else {}
    if payload is not None:
        req_headers.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(f"{base}{path}", data=data, headers=req_headers, method=method.upper())
    open_fn = opener.open if opener is not None else urllib.request.urlopen
    try:
        with open_fn(req, timeout=timeout) as resp:
            raw = _read_bounded_text(resp)
            if raw is None:
                return {
                    "ok": False,
                    "code": "response_too_large",
                    "error": f"Mark API response exceeded the {NODE_API_MAX_RESPONSE_CHARS}-byte limit; refusing a truncated result.",
                }
            parsed = json.loads(raw) if raw else {}
            if isinstance(parsed, dict):
                return parsed
            # A non-object 2xx body confirms nothing about the operation
            # the caller asked for; never rebrand it as ok=True.
            return {
                "ok": False,
                "error": "Mark API returned a non-object response; refusing to treat it as success.",
                "code": "non_object_response",
                "data": parsed,
            }
    except urllib.error.HTTPError as exc:
        raw_err = _read_bounded_text(exc) or ""
        try:
            exc.close()
        except Exception:
            pass
        try:
            err_obj = json.loads(raw_err)
            if isinstance(err_obj, dict):
                # An HTTP error status is a failure no matter what the
                # body claims: ok/httpStatus are forced after the merge
                # so a body cannot rebrand a 4xx/5xx as success.
                merged = {**err_obj, "ok": False, "httpStatus": exc.code}
                merged.setdefault("error", raw_err or str(exc))
                return merged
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


def _result_is_failure(res: Any) -> bool:
    """True when a Node result explicitly reports failure (ok=False or an
    HTTP error status). Missing ok on a 2xx body is not a failure."""
    if not isinstance(res, dict):
        return True
    if res.get("ok") is False:
        return True
    try:
        return int(res.get("httpStatus") or 0) >= 400
    except (TypeError, ValueError):
        return False


def _bounded_limit(value: Any, default: int, maximum: int) -> int:
    """Clamp a model-supplied result limit to 1..maximum (default on junk)."""
    if isinstance(value, bool):
        return default
    try:
        numeric = int(value)
    except (TypeError, ValueError, OverflowError):
        return default
    return max(1, min(maximum, numeric))


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Privileged-transport guard: never follow redirects, so a credential
    header (X-Mark-CUA-Token) can never be forwarded to a redirect target."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: ARG002
        return None


def _build_cua_opener():
    """Opener for the token-bearing loopback transport: empty ProxyHandler
    (environment proxies are ignored, so the token cannot leak via a proxy)
    plus no-redirect handling. A 3xx response surfaces as an HTTPError
    result instead of being followed."""
    return urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        _NoRedirectHandler(),
    )


def _make_card(presentation: Dict[str, Any], commentary: str = "") -> Dict[str, Any]:
    return {"content": commentary.strip(), "presentation": presentation}


def _check_mark_tools() -> bool:
    return True


# --- Scoped CUA (computer-use agent) execution ------------------------------
# A CUA run is a durable task run authorized by Node (hostControlAllowed=true)
# carrying a per-request token. The token lives only in a ContextVar bound for
# that run's agent turn (see cua_run_scope; entered from mark_api); it is
# never part of a tool schema, tool arguments, prompts, results, or logs.
# ContextVars propagate through the agent's daemon thread-pool
# (copy_context at submit), so concurrent tool batches keep their own run's
# scope and concurrent runs on other threads never see each other's token.

CUA_ALLOWED_ACTIONS = frozenset({
    "capabilities", "screenshot", "ocr_screen", "active_window",
    "list_windows", "list_workspaces", "move", "click", "double_click",
    "type", "key", "scroll", "open_editor",
})
_CUA_ALLOWED_REGISTRY_TOOLS = frozenset({"mark_host_desktop", "todo_list"})
_CUA_INLINE_ALLOWED = frozenset({"todo_list"})
_CUA_FORBIDDEN_ARG_KEYS = frozenset({
    "cuaToken", "cua_token", "token", "authorization", "apiKey", "api_key",
    "url", "endpoint", "headers", "mode", "command", "sandbox", "session_id",
})
_CUA_RESPONSE_STRIP_KEYS = frozenset({
    "imageBase64", "screenshotBase64", "token", "cuaToken", "authorization",
    "apiKey", "api_key",
})
_CUA_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_CUA_MAX_DATA_CHARS = 48000


class _CuaScope:
    """One run's CUA credentials. The token is used only as a request header
    to Node and is never returned to the model."""

    __slots__ = ("token", "task_run_id")

    def __init__(self, token: str, task_run_id: Optional[str] = None) -> None:
        self.token = token
        self.task_run_id = task_run_id


_CUA_SCOPE: contextvars.ContextVar[Optional[_CuaScope]] = contextvars.ContextVar(
    "mark_cua_scope", default=None
)


def current_cua_scope() -> Optional[_CuaScope]:
    return _CUA_SCOPE.get()


def cua_scope_active() -> bool:
    return _CUA_SCOPE.get() is not None


class _TurnScope:
    """Per-turn Full Access flag, bound by mark_api around every agent run.

    This is the per-turn authority for host routes: live Node preferences
    alone are not enough, because a dedicated non-Full-Access turn must not
    drive the host even when the global preference is on."""

    __slots__ = ("host_control_allowed", "session_id")

    def __init__(
        self, host_control_allowed: bool, session_id: Optional[str] = None
    ) -> None:
        self.host_control_allowed = bool(host_control_allowed)
        self.session_id = str(session_id) if session_id else None


_TURN_SCOPE: contextvars.ContextVar[Optional[_TurnScope]] = contextvars.ContextVar(
    "mark_turn_scope", default=None
)


def _turn_host_control_allowed() -> Optional[bool]:
    """True/False inside an agent turn, None outside one (direct calls)."""
    scope = _TURN_SCOPE.get()
    return None if scope is None else scope.host_control_allowed


@contextmanager
def mark_turn_scope(*, host_control_allowed: bool, session_id: Optional[str] = None):
    token = _TURN_SCOPE.set(_TurnScope(host_control_allowed, session_id))
    try:
        yield
    finally:
        _TURN_SCOPE.reset(token)


def _host_control_denied(tool_name: str) -> str:
    return json.dumps({
        "ok": False,
        "error": f"'{tool_name}' requires Full Access (hostControlAllowed) for this turn.",
        "code": "host_control_not_allowed",
        "tool": tool_name,
    }, ensure_ascii=False)


def _cua_denied(tool_name: str, message: Optional[str] = None) -> str:
    return json.dumps({
        "ok": False,
        "error": message or f"'{tool_name}' is not available in a CUA run. Only mark_host_desktop (and todo_list planning) may run.",
        "code": "cua_tool_denied",
        "tool": tool_name,
    }, ensure_ascii=False)


@contextmanager
def cua_run_scope(token: str, task_run_id: Optional[str] = None):
    """Bind the per-request CUA token for exactly one agent turn.

    Fail-closed: a missing/blank token raises instead of entering an
    unscoped context. The token is reset on exit, so no other thread or
    later turn can inherit it."""
    if not isinstance(token, str) or not token.strip():
        raise ValueError("CUA token is required")
    install_cua_execution_guards()
    reset_token = _CUA_SCOPE.set(_CuaScope(token.strip(), task_run_id))
    try:
        yield
    finally:
        _CUA_SCOPE.reset(reset_token)


def install_cua_execution_guards() -> None:
    """Idempotently wrap the execution seams a model tool call can reach.

    Outside a CUA scope both wrappers are pure pass-throughs, so normal
    runs are unchanged. Inside a scope, every registry tool except
    mark_host_desktop/todo_list and every inline agent-level tool except
    todo_list is denied before its handler runs — regardless of the tool
    name or arguments the model supplied, and including calls arriving via
    the tool_search bridge, execute_code's tool bridge, connector batches,
    or invoke_tool. delegate_task's sequential path bypasses both seams;
    mark_api replaces that one method on CUA agents."""
    install_cua_schema_rewriter()
    if not getattr(registry, "_mark_cua_dispatch_guarded", False):
        _orig_dispatch = registry.dispatch

        def _guarded_dispatch(name, args=None, *rest, **kwargs):
            if cua_scope_active() and name not in _CUA_ALLOWED_REGISTRY_TOOLS:
                return _cua_denied(str(name))
            if (
                not cua_scope_active()
                and _turn_host_control_allowed() is False
                and name == "mark_host_desktop"
            ):
                return _host_control_denied(str(name))
            return _orig_dispatch(name, args, *rest, **kwargs)

        registry.dispatch = _guarded_dispatch  # type: ignore[method-assign]
        registry._mark_cua_dispatch_guarded = True  # type: ignore[attr-defined]
    try:
        from agent.inline_tool_executors import INLINE_TOOL_EXECUTORS
    except Exception:
        return
    for _name in list(INLINE_TOOL_EXECUTORS.keys()):
        if _name in _CUA_INLINE_ALLOWED:
            continue
        _orig_executor = INLINE_TOOL_EXECUTORS[_name]
        if getattr(_orig_executor, "_mark_cua_guarded", False):
            continue

        def _make_guarded(orig, tool_name):
            def _guarded_executor(agent, args, ctx):
                if cua_scope_active():
                    return _cua_denied(tool_name)
                return orig(agent, args, ctx)

            _guarded_executor._mark_cua_guarded = True  # type: ignore[attr-defined]
            return _guarded_executor

        INLINE_TOOL_EXECUTORS[_name] = _make_guarded(_orig_executor, _name)


_CUA_ACTION_ORDER = [
    "capabilities", "open_editor", "screenshot", "ocr_screen",
    "active_window", "list_windows", "list_workspaces", "move", "click",
    "double_click", "type", "key", "scroll",
]
_CUA_LEGACY_ONLY_PROPS = ("window_title", "workspace", "app_command", "delta_y")


def _rewrite_host_desktop_for_cua(td: dict, available: set):
    """Scoped schema for CUA selections only.

    Fires when the resolved tool set is exactly the CUA selection
    (mark_host_desktop, optionally plus todo_list) — the shape the
    mark-cua toolset produces. Normal selections keep the full legacy
    schema untouched, and the registry entry schema is never mutated
    (deep copy), so concurrent normal turns keep their tool availability
    and mid-loop tools[] refreshes on a CUA agent re-derive the same
    scoped schema from its pinned enabled_toolsets."""
    if not ({"mark_host_desktop"} <= set(available) <= {"mark_host_desktop", "todo_list"}):
        return td
    scoped = copy.deepcopy(td)
    fn = scoped.get("function") or {}
    params = fn.get("parameters") or {}
    props = params.get("properties") or {}
    for legacy_prop in _CUA_LEGACY_ONLY_PROPS:
        props.pop(legacy_prop, None)
    action_schema = dict(props.get("action") or {"type": "string"})
    action_schema["enum"] = list(_CUA_ACTION_ORDER)
    props["action"] = action_schema
    props.setdefault("button", {"type": "string", "enum": ["left", "right", "middle"], "description": "Mouse button for click/double_click (default left)."})
    props.setdefault("dx", {"type": "integer", "description": "Horizontal scroll delta."})
    props.setdefault("dy", {"type": "integer", "description": "Vertical scroll delta."})
    params["properties"] = props
    params["required"] = ["action"]
    fn["parameters"] = params
    fn["description"] = (
        "Scoped CUA host desktop for an authorized task run. Allowed actions only: "
        "capabilities (call first), screenshot, ocr_screen, active_window, list_windows, "
        "list_workspaces, move, click, double_click, type, key, scroll, and open_editor "
        "only when capabilities lists it. open_editor takes no arguments and opens an "
        "independent Mark-managed blank editor — use it only when the user explicitly "
        "wants editing/a new editor, never for arbitrary app launching, and verify focus "
        "with active_window/ocr_screen instead of assuming typing lands there. "
        "Observe before acting and verify after every action; screenshot text results "
        "omit pixels, so use ocr_screen for text/coordinates. Never solve "
        "CAPTCHA/verification challenges: stop and hand control back to the user."
    )
    scoped["function"] = fn
    return scoped


def install_cua_schema_rewriter() -> None:
    """Register the CUA schema rewriter with tools.schemas if that module is
    already loaded. Deliberately never imports it: importing schemas while
    mark_tools itself is still initializing (tool discovery) would be
    circular. mark_api._ensure_mark_cua_toolset loads schemas at runtime
    and calls this before any CUA agent is constructed; the guard
    installers re-call it harmlessly thereafter."""
    schemas_mod = sys.modules.get("tools.schemas")
    if schemas_mod is None:
        return
    rewriters = getattr(schemas_mod, "_DYNAMIC_SCHEMA_REWRITERS", None)
    if isinstance(rewriters, dict) and rewriters.get("mark_host_desktop") is None:
        rewriters["mark_host_desktop"] = _rewrite_host_desktop_for_cua


install_cua_execution_guards()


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
            if _result_is_failure(remote):
                return json.dumps({**remote, "ok": False, "executed": False}, ensure_ascii=False)
            if remote.get("ok") is True and str(remote.get("id") or "").strip():
                return json.dumps(remote, ensure_ascii=False)
            # A success-shaped body with no execution receipt (no id)
            # confirms nothing was run; say so instead of passing it on.
            return json.dumps(
                {
                    **remote,
                    "ok": False,
                    "executed": False,
                    "reason": "unconfirmed_execution",
                    "error": str(remote.get("error") or "Mark API did not confirm execution; batch was NOT executed."),
                },
                ensure_ascii=False,
            )
        # execute was requested but Node is unreachable: never let a
        # bare plan read as an executed batch.
        return json.dumps(
            {
                **plan,
                "ok": False,
                "executed": False,
                "error": "Mark API unreachable; batch was NOT executed.",
            },
            ensure_ascii=False,
        )
    if execute and plan.get("requiresApproval"):
        return json.dumps(
            {
                **plan,
                "executed": False,
                "reason": "approval_required",
                "error": "Batch requires approval and was NOT executed.",
            },
            ensure_ascii=False,
        )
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
    if not isinstance(result, dict):
        return json.dumps(
            {"ok": False, "error": "Wide Research returned an unreadable result", "reason": "unconfirmed_research"},
            ensure_ascii=False,
        )
    results = result.get("results")
    if not isinstance(results, list) or not any(
        isinstance(r, dict) and r.get("status") == "ok" for r in results
    ):
        # The local engine reports ok=True even when every topic is a
        # fallback synthesis; with no live-source topic nothing was
        # actually confirmed.
        return json.dumps(
            {
                **result,
                "ok": False,
                "reason": "wide_research_incomplete",
                "error": "Wide Research completed with no live-source results; findings are NOT confirmed.",
            },
            ensure_ascii=False,
        )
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
        remote = _node_api_post("/api/specialties", saved, timeout=5.0)
        result: Dict[str, Any] = {"ok": True, "specialty": saved}
        if _result_is_failure(remote):
            # The local save is real, but the Node copy did not land:
            # say so instead of letting ok=True imply full sync.
            result["synced"] = False
            result["syncError"] = (
                str(remote.get("error"))
                if isinstance(remote, dict) and remote.get("error")
                else "Mark API unreachable or rejected the sync; specialty saved locally only and was NOT synced."
            )
        else:
            result["synced"] = True
        return json.dumps(result, ensure_ascii=False)
    items = handoff_engine.list_specialties()
    if not isinstance(items, list):
        return json.dumps(
            {"ok": False, "error": "Specialties list returned an unreadable result", "reason": "unconfirmed_specialties"},
            ensure_ascii=False,
        )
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
        not_requested = {
            "kind": kind,
            "title": title,
            "description": description or title,
            "domain": domain,
            "secretId": secret_id,
            "status": "not_requested",
        }
        approval = remote.get("approval") if isinstance(remote, dict) else None
        confirmed = (
            isinstance(approval, dict)
            and bool(str(approval.get("id") or "").strip() or str(approval.get("status") or "").strip())
            and not _result_is_failure(remote)
        )
        if confirmed:
            return json.dumps({**remote, "ok": True}, ensure_ascii=False)
        if _result_is_failure(remote):
            failure = {**remote, "ok": False, "delivery": "not_requested"}
            if not isinstance(remote.get("approval"), dict):
                failure["approval"] = not_requested
            return json.dumps(failure, ensure_ascii=False)
        # Success-shaped but no approval record came back: no approval
        # exists anywhere, so reporting one would invent consent state.
        return json.dumps(
            {
                **remote,
                "ok": False,
                "delivery": "not_requested",
                "reason": "unconfirmed_approval",
                "error": str(remote.get("error") or "Mark API did not confirm an approval was requested; approval was NOT requested."),
                "approval": not_requested,
            },
            ensure_ascii=False,
        )
    # Honest failure (same pattern as mark_phone_call): with Node
    # unreachable no approval record exists anywhere, so reporting a
    # fabricated pending approval would invent user consent state.
    return json.dumps(
        {
            "ok": False,
            "delivery": "not_requested",
            "error": "Mark API unreachable; approval was NOT requested.",
            "approval": {
                "kind": kind,
                "title": title,
                "description": description or title,
                "domain": domain,
                "secretId": secret_id,
                "status": "not_requested",
            },
        },
        ensure_ascii=False,
    )


def _tool_scan_proactive_actions() -> str:
    return json.dumps(_node_api_request("POST", "/api/proactive-actions/scan", {}, timeout=30.0), ensure_ascii=False)


def _tool_schedule_paced_followups(conversation_id: str = "", title: str = "", steps=None) -> str:
    payload = {"conversationId": conversation_id or "conv-main", "title": title, "steps": steps or []}
    return json.dumps(_node_api_request("POST", "/api/paced-followups/schedule", payload, timeout=10.0), ensure_ascii=False)


def _tool_text_status() -> str:
    return json.dumps(_node_api_request("GET", "/api/text/status", timeout=10.0), ensure_ascii=False)


def _tool_scan_spending_watch() -> str:
    return json.dumps(_node_api_request("POST", "/api/spending-watch/scan", {}, timeout=15.0), ensure_ascii=False)


def _tool_memory_dream() -> str:
    import handoff_engine  # type: ignore

    remote = _node_api_post("/api/memory/dream", {}, timeout=70.0)
    if remote is not None:
        return json.dumps(remote, ensure_ascii=False)
    snapshot = handoff_engine.memory_dream_snapshot()
    if not isinstance(snapshot, dict):
        return json.dumps(
            {"ok": False, "error": "Memory Dream snapshot returned an unreadable result", "reason": "unconfirmed_memory_dream"},
            ensure_ascii=False,
        )
    # The snapshot is real local counts, but consolidation did not run;
    # never let it read as a completed Memory Dream.
    return json.dumps(
        {
            **snapshot,
            "ok": False,
            "degraded": True,
            "reason": "memory_dream_not_run",
            "error": "Mark API unreachable; Memory Dream consolidation did NOT run. Local snapshot only.",
        },
        ensure_ascii=False,
    )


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
        call = remote.get("call") if isinstance(remote, dict) else None
        confirmed = (
            isinstance(call, dict)
            and bool(str(call.get("id") or "").strip() or str(call.get("status") or "").strip())
            and not _result_is_failure(remote)
        )
        if confirmed:
            return json.dumps(remote, ensure_ascii=False)
        queued_call = {
            "targetName": target_name,
            "purpose": purpose,
            "phoneNumber": phone_number,
            "status": "queued",
        }
        if _result_is_failure(remote):
            failure = {**remote, "ok": False, "delivery": "queued"}
            if not isinstance(remote.get("call"), dict):
                failure["call"] = queued_call
            return json.dumps(failure, ensure_ascii=False)
        # Success-shaped but no call record came back: nothing was
        # placed, so say so instead of passing the shape on.
        return json.dumps(
            {
                **remote,
                "ok": False,
                "delivery": "queued",
                "reason": "unconfirmed_call",
                "error": str(remote.get("error") or "Mark API did not confirm a call was placed; call was NOT placed."),
                "call": queued_call,
            },
            ensure_ascii=False,
        )
    return json.dumps(
        {
            "ok": False,
            "delivery": "queued",
            "error": "Mark API unreachable; call was NOT placed.",
            "call": {
                "targetName": target_name,
                "purpose": purpose,
                "phoneNumber": phone_number,
                "status": "queued",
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
    if (
        isinstance(remote, dict)
        and not _result_is_failure(remote)
        and isinstance(remote.get("project"), dict)
        and str(remote["project"].get("id") or "").strip()
    ):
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
    if isinstance(remote, dict):
        # Node answered but did not confirm a created project (including
        # an explicit rejection): pass its failure through, never
        # rebrand it as ok=True with no project behind it.
        failure = {**remote, "ok": False}
        failure.setdefault("error", "Mark API did not confirm the page was created")
        return json.dumps(failure, ensure_ascii=False)
    return json.dumps(
        {
            "ok": False,
            "delivery": "not_created",
            "error": "Mark API unreachable; page was NOT created.",
            "title": title,
        },
        ensure_ascii=False,
    )


registry.register(
    name="mark_handoff_batch",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Plan or execute a Handoff² batched browser/Micro-VM automation sequence.",
    schema={
        "name": "mark_handoff_batch",
        "description": (
            "Plan or execute a Mark Handoff² batched action sequence (navigate, fill, "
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
    name="mark_run_wide_research",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Fan out a research query across parallel topics into a structured matrix.",
    schema={
        "name": "mark_run_wide_research",
        "description": "Execute Mark Wide Research across up to 6 parallel topics and return structured comparison evidence.",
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
    name="mark_save_specialty",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="List or persist reusable Handoff² Specialty automation workflows.",
    schema={
        "name": "mark_save_specialty",
        "description": "Save or list reusable Handoff² Specialty workflows under ~/.mark/specialties/.",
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
    name="mark_vault_request_approval",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Request explicit Secured by Mark approval before filling secrets, paying, or calling gated devices.",
    schema={
        "name": "mark_vault_request_approval",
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
    name="mark_scan_proactive_actions",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Scan memories, mail, wallet and open items for grounded proactive Action Button cards.",
    schema={
        "name": "mark_scan_proactive_actions",
        "description": "Run the proactive Action Buttons scan and pin any grounded cards to Home. Returns the created cards.",
        "parameters": {"type": "object", "properties": {}, "required": []},
    },
    handler=lambda args, **kw: _tool_scan_proactive_actions(),
    emoji="⚡",
)

registry.register(
    name="mark_schedule_paced_followups",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Schedule a paced multi-step follow-up chain in a conversation.",
    schema={
        "name": "mark_schedule_paced_followups",
        "description": "Schedule up to 8 paced follow-up steps (each {label, prompt, delayMs?}) that run one per scheduler tick at their due times.",
        "parameters": {
            "type": "object",
            "properties": {
                "conversation_id": {"type": "string"},
                "title": {"type": "string"},
                "steps": {"type": "array", "items": {"type": "object", "properties": {"label": {"type": "string"}, "prompt": {"type": "string"}, "delayMs": {"type": "number"}}, "required": ["prompt"]}},
            },
            "required": ["steps"],
        },
    },
    handler=lambda args, **kw: _tool_schedule_paced_followups(
        conversation_id=str(args.get("conversation_id") or ""),
        title=str(args.get("title") or ""),
        steps=args.get("steps"),
    ),
    emoji="⏳",
)

registry.register(
    name="mark_text_status",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Report text-channel configuration and queued outbound count.",
    schema={
        "name": "mark_text_status",
        "description": "Check whether the text (iMessage/RCS-style) channel provider is configured and how many outbound texts are queued undelivered.",
        "parameters": {"type": "object", "properties": {}, "required": []},
    },
    handler=lambda args, **kw: _tool_text_status(),
    emoji="💬",
)

registry.register(
    name="mark_scan_spending_watch",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Scan wallet spending for bill spikes and recurring subscriptions; pin Action Button cards.",
    schema={
        "name": "mark_scan_spending_watch",
        "description": "Analyse wallet transactions for sudden increases and recurring charges and pin proactive Action Button cards for review/cancel/follow-up.",
        "parameters": {"type": "object", "properties": {}, "required": []},
    },
    handler=lambda args, **kw: _tool_scan_spending_watch(),
    emoji="🧾",
)

registry.register(
    name="mark_memory_dream",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Run Memory Dream consolidation across stored memories, projects, and Specialties.",
    schema={
        "name": "mark_memory_dream",
        "description": "Consolidate duplicate memories, extract recurring patterns as candidate memories, and update the Home Proactivity insight card.",
        "parameters": {"type": "object", "properties": {}, "required": []},
    },
    handler=lambda args, **kw: _tool_memory_dream(),
    emoji="🌙",
)

registry.register(
    name="mark_phone_call",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Initiate an approval-aware outbound Mark Voice call plan and transcript log.",
    schema={
        "name": "mark_phone_call",
        "description": "Create and optionally approval-gate an outbound Mark Voice phone call session.",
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
    name="mark_create_page",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Create a shareable Mark Project / interactive Page at /site/:projectId.",
    schema={
        "name": "mark_create_page",
        "description": "Create or register a shareable interactive Page under Mark Projects (/site/:projectId).",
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
        title=str(args.get("title") or "Interactive Mark Page"),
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
    card = _make_card(presentation, commentary)
    return json.dumps(
        {
            "ok": True,
            "rendered": "table",
            "title": table_payload["title"],
            "columnsCount": len(norm_cols),
            "rowsCount": len(norm_rows),
            "markCard": card,
        },
        ensure_ascii=False,
    )


def _tool_render_summary(
    title: str,
    markdown: str,
    origin: str = "mark.local/summary",
    doc_type: Optional[str] = None,
    commentary: str = "",
) -> str:
    presentation: Dict[str, Any] = {
        "kind": "summary",
        "title": str(title or "Summary").strip(),
        "origin": str(origin or "mark.local/summary").strip(),
        "markdown": str(markdown or "").strip(),
    }
    if doc_type:
        presentation["docType"] = str(doc_type).strip().lower()
    card = _make_card(presentation, commentary)
    return json.dumps(
        {
            "ok": True,
            "rendered": "summary",
            "title": presentation["title"],
            "markCard": card,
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
    card = _make_card(presentation, commentary)
    return json.dumps(
        {
            "ok": True,
            "rendered": presentation["kind"],
            "markCard": card,
        },
        ensure_ascii=False,
    )


def _tool_recall_session(
    query: str = "",
    conversation_id: Optional[str] = None,
    date_hint: Optional[str] = None,
    limit: int = 3,
) -> str:
    payload: Dict[str, Any] = {
        "query": str(query or ""),
        "limit": _bounded_limit(limit, 3, 20),
    }
    if conversation_id:
        payload["conversationId"] = str(conversation_id)
    if date_hint:
        payload["dateHint"] = str(date_hint)
    res = _node_api_request("POST", "/api/conversations/recall", payload, timeout=10.0)
    return json.dumps(res, ensure_ascii=False)


registry.register(
    name="mark_recall_session",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Search and read exact messages from a specific past chat session (e.g. yesterday's shopping list or earlier project discussion).",
    schema={
        "name": "mark_recall_session",
        "description": (
            "Inspect individual past conversations when compressed session précis or memories aren't granular enough "
            "(for example: 'what did I tell you yesterday for which things to buy' or recalling a specific conversation_id)."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Keywords or topic to find inside previous chat sessions."},
                "conversation_id": {"type": "string", "description": "Optional specific session ID from the compressed précis index."},
                "date_hint": {"type": "string", "description": "Optional date hint like 'yesterday', 'today', or 'YYYY-MM-DD'."},
                "limit": {"type": "integer", "default": 3},
            },
            "required": [],
        },
    },
    handler=lambda args, **kw: _tool_recall_session(
        query=str(args.get("query") or ""),
        conversation_id=args.get("conversation_id"),
        date_hint=args.get("date_hint"),
        limit=args.get("limit"),
    ),
    emoji="🕰️",
)


def _tool_save_memory(content: str = "") -> str:
    fact = content.strip()
    if not fact:
        return json.dumps({"ok": False, "error": "Memory content is required"})
    res = _node_api_request("POST", "/api/memory", {"content": fact}, timeout=8.0)
    if res.get("error") or res.get("ok") is False or res.get("httpStatus", 200) >= 400:
        return json.dumps({**res, "ok": False}, ensure_ascii=False)
    if not isinstance(res.get("memory"), dict):
        return json.dumps({"ok": False, "error": "Mark memory did not confirm the save"})
    return json.dumps({"ok": True, "memory": res["memory"]}, ensure_ascii=False)


registry.register(
    name="mark_save_memory",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Save a user-requested durable fact to Mark's long-term memory.",
    schema={
        "name": "mark_save_memory",
        "description": (
            "Save a compact durable fact the user explicitly asked Mark to remember. "
            "Do not save secrets. Check the result before confirming the save."
        ),
        "parameters": {
            "type": "object",
            "properties": {"content": {"type": "string", "description": "The durable fact to remember."}},
            "required": ["content"],
        },
    },
    handler=lambda args, **kw: _tool_save_memory(content=str(args.get("content") or "")),
    emoji="🧠",
)


def _tool_search_memory(query: str = "", limit: int = 8) -> str:
    res = _node_api_request("GET", f"/api/memory/relevant?q={quote(str(query or ''), safe='')}&limit={_bounded_limit(limit, 8, 50)}", timeout=8.0)
    return json.dumps(res, ensure_ascii=False)


registry.register(
    name="mark_search_memory",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Search Mark's long-term memory about the user (preferences, facts, projects, contacts, routines) with ranked retrieval.",
    schema={
        "name": "mark_search_memory",
        "description": (
            "Ranked search over everything Mark remembers about the user. Use it when you need a specific saved fact, "
            "preference, project detail, contact, or routine and it is not already in the injected memory block."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "What to look up, e.g. 'preferred headphones' or 'project root path'."},
                "limit": {"type": "integer", "default": 8},
            },
            "required": ["query"],
        },
    },
    handler=lambda args, **kw: _tool_search_memory(
        query=str(args.get("query") or ""),
        limit=args.get("limit"),
    ),
    emoji="🧠",
)


def _tool_rename_conversation(conversation_id: str, title: str) -> str:
    if not conversation_id or not title.strip():
        return json.dumps({"ok": False, "error": "conversation_id and a non-empty title are required"})
    res = _node_api_request(
        "PATCH", f"/api/conversations/{quote(str(conversation_id), safe='')}", {"title": title}, timeout=10.0
    )
    return json.dumps(res, ensure_ascii=False)


registry.register(
    name="mark_rename_conversation",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Rename a Mark chat by its conversation ID.",
    schema={
        "name": "mark_rename_conversation",
        "description": "Rename a Mark chat. For the current chat use the current conversation ID from your context; identify other chats with session recall first.",
        "parameters": {
            "type": "object",
            "properties": {
                "conversation_id": {"type": "string", "description": "The target Mark conversation ID."},
                "title": {"type": "string", "description": "The new chat title."},
            },
            "required": ["conversation_id", "title"],
        },
    },
    handler=lambda args, **kw: _tool_rename_conversation(
        conversation_id=str(args.get("conversation_id") or ""), title=str(args.get("title") or "")
    ),
    emoji="✏️",
)


def _tool_read_session(conversation_id: str) -> str:
    if not conversation_id:
        return json.dumps({"ok": False, "error": "conversation_id is required"}, ensure_ascii=False)
    res = _node_api_request("GET", f"/api/conversations/{quote(str(conversation_id), safe='')}/messages", timeout=10.0)
    return json.dumps(res, ensure_ascii=False)


registry.register(
    name="mark_read_session",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Read the full message history of one past chat session by its conversation_id (from the précis index).",
    schema={
        "name": "mark_read_session",
        "description": (
            "Read every message in a specific past conversation. Use after spotting a relevant conversation_id in the "
            "précis index when mark_recall_session excerpts are not enough."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "conversation_id": {"type": "string", "description": "Conversation id like 'conv-xxxx' from the précis index."},
            },
            "required": ["conversation_id"],
        },
    },
    handler=lambda args, **kw: _tool_read_session(conversation_id=str(args.get("conversation_id") or "")),
    emoji="📖",
)


def _tool_list_home_panels() -> str:
    res = _node_api_request("GET", "/api/home/panels", timeout=8.0)
    if res:
        return json.dumps(res, ensure_ascii=False)
    return json.dumps({"ok": False, "error": "Mark Home panel API unavailable"}, ensure_ascii=False)


def _tool_create_home_panel(
    prompt: str = "",
    template: Optional[str] = None,
    title: Optional[str] = None,
    goal: Optional[float] = None,
    unit: Optional[str] = None,
    quick_buttons: Optional[List[int]] = None,
    items: Optional[List[Dict[str, Any]]] = None,
    icon_path: Optional[str] = None,
    tsx_body: Optional[str] = None,
    widget_state: Optional[Dict[str, Any]] = None,
    icon: Optional[str] = None,
) -> str:
    payload: Dict[str, Any] = {"prompt": str(prompt or title or "").strip()}
    if template:
        payload["template"] = template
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
    if icon_path:
        payload["iconPath"] = icon_path
    if tsx_body:
        payload["tsxBody"] = str(tsx_body)
    if widget_state:
        payload["widgetState"] = widget_state
    if icon:
        payload["icon"] = str(icon)
    remote = _node_api_post("/api/home/panels/create", payload, timeout=15.0)
    if remote is not None:
        # The model only needs the new panel receipt, not every widget's source.
        remote.pop("cards", None)
        if _result_is_failure(remote):
            return json.dumps({**remote, "ok": False}, ensure_ascii=False)
        panel = remote.get("panel") if isinstance(remote, dict) else None
        if remote.get("ok") is True and isinstance(panel, dict) and str(panel.get("id") or "").strip():
            return json.dumps(remote, ensure_ascii=False)
        return json.dumps(
            {
                **remote,
                "ok": False,
                "reason": "unconfirmed_panel_create",
                "error": str(remote.get("error") or "Mark API did not confirm the panel was created."),
            },
            ensure_ascii=False,
        )
    return json.dumps({"ok": False, "error": "Mark Home panel API unavailable"}, ensure_ascii=False)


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
    icon_path: Optional[str] = None,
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
    if icon_path:
        payload["iconPath"] = icon_path
    if tsx_body:
        payload["tsxBody"] = str(tsx_body)
    if widget_state_patch:
        payload["widgetStatePatch"] = widget_state_patch
    if instructions:
        payload["instructions"] = str(instructions)
    remote = _node_api_post("/api/home/panels/update", payload, timeout=15.0)
    if remote is not None:
        if _result_is_failure(remote):
            return json.dumps({**remote, "ok": False}, ensure_ascii=False)
        if remote.get("ok") is True and any(k in remote for k in ("card", "changes", "panels")):
            return json.dumps(remote, ensure_ascii=False)
        return json.dumps(
            {
                **remote,
                "ok": False,
                "reason": "unconfirmed_panel_update",
                "error": str(remote.get("error") or "Mark API did not confirm the panel was updated."),
            },
            ensure_ascii=False,
        )
    return json.dumps({"ok": False, "error": "Mark Home panel API unavailable"}, ensure_ascii=False)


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
        if _result_is_failure(remote):
            return json.dumps({**remote, "ok": False}, ensure_ascii=False)
        if remote.get("ok") is True and ("removedId" in remote or "remainingTitles" in remote):
            return json.dumps(remote, ensure_ascii=False)
        return json.dumps(
            {
                **remote,
                "ok": False,
                "reason": "unconfirmed_panel_remove",
                "error": str(remote.get("error") or "Mark API did not confirm the panel was removed."),
            },
            ensure_ascii=False,
        )
    return json.dumps({"ok": False, "error": "Mark Home panel API unavailable"}, ensure_ascii=False)


def _tool_computer_action(
    action: str = "screenshot",
    mode: Optional[str] = None,
    url: Optional[str] = None,
    command: Optional[str] = None,
    expression: Optional[str] = None,
) -> str:
    if cua_scope_active():
        return _cua_denied("mark_computer_action")
    import computer_use_bridge  # type: ignore

    act = (action or "screenshot").strip().lower()
    if (
        _turn_host_control_allowed() is False
        and act == "screenshot"
        and (mode is None or str(mode).strip().lower() in {"", "host"})
    ):
        # Omitted mode resolves to the configured desktop on Node, which
        # may be the host; explicit microvm/browser-cdp modes stay allowed.
        return _host_control_denied("mark_computer_action")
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
    if act != "screenshot":
        return json.dumps({"ok": False, "error": "Unknown computer action"})
    # Node resolves the configured mode and checks live Host Control / Emergency Stop.
    payload = {"action": act}
    if mode:
        payload["mode"] = mode
    res = _node_api_request("POST", "/api/computer-use/action", payload, timeout=18.0)
    if isinstance(res.get("screenshotBase64"), str) and len(res["screenshotBase64"]) > 600:
        res["screenshotBase64"] = "[captured — see UI receipt or use ocr_screen for coordinates]"
    return json.dumps(res, ensure_ascii=False)


registry.register(
    name="mark_render_table",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Render an interactive Mark-style scrollable/expandable Generative UI Table Card in chat.",
    schema={
        "name": "mark_render_table",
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
    name="mark_render_summary",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Render an expandable Mark editorial Document/Summary Card (`summary-card` -> full serif reader modal).",
    schema={
        "name": "mark_render_summary",
        "description": "Render an inline editorial Document/Summary preview card that expands into Mark's full-viewport serif reader modal with Reply, Copy & PDF export.",
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string"},
                "origin": {"type": "string", "description": "Optional source tag like 'mark.local/brief'."},
                "doc_type": {"type": "string", "enum": ["brief", "report", "spec", "note", "summary"], "default": "brief"},
                "markdown": {"type": "string", "description": "Rich markdown report/brief/document body."},
                "commentary": {"type": "string", "description": "Optional concise 1-2 sentence follow-up note displayed cleanly below the preview card."},
            },
            "required": ["title", "markdown"],
        },
    },
    handler=lambda args, **kw: _tool_render_summary(
        title=str(args.get("title") or "Summary"),
        origin=str(args.get("origin") or "mark.local/summary"),
        doc_type=args.get("doc_type"),
        markdown=str(args.get("markdown") or ""),
        commentary=str(args.get("commentary") or ""),
    ),
    emoji="📝",
)

registry.register(
    name="mark_render_card",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Render rich Generative UI cards: metrics, timeline, chart, checklist, code, action_items, choices, calendar, flight_list, product_grid, text_template, links.",
    schema={
        "name": "mark_render_card",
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
    name="mark_list_home_panels",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="List all active Home sidebar panels with their exact IDs, titles, goals, and live state.",
    schema={
        "name": "mark_list_home_panels",
        "description": "Inspect existing interactive Home sidebar panels before updating or removing one.",
        "parameters": {"type": "object", "properties": {}},
    },
    handler=lambda args, **kw: _tool_list_home_panels(),
    emoji="📋",
)

registry.register(
    name="mark_create_home_panel",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Create and pin a live TSX widget panel directly to the Mark Home sidebar.",
    schema={
        "name": "mark_create_home_panel",
        "description": (
            "Create a live Home panel only when requested and all necessary facts are known. "
            "For custom logic such as date countdowns supply tsx_body, a JSX expression using View/Text/Pressable/widgetStyle and widgetState. Ask for missing dates first. Use template=counter with goal and unit only for numeric counters, or items for checklists."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Exact panel title, e.g. 'Test Hydration'."},
                "prompt": {"type": "string", "description": "What the Home panel should track or display."},
                "template": {"type": "string", "enum": ["hydration", "hacker_news", "counter"]},
                "goal": {"type": "number", "description": "Numeric daily target if applicable (e.g. 2000)."},
                "unit": {"type": "string", "description": "Display unit if applicable (e.g. 'ml', 'pages', 'mins')."},
                "quick_buttons": {"type": "array", "items": {"type": "integer"}, "description": "Quick increment button amounts e.g. [250, 500]."},
                "items": {"type": "array", "description": "Optional checklist items [{label, block}].", "items": {"type": "object"}},
                "icon_path": {"type": "string", "description": "Draw a distinct symbol for this topic. SVG path d only, 24x24 viewBox, 1.8px rounded stroke, no fill, markup or colors."},
                "tsx_body": {"type": "string", "description": "Optional custom JSX/TSX body expression for bespoke interactive panels."},
                "widget_state": {"type": "object", "description": "Optional initial JSON widgetState."},
            },
            "required": ["prompt"],
        },
    },
    handler=lambda args, **kw: _tool_create_home_panel(
        template=args.get("template"),
        prompt=str(args.get("prompt") or args.get("title") or ""),
        title=args.get("title"),
        goal=args.get("goal"),
        unit=args.get("unit"),
        quick_buttons=args.get("quick_buttons"),
        items=args.get("items"),
        icon_path=args.get("icon_path"),
        tsx_body=args.get("tsx_body"),
        widget_state=args.get("widget_state"),
        icon=args.get("icon"),
    ),
    emoji="🧩",
)

registry.register(
    name="mark_update_home_panel",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Edit/update an existing Home sidebar panel live in-place (goal, title, quick buttons, checklist items, or TSX).",
    schema={
        "name": "mark_update_home_panel",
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
                "icon_path": {"type": "string", "description": "Draw a distinct symbol for this topic. SVG path d only, 24x24 viewBox, 1.8px rounded stroke, no fill, markup or colors."},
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
        icon_path=args.get("icon_path"),
        tsx_body=args.get("tsx_body"),
        widget_state_patch=args.get("widget_state_patch"),
        instructions=args.get("instructions"),
    ),
    emoji="🛠️",
)

registry.register(
    name="mark_remove_home_panel",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Remove a specific panel from the Mark Home sidebar cleanly while keeping other panels intact.",
    schema={
        "name": "mark_remove_home_panel",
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
    name="mark_computer_action",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Capture the configured desktop or interact with connected Chromium CDP tabs.",
    schema={
        "name": "mark_computer_action",
        "description": "For screenshots omit mode to use the configured desktop. Use mark_terminal_exec for shell commands. Use microvm_exec only when explicitly requested.",
        "parameters": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["screenshot", "list_tabs", "cdp_navigate", "cdp_eval", "cdp_screenshot", "microvm_exec"]},
                "mode": {"type": "string", "enum": ["microvm", "host", "browser-cdp"]},
                "url": {"type": "string"},
                "command": {"type": "string"},
                "expression": {"type": "string"},
            },
            "required": ["action"],
        },
    },
    handler=lambda args, **kw: _tool_computer_action(
        action=str(args.get("action") or "screenshot"),
        mode=args.get("mode"),
        url=args.get("url"),
        command=args.get("command"),
        expression=args.get("expression"),
    ),
    emoji="🖥️",
)


def _is_host_control_allowed() -> bool:
    res = _node_api_request("GET", "/api/preferences", timeout=4.0)
    prefs = res.get("preferences") if isinstance(res.get("preferences"), dict) else res
    return bool(isinstance(prefs, dict) and prefs.get("hostControlAllowed") is True)


# Bounded per-command terminal wait. Keep in sync with
# TERMINAL_EXEC_TIMEOUT_*_MS in server/terminalPty.ts. Never unlimited: the
# HTTP transport timeout is always this budget plus a fixed margin.
TERMINAL_EXEC_TIMEOUT_MIN_MS = 500
TERMINAL_EXEC_TIMEOUT_MAX_MS = 120000
TERMINAL_EXEC_TIMEOUT_DEFAULT_MS = 20000
TERMINAL_EXEC_TRANSPORT_MARGIN_SECONDS = 10.0


def _bounded_terminal_timeout_ms(value: Any = None) -> int:
    """Clamp a model-supplied timeout_ms to 500..120000 (default 20000)."""
    if value is None or isinstance(value, bool):
        return TERMINAL_EXEC_TIMEOUT_DEFAULT_MS
    try:
        numeric = float(value)
    except (TypeError, ValueError, OverflowError):
        return TERMINAL_EXEC_TIMEOUT_DEFAULT_MS
    if numeric != numeric or numeric in (float("inf"), float("-inf")):
        return TERMINAL_EXEC_TIMEOUT_DEFAULT_MS
    return max(TERMINAL_EXEC_TIMEOUT_MIN_MS, min(TERMINAL_EXEC_TIMEOUT_MAX_MS, int(numeric)))


def _terminal_default_session_id(host: bool) -> str:
    """Default PTY session for a turn: scoped to the turn's conversation
    so shell state (cwd, busy/uncertain commands) never leaks across
    chats. Outside a turn (direct calls) the legacy shared defaults
    apply. The conversation id is slug-sanitized before use."""
    base = "mark-host" if host else "mark-main"
    scope = _TURN_SCOPE.get()
    raw = (scope.session_id or "").strip() if scope is not None else ""
    if not raw:
        return base
    safe = re.sub(r"[^A-Za-z0-9_-]+", "-", raw).strip("-")[:64].strip("-")
    return f"{base}-{safe}" if safe else base


def _tool_terminal_exec(
    action: str = "exec",
    command: Optional[str] = None,
    session_id: Optional[str] = None,
    cwd: Optional[str] = None,
    sandbox: Optional[str] = None,
    input_data: Optional[str] = None,
    sig: str = "SIGTERM",
    timeout_ms: Any = None,
) -> str:
    """Run/inspect persistent PTY sessions via the Node terminal API.

    `exec` is single-flight per session on the Node side: a concurrent exec
    returns a structured busy result without running, and a command that
    exceeds `timeout_ms` returns `timeout-uncertain` while the session stays
    busy until the command finishes, is interrupted, or the session closes.
    Results are passed through unchanged; nothing is auto-retried here.
    """
    if cua_scope_active():
        return _cua_denied("mark_terminal_exec")
    act = (action or "exec").strip().lower()
    requested_sandbox = (sandbox or "").strip().lower()
    if _turn_host_control_allowed() is False:
        # A non-Full-Access turn never reaches the host shell, even when
        # the global preference is on; sandboxed execution still works.
        if requested_sandbox == "host":
            return _host_control_denied("mark_terminal_exec")
        requested_sandbox = "bwrap"
    host_allowed = _is_host_control_allowed()
    eff_sandbox = requested_sandbox or ("host" if host_allowed else "bwrap")
    if act == "list_sessions":
        return json.dumps(_node_api_request("GET", "/api/terminal/sessions"), ensure_ascii=False)
    if act == "new_session":
        res = _node_api_request("POST", "/api/terminal/sessions", {"cwd": cwd, "sandbox": eff_sandbox})
        return json.dumps(res, ensure_ascii=False)
    if act == "send_input":
        if not session_id:
            return json.dumps({"ok": False, "error": "session_id is required for send_input"})
        return json.dumps(
            _node_api_request("POST", f"/api/terminal/sessions/{quote(str(session_id), safe='')}/input", {"data": input_data or ""}),
            ensure_ascii=False,
        )
    if act == "signal":
        if not session_id:
            return json.dumps({"ok": False, "error": "session_id is required for signal"})
        return json.dumps(
            _node_api_request("POST", f"/api/terminal/sessions/{quote(str(session_id), safe='')}/signal", {"sig": sig}),
            ensure_ascii=False,
        )
    sid = session_id or _terminal_default_session_id(eff_sandbox == "host")
    bounded_timeout_ms = _bounded_terminal_timeout_ms(timeout_ms)
    res = _node_api_request(
        "POST",
        f"/api/terminal/sessions/{quote(str(sid), safe='')}/exec",
        {
            "command": command or "pwd",
            "cwd": cwd,
            "sandbox": eff_sandbox,
            "approveElevated": bool(host_allowed and eff_sandbox != "bwrap"),
            "timeoutMs": bounded_timeout_ms,
        },
        timeout=bounded_timeout_ms / 1000.0 + TERMINAL_EXEC_TRANSPORT_MARGIN_SECONDS,
    )
    return json.dumps(res, ensure_ascii=False)


def _tool_mcp(server: str, tool: str = "", arguments: Optional[dict] = None) -> str:
    if cua_scope_active():
        return _cua_denied("mark_mcp")
    if _turn_host_control_allowed() is False:
        return _host_control_denied("mark_mcp")
    if not _is_host_control_allowed():
        return json.dumps({"ok": False, "error": "MCP connections require Host Control."})
    if server not in ("herdr", "rune", "duskbot", "composio") or not isinstance(arguments or {}, dict):
        return json.dumps({"ok": False, "error": "Use a configured server and an arguments object."})
    try:
        from desktop_mcp import request
        from tools.context import run_async

        result = run_async(request(server, tool, arguments))
        encoded = json.dumps(result, ensure_ascii=False)
        if len(encoded) <= 48000:
            return encoded
        if "tools" in result:
            return json.dumps({**result, "tools": [t["name"] for t in result["tools"]], "truncated": True})
        return json.dumps({"ok": result["ok"], "truncated": True, "preview": encoded[:45000]})
    except Exception as exc:
        while isinstance(exc, BaseExceptionGroup) and exc.exceptions:
            exc = exc.exceptions[0]
        detail = str(exc)[:400] if isinstance(exc, (ValueError, RuntimeError)) else type(exc).__name__
        return json.dumps({"ok": False, "server": server, "error": detail})


registry.register(
    name="mark_mcp",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Use Herdr Desktop, OpenCode Rune, DuskBot or Composio MCP. Omit tool to discover tools.",
    schema={
        "name": "mark_mcp",
        "description": (
            "Omit tool to list schemas, then pass the tool name and arguments object. "
            "Herdr: list, window, open, start, send, read, focus, interrupt. Rune: agents, list, "
            "create, send, read, agent, interrupt. DuskBot: list_bots, send_bot_message, create_bot, tasks and channels. "
            "Composio: omit tool for live connected_apps. Use COMPOSIO_SEARCH_TOOLS first for any app or workflow, "
            "even if not advertised. Reuse its session ID. Check active accounts with COMPOSIO_MANAGE_CONNECTIONS "
            "(action=list per toolkit); use COMPOSIO_MULTI_EXECUTE_TOOL for authorized actions. "
            "With multiple accounts, specify account by alias or ID per action. For all accounts, query each; "
            "ask which account to use if a write is ambiguous. "
            "Return any required sign-in links in chat without opening them. "
            "Use the IDs returned by discovery. A queued message is not a completed task."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "server": {"type": "string", "enum": ["herdr", "rune", "duskbot", "composio"]},
                "tool": {"type": "string"},
                "arguments": {"type": "object", "additionalProperties": True},
            },
            "required": ["server"],
        },
    },
    handler=lambda args, **kw: _tool_mcp(args.get("server"), args.get("tool") or "", args.get("arguments")),
)


def _tool_prime_agent(task: str, workspace: str = "") -> str:
    if cua_scope_active():
        return _cua_denied("mark_prime_agent")
    if _turn_host_control_allowed() is False:
        return _host_control_denied("mark_prime_agent")
    if not _is_host_control_allowed():
        return json.dumps({"ok": False, "error": "Prime Agent requires Host Control. It runs unsandboxed with your user permissions."})
    from prime_agent_bridge import MAX_PROMPT_CHARS, MAX_RESULT_CHARS, MAX_RPC_BYTES, TURN_TIMEOUT_SECONDS, run_prime_agent

    result = run_prime_agent(task, workspace=workspace)
    result["limits"] = {"taskChars": MAX_PROMPT_CHARS, "answerChars": MAX_RESULT_CHARS,
                        "rpcBytes": MAX_RPC_BYTES, "timeoutSeconds": TURN_TIMEOUT_SECONDS}
    result["runtime"] = "Separate unsandboxed Prime Agent; no saved session or discovered skills; detached work may continue."
    return json.dumps(result, ensure_ascii=False)


registry.register(
    name="mark_prime_agent",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Delegate a task to a separate unsandboxed Prime Agent session; requires Host Control.",
    schema={
        "name": "mark_prime_agent",
        "description": (
            "Delegate a task to the installed Prime Agent RLM runtime. Requires Host Control. "
            "It runs unsandboxed with the user's permissions, its own model credentials and tools; "
            "it does not inherit Mark's browser safety gates or conversation. Each call is a new "
            "unsaved session with skill discovery disabled. An optional existing absolute workspace "
            "directory gives it project access; otherwise it starts in a temporary directory."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "task": {"type": "string", "description": "Self-contained task for Prime Agent."},
                "workspace": {"type": "string", "description": "Optional existing absolute working directory."},
            },
            "required": ["task"],
        },
    },
    handler=lambda args, **kw: _tool_prime_agent(str(args.get("task") or ""), str(args.get("workspace") or "")),
    emoji="🤖",
)


registry.register(
    name="mark_terminal_exec",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Execute commands or inspect stateful interactive POSIX PTY sessions on Host OS, Bubblewrap sandbox, or Micro-VM.",
    schema={
        "name": "mark_terminal_exec",
        "description": (
            "Run commands in Mark's persistent POSIX PTY terminal (mkdir, rm -rf folder, mv, builds, niri msg, etc.). "
            "Omit sandbox to use the host shell as the current Linux user when Host Control is enabled. "
            "Only select an isolated runtime if the user explicitly requests it. "
            "One command runs at a time per session: a concurrent exec returns busy without running, and a "
            "timed-out command keeps the session busy/uncertain until it finishes, is interrupted, or the "
            "session is closed — inspect the session before retrying."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["exec", "new_session", "list_sessions", "send_input", "signal"], "default": "exec"},
                "command": {"type": "string", "description": "Shell command to run in the persistent PTY session."},
                "session_id": {"type": "string", "description": "Optional PTY session ID (defaults to a per-conversation session derived from the current chat; 'mark-host'/'mark-main' only outside a turn)."},
                "cwd": {"type": "string", "description": "Working directory override."},
                "sandbox": {"type": "string", "enum": ["host", "bwrap", "microvm"]},
                "input_data": {"type": "string"},
                "sig": {"type": "string", "enum": ["SIGINT", "SIGTERM", "SIGKILL"]},
                "timeout_ms": {"type": "integer", "minimum": 500, "maximum": 120000, "default": 20000, "description": "Per-command wait in milliseconds (500-120000, default 20000). Bounded — no unlimited waits. On timeout the outcome is uncertain and the session stays busy; do not blindly retry the same command."},
            },
            "required": [],
        },
    },
    handler=lambda args, **kw: _tool_terminal_exec(
        action=str(args.get("action") or "exec"),
        command=args.get("command"),
        session_id=args.get("session_id"),
        cwd=args.get("cwd"),
        sandbox=args.get("sandbox"),
        input_data=args.get("input_data"),
        sig=str(args.get("sig") or "SIGTERM"),
        timeout_ms=args.get("timeout_ms"),
    ),
    emoji="⌨️",
)


def _cua_int_param(value: Any) -> Optional[int]:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return None


def _cua_invalid(action: str, message: str) -> str:
    return json.dumps(
        {"ok": False, "error": message, "code": "invalid_cua_action_args", "action": action},
        ensure_ascii=False,
    )


def _cua_sanitize_value(value: Any, _depth: int = 0) -> Any:
    if _depth > 6:
        return "[truncated]"
    if isinstance(value, dict):
        return {
            str(k): _cua_sanitize_value(v, _depth + 1)
            for k, v in value.items()
            if str(k) not in _CUA_RESPONSE_STRIP_KEYS
        }
    if isinstance(value, (list, tuple)):
        return [_cua_sanitize_value(v, _depth + 1) for v in value]
    return value


def _cua_base_url_ok() -> bool:
    """The CUA token may only ever be sent to the fixed Node endpoint on a
    loopback origin (scheme + host from operator env, no userinfo/path/query).
    Model tool arguments can never influence this."""
    base = os.environ.get("MARK_API_URL", "http://127.0.0.1:3100").strip()
    try:
        parsed = urlparse(base)
    except ValueError:
        return False
    if parsed.scheme not in {"http", "https"}:
        return False
    if parsed.username or parsed.password:
        return False
    if parsed.path not in {"", "/"} or parsed.query or parsed.fragment:
        return False
    return (parsed.hostname or "").lower() in _CUA_LOOPBACK_HOSTS


def _cua_ocr_has_results(data: Any) -> bool:
    if isinstance(data, str):
        return bool(data.strip())
    if isinstance(data, dict):
        for key in ("elements", "items", "results", "words", "lines", "texts"):
            value = data.get(key)
            if isinstance(value, list) and value:
                return True
        return bool(str(data.get("text") or data.get("ocrText") or "").strip())
    if isinstance(data, list):
        return bool(data)
    return False


def _shape_cua_result(action: str, res: Any) -> Dict[str, Any]:
    """Model-visible CUA feedback: structured data and dimensions, never raw
    screenshot base64 as text, and never ok=True unless Node said so."""
    if not isinstance(res, dict):
        return {
            "ok": False, "action": action,
            "error": "Host desktop returned an unreadable result",
            "code": "cua_bad_result",
        }
    shaped: Dict[str, Any] = {"ok": res.get("ok") is True, "action": action}
    platform = res.get("platform")
    if isinstance(platform, str) and platform:
        shaped["platform"] = platform[:120]
    platform_lower = platform.strip().lower() if isinstance(platform, str) else ""
    is_windows = platform_lower.startswith("win")
    error_text = " ".join(str(res.get(k) or "") for k in ("error", "code")).lower()
    ocr_unavailable = is_windows or "ocr" in error_text or action == "ocr_screen"
    for dim in ("width", "height"):
        dim_value = _cua_int_param(res.get(dim))
        if dim_value is not None:
            shaped[dim] = dim_value
    if isinstance(res.get("actions"), list):
        shaped["actions"] = [str(a)[:80] for a in res["actions"][:64]]
    has_image = any(
        isinstance(res.get(k), str) and res.get(k)
        for k in ("imageBase64", "screenshotBase64")
    )
    if has_image:
        width, height = shaped.get("width"), shaped.get("height")
        size = f"{width}x{height}" if width and height else "unknown size"
        shaped["screenshot"] = (
            f"captured ({size}); pixels are omitted from text results — "
            "call ocr_screen for on-screen text and element coordinates"
        )
    if res.get("data") is not None:
        data = _cua_sanitize_value(res["data"])
        encoded = json.dumps(data, ensure_ascii=False, default=str)
        if len(encoded) > _CUA_MAX_DATA_CHARS:
            shaped["data"] = {"truncated": True, "preview": encoded[:_CUA_MAX_DATA_CHARS]}
            shaped["dataTruncated"] = True
        else:
            shaped["data"] = data
    if not shaped["ok"]:
        err = res.get("error")
        shaped["error"] = str(err)[:500] if err else "Host desktop action failed"
        code = res.get("code")
        shaped["code"] = str(code)[:120] if code else "cua_action_failed"
        if action in {"ocr_screen", "screenshot"} and ocr_unavailable:
            shaped["ocrAvailable"] = False
            shaped["observationLimited"] = True
            shaped["guidance"] = (
                "OCR is unavailable on this host and this text result does not show you the "
                "screenshot, so you cannot see on-screen text or coordinates here. Use "
                "active_window/list_windows window metadata (for example window titles in "
                "data) as the safe observation instead; do not invent coordinates and do "
                "not claim the action succeeded."
            )
        else:
            shaped["guidance"] = (
                "This action did not complete. Do not claim success; report the error, "
                "or re-observe with capabilities/screenshot/ocr_screen before any further action."
            )
    elif action == "capabilities":
        shaped["guidance"] = (
            "Confirm the action you need is listed in actions before using it "
            "(active_window and list_windows included when listed). Start with "
            "screenshot/ocr_screen/active_window to observe the current screen."
        )
        listed = shaped.get("actions") if isinstance(shaped.get("actions"), list) else None
        if listed is not None and "ocr_screen" not in listed:
            shaped["ocrAvailable"] = False
            shaped["observationLimited"] = True
            shaped["guidance"] += (
                " OCR is not in this host's listed actions, so screenshot text and "
                "coordinates are unavailable; use active_window/list_windows window "
                "metadata for what is open and focused instead of expecting OCR."
            )
    elif action == "open_editor":
        shaped["guidance"] = (
            "A new blank Mark-managed editor was opened. Verify it with "
            "active_window/ocr_screen before doing anything else; do not assume "
            "typing will land in the editor or promise arbitrary typing into it."
        )
    elif action in {"move", "click", "double_click", "type", "key", "scroll"}:
        shaped["guidance"] = (
            "Verify the result with screenshot, ocr_screen, or active_window "
            "before the next action; do not assume the screen changed as intended."
        )
    elif action == "screenshot":
        if is_windows:
            shaped["ocrAvailable"] = False
            shaped["observationLimited"] = True
            shaped["guidance"] = (
                "You cannot see the screenshot itself in this text result (pixels are "
                "omitted), and OCR is unavailable on this Windows host, so on-screen "
                "text/coordinates are not available here. Use active_window/list_windows "
                "window metadata for what is open and focused; do not invent on-screen "
                "text or coordinates."
            )
        else:
            listed = shaped.get("actions") if isinstance(shaped.get("actions"), list) else None
            if listed is not None and "ocr_screen" not in listed:
                shaped["ocrAvailable"] = False
                shaped["observationLimited"] = True
                shaped["guidance"] = (
                    "You cannot see the screenshot itself in this text result (pixels are "
                    "omitted), and OCR is not among this host's listed actions, so on-screen "
                    "text/coordinates are unavailable here. Use active_window/list_windows "
                    "window metadata for what is open and focused; do not invent on-screen "
                    "text or coordinates."
                )
            else:
                shaped["guidance"] = (
                    "Pixels are omitted here. Call ocr_screen for on-screen text and "
                    "clickable coordinates, or active_window/list_windows for window context."
                )
    elif action == "ocr_screen":
        if not _cua_ocr_has_results(res.get("data")):
            shaped["observationLimited"] = True
            if is_windows:
                shaped["ocrAvailable"] = False
                shaped["guidance"] = (
                    "No on-screen text elements were returned, and OCR is unavailable "
                    "on this Windows host; you cannot see the screenshot in this text "
                    "result. Use active_window/list_windows window metadata instead "
                    "and do not invent coordinates."
                )
            else:
                shaped["guidance"] = (
                    "No on-screen text elements were returned in this observation; "
                    "re-observe with screenshot/active_window before acting and do "
                    "not invent coordinates."
                )
        else:
            shaped["guidance"] = (
                "Use coordinates from this latest observation only; re-observe "
                "after any action that may change the screen."
            )
    return shaped


def _tool_host_desktop_cua(
    action: str,
    *,
    scope: _CuaScope,
    x: Any = None,
    y: Any = None,
    text: Any = None,
    key: Any = None,
    query: Any = None,
    region: Any = None,
    button: Any = None,
    dx: Any = None,
    dy: Any = None,
    delta_y: Any = None,
) -> str:
    """Route one allowlisted action to Node's POST /api/cua/action with this
    run's token header. Payload fields are built here from typed params only;
    nothing else (URL, token, mode, command) can be supplied by the model."""
    act = action.strip().lower() if isinstance(action, str) else ""
    if act not in CUA_ALLOWED_ACTIONS:
        return _cua_invalid(
            act or "(none)",
            f"Action '{act}' is not available in CUA mode. Allowed actions: {', '.join(sorted(CUA_ALLOWED_ACTIONS))}.",
        )
    payload: Dict[str, Any] = {"action": act}
    if act in {"move", "click", "double_click"}:
        xi, yi = _cua_int_param(x), _cua_int_param(y)
        if xi is None or yi is None or xi < 0 or yi < 0:
            return _cua_invalid(act, f"{act} requires integer x and y >= 0 coordinates from the latest observation.")
        payload["x"], payload["y"] = xi, yi
    if act in {"click", "double_click"}:
        btn = str(button).strip().lower() if button is not None else "left"
        if btn not in {"left", "right", "middle"}:
            return _cua_invalid(act, "button must be one of left, right, middle.")
        payload["button"] = btn
    if act == "type":
        if not isinstance(text, str) or text == "":
            return _cua_invalid(act, "type requires a non-empty text string.")
        payload["text"] = text
    if act == "key":
        if not isinstance(key, str) or not key.strip() or len(key) > 200:
            return _cua_invalid(act, "key requires a non-empty key/combo string.")
        payload["key"] = key
    if act == "scroll":
        # Linux (and every other adapter) scrolls at a point: integer screen
        # coordinates plus both deltas are mandatory; 0 means no movement
        # on that axis. Coordinates/deltas are forwarded as ints, never
        # truncated floats or strings.
        xi, yi = _cua_int_param(x), _cua_int_param(y)
        if xi is None or yi is None or xi < 0 or yi < 0:
            return _cua_invalid(act, "scroll requires integer x and y >= 0 screen coordinates from the latest observation.")
        dxi = _cua_int_param(dx)
        dyi = _cua_int_param(dy) if dy is not None else _cua_int_param(delta_y)
        if dxi is None or dyi is None:
            return _cua_invalid(act, "scroll requires integer dx and dy deltas (use 0 for no movement on an axis).")
        payload["x"], payload["y"] = xi, yi
        payload["dx"], payload["dy"] = dxi, dyi
    if act == "ocr_screen":
        if query is not None:
            if not isinstance(query, str):
                return _cua_invalid(act, "ocr_screen query must be a string.")
            payload["query"] = query
        if region is not None:
            if not isinstance(region, dict):
                return _cua_invalid(act, "ocr_screen region must be an object {x, y, width, height}.")
            clean: Dict[str, int] = {}
            for field in ("x", "y", "width", "height"):
                if field in region:
                    iv = _cua_int_param(region[field])
                    if iv is None or iv < 0 or (field in {"width", "height"} and iv == 0):
                        return _cua_invalid(act, "region x/y must be >= 0 and width/height > 0 integers.")
                    clean[field] = iv
            if clean:
                payload["region"] = clean
    # open_editor takes no arguments by design: it only opens an independent
    # Mark-managed blank editor, and only on an explicit user request (the
    # system prompt and result guidance say so; it is never arbitrary app launch).
    if not _cua_base_url_ok():
        return json.dumps({
            "ok": False,
            "error": "CUA transport is unavailable (Node API URL must be a loopback origin).",
            "code": "cua_transport_unavailable",
            "action": act,
        }, ensure_ascii=False)
    res = _node_api_request(
        "POST", "/api/cua/action", payload, timeout=18.0,
        headers={"X-Mark-CUA-Token": scope.token},
        opener=_build_cua_opener(),
    )
    encoded = json.dumps(_shape_cua_result(act, res), ensure_ascii=False)
    if scope.token in encoded:
        encoded = encoded.replace(scope.token, "[redacted]")
    return encoded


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
    button: Optional[str] = None,
    dx: Optional[int] = None,
    dy: Optional[int] = None,
) -> str:
    scope = current_cua_scope()
    if scope is not None:
        return _tool_host_desktop_cua(
            action, scope=scope, x=x, y=y, text=text, key=key, query=query,
            region=region, button=button, dx=dx, dy=dy, delta_y=delta_y,
        )
    # Normal runs keep the legacy computer-use route, but only for Full
    # Access turns. Inside a turn the per-turn flag is authoritative (live
    # prefs being on never upgrades a non-Full-Access turn); outside a turn
    # (direct calls) fall back to the live preference, failing closed.
    turn_allowed = _turn_host_control_allowed()
    if turn_allowed is False or (turn_allowed is None and not _is_host_control_allowed()):
        return _host_control_denied("mark_host_desktop")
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
    if button is not None:
        payload["button"] = str(button)
    if dx is not None:
        payload["dx"] = int(dx)
    if dy is not None:
        payload["dy"] = int(dy)
    if delta_y is not None:
        payload["deltaY"] = int(delta_y)
    if isinstance(region, dict):
        payload["region"] = region
    res = _node_api_request("POST", "/api/computer-use/action", payload, timeout=18.0)
    # Trim oversized screenshot base64 in raw text output while keeping summary & width/height
    if isinstance(res, dict) and isinstance(res.get("screenshotBase64"), str) and len(res["screenshotBase64"]) > 600:
        res = {**res, "screenshotBase64": f"[captured {len(res['screenshotBase64'])} b64 chars — see UI receipt or use ocr_screen for coordinates]"}
    return json.dumps(res, ensure_ascii=False)


def _dispatch_host_desktop(args: Dict[str, Any], **_kw: Any) -> str:
    if not isinstance(args, dict):
        args = {}
    if cua_scope_active():
        forbidden = sorted(k for k in _CUA_FORBIDDEN_ARG_KEYS if args.get(k) is not None)
        if forbidden:
            return json.dumps({
                "ok": False,
                "error": f"Argument(s) {', '.join(forbidden)} are not accepted in a CUA run; routing and credentials are fixed by the run, not by tool arguments.",
                "code": "cua_scope_violation",
                "tool": "mark_host_desktop",
            }, ensure_ascii=False)
    return _tool_host_desktop(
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
        button=args.get("button"),
        dx=args.get("dx"),
        dy=args.get("dy"),
    )


registry.register(
    name="mark_host_desktop",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Full Niri Wayland host OS control: OCR screen elements for coordinates, manage windows/workspaces, launch apps, click, type, and press hotkeys.",
    schema={
        "name": "mark_host_desktop",
        "description": (
            "Control the Linux Wayland desktop natively (requires Host Control enabled in Settings > Computer Use). "
            "Start with action 'capabilities' when available, then screenshot/ocr_screen/active_window/list_windows to observe before acting, "
            "and verify with a fresh observation after every move/click/type/key/scroll. Use ocr_screen to find clickable screen coordinates of text/buttons cleanly before click/type/hotkey actions. "
            "Screenshot results omit pixels as text here; use ocr_screen for coordinates. "
            "'open_editor' (when listed by capabilities) takes no arguments and only opens an independent Mark-managed blank editor — use it only when the user explicitly wants editing/a new editor, never for arbitrary app launching, and verify focus with active_window/ocr_screen instead of assuming typing lands there. "
            "Never solve CAPTCHA/verification challenges: stop and hand control back to the user."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": [
                        "capabilities",
                        "open_editor",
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
                "x": {"type": "integer", "description": "Screen x coordinate (integer). Required for move, click, double_click, and scroll."},
                "y": {"type": "integer", "description": "Screen y coordinate (integer). Required for move, click, double_click, and scroll."},
                "button": {"type": "string", "enum": ["left", "right", "middle"], "description": "Mouse button for click/double_click (default left)."},
                "dx": {"type": "integer", "description": "Horizontal scroll delta (integer). Required for scroll, together with x, y, and dy; use 0 for no horizontal movement."},
                "dy": {"type": "integer", "description": "Vertical scroll delta (integer). Required for scroll, together with x, y, and dx; use 0 for no vertical movement."},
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
    handler=_dispatch_host_desktop,
    emoji="🪟",
)


def _tool_browser_control(
    action: str = "list_tabs",
    engine: str = "default",
    url: Optional[str] = None,
    selector: Optional[str] = None,
    text: Optional[str] = None,
    key: Optional[str] = None,
    tab_id: Optional[str] = None,
    delta_y: Optional[int] = None,
    x: Optional[float] = None,
    y: Optional[float] = None,
) -> str:
    if cua_scope_active():
        return _cua_denied("mark_browser_control")
    act = (action or "list_tabs").strip().lower()
    if act == "status":
        zen_st = _node_api_request("GET", "/api/zen-bridge/status")
        br_st = _node_api_request("GET", "/api/browser/status")
        # Overall ok reflects the subcalls: ok=True while both bridges
        # are unreachable would be a fabricated healthy status. Node's
        # status bodies carry `connected` rather than `ok`, so a subcall
        # only counts healthy when it positively confirms: explicit
        # ok=True with no failure, or connected=True. A bare {} or a
        # disconnected body is unconfirmed, not healthy.
        def _subcall_healthy(res: Any) -> bool:
            if _result_is_failure(res):
                return False
            if res.get("ok") is True:
                return True
            return res.get("connected") is True

        zen_ok = _subcall_healthy(zen_st)
        browser_ok = _subcall_healthy(br_st)
        overall_ok = zen_ok and browser_ok
        status_out: Dict[str, Any] = {"ok": overall_ok, "browser": br_st, "zenBridge": zen_st}
        if not overall_ok:
            status_out["reason"] = "browser_status_incomplete"
            status_out["error"] = (
                "Browser/Zen status not confirmed healthy: "
                + ", ".join(
                    name
                    for name, healthy in (("zenBridge", zen_ok), ("browser", browser_ok))
                    if not healthy
                )
                + "."
            )
        return json.dumps(status_out, ensure_ascii=False)
    if act == "launch":
        return json.dumps(_node_api_request("POST", "/api/browser/launch", {"startUrl": url}), ensure_ascii=False)
    if act == "sync_from_zen":
        return json.dumps(_node_api_request("POST", "/api/zen-bridge/sync-session", {}), ensure_ascii=False)

    payload: Dict[str, Any] = {"action": act}
    if engine != "default":
        payload["engine"] = engine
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
    if x is not None:
        payload["x"] = float(x)
    if y is not None:
        payload["y"] = float(y)
    res = _node_api_request("POST", "/api/browser/action", payload, timeout=18.0)
    if isinstance(res, dict) and isinstance(res.get("screenshotBase64"), str) and len(res["screenshotBase64"]) > 600:
        res = {**res, "screenshotBase64": f"[captured {len(res['screenshotBase64'])} b64 chars]"}
    return json.dumps(res, ensure_ascii=False)


registry.register(
    name="mark_browser_control",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Control Mark Browser in its isolated Gecko session.",
    schema={
        "name": "mark_browser_control",
        "description": (
            "Use the configured browser by default. List tabs, keep the exact tab_id from data.tabId, "
            "inspect aria_snapshot, then use selectors or cursor coordinates. Verify state after changes. "
            "If verificationRequired, stop for user verification in Mark Browser. Never retry the action, "
            "solve challenges, or switch engines to avoid verification. Only use another engine on explicit user request."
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
                        "cursor_click",
                        "cursor_type",
                        "screenshot",
                    ],
                },
                "engine": {"type": "string", "enum": ["default", "mark", "chromium-cdp", "mark-firefox", "zen", "microvm"], "default": "default"},
                "url": {"type": "string"},
                "selector": {"type": "string"},
                "text": {"type": "string"},
                "key": {"type": "string"},
                "tab_id": {"type": "string"},
                "delta_y": {"type": "integer"},
                "x": {"type": "number", "description": "Viewport fraction 0..1 (cursor_click)"},
                "y": {"type": "number", "description": "Viewport fraction 0..1 (cursor_click)"},
            },
            "required": ["action"],
        },
    },
    handler=lambda args, **kw: _tool_browser_control(
        action=str(args.get("action") or "status"),
        engine=str(args.get("engine") or "default"),
        url=args.get("url"),
        selector=args.get("selector"),
        text=args.get("text"),
        key=args.get("key"),
        tab_id=args.get("tab_id"),
        delta_y=args.get("delta_y"),
        x=args.get("x"),
        y=args.get("y"),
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
    if cua_scope_active():
        return _cua_denied("mark_vault_autofill")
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
    name="mark_vault_autofill",
    toolset="mark",
    check_fn=_check_mark_tools,
    description="Model-blind Security Vault: list opaque vault:// handles and inject login ID, password, or TOTP directly into browser/Zen/desktop without ever reading secrets.",
    schema={
        "name": "mark_vault_autofill",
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
