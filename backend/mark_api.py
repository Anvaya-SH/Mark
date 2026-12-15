#!/usr/bin/env python3
"""Headless JSON/HTTP API server for Mark Core (Anvaya.sh)."""

from __future__ import annotations

import argparse
import json
import os
import queue
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import uuid
from contextlib import ExitStack
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlparse

BACKEND_DIR = Path(__file__).resolve().parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

os.environ.setdefault("MARK_INTERACTIVE", "1")
os.environ.setdefault("HERMES_INTERACTIVE", os.environ.get("MARK_INTERACTIVE", "1"))

import mark_identity  # noqa: E402
import mark_constants  # noqa: E402
import antigravity_oauth  # noqa: E402
import antigravity_harness  # noqa: E402
import mark_contract  # noqa: E402

antigravity_harness.install_openai_shim_if_missing()

_ACTIVE_PORT = int(os.environ.get("MARK_CORE_PORT", "3101"))

MAX_JSON_BODY_BYTES = 5 * 1024 * 1024

# Upstream Hermes reads HERMES_HOME; Mark keeps its home at ~/.mark (MARK_HOME).
# An explicitly supplied MARK_HOME always wins over an inherited HERMES_HOME,
# so credentials/settings persist in the Mark home and never redirect to a
# separately installed runtime's home. Without MARK_HOME, an explicitly set
# HERMES_HOME from the launcher is respected; otherwise ~/.mark is used.
_mark_home_env = os.environ.get(mark_identity.HOME_ENV_VAR, "").strip()
if _mark_home_env:
    os.environ["HERMES_HOME"] = str(Path(_mark_home_env).expanduser())
else:
    os.environ.setdefault(
        "HERMES_HOME",
        str(Path.home() / mark_identity.HOME_DIR_NAME),
    )


def _default_memories_path() -> str:
    mark_home = os.environ.get(mark_identity.HOME_ENV_VAR)
    if mark_home:
        return str(Path(mark_home).expanduser() / "memories")
    return str(Path.home() / mark_identity.HOME_DIR_NAME / "memories")

# ---------------------------------------------------------------------------
# Explicit long-horizon task runs (opt-in via /v1/chat/stream payload fields
# taskRunId + maxRuntimeMs). Plain turns never enter this machinery.
# ---------------------------------------------------------------------------
TASK_MAX_RUNTIME_MS = 14_400_000  # 4h hard ceiling for a single task attempt
TASK_DEFAULT_RUNTIME_MS = 7_200_000  # 2h when Node omits maxRuntimeMs
TASK_MAX_ITERATIONS = 128
TASK_HEARTBEAT_INTERVAL_S = 12.0

# Terminal reasons recorded on a _TaskRun (first one wins):
#   cancel_requested - POST /v1/chat/tasks/<id>/cancel
#   deadline_exceeded - absolute monotonic deadline reached
#   disconnect - the streaming client went away mid-run
_TASK_STOP_TOOL_REASONS = {
    "cancel_requested": "user interrupt",
    "deadline_exceeded": "task deadline exceeded",
    "disconnect": "stream disconnect",
}


class _TaskRun:
    """One registered task attempt. Cooperative only: request_stop() asks the
    upstream agent to interrupt via ``agent.interrupt``; it never claims to
    force-kill a tool that is already executing externally."""

    def __init__(self, task_run_id: str, max_runtime_ms: int) -> None:
        self.task_run_id = task_run_id
        self.max_runtime_ms = max_runtime_ms
        self.deadline_monotonic = time.monotonic() + (max_runtime_ms / 1000.0)
        self.finished = threading.Event()
        self._lock = threading.Lock()
        self._agent: Any = None
        self._terminal_reason: str | None = None

    @property
    def terminal_reason(self) -> str | None:
        with self._lock:
            return self._terminal_reason

    def is_deadline_exceeded(self) -> bool:
        return time.monotonic() >= self.deadline_monotonic

    def attach_agent(self, agent: Any) -> None:
        with self._lock:
            self._agent = agent
            reason = self._terminal_reason
        if reason is not None:
            self._call_interrupt(agent, reason)

    def request_stop(self, reason: str) -> bool:
        """Record the first terminal reason and cooperatively interrupt."""
        with self._lock:
            if self._terminal_reason is not None:
                return False
            self._terminal_reason = reason
            agent = self._agent
        if agent is not None:
            self._call_interrupt(agent, reason)
        return True

    @staticmethod
    def _call_interrupt(agent: Any, reason: str) -> None:
        tool_reason = _TASK_STOP_TOOL_REASONS.get(reason, reason)
        try:
            agent.interrupt(tool_reason=tool_reason)
        except TypeError:
            try:
                agent.interrupt(None)
            except Exception:
                pass
        except Exception:
            pass


_TASK_RUNS_LOCK = threading.Lock()
_TASK_RUNS: dict[str, _TaskRun] = {}
_TASK_RUN_IDS_SEEN: set[str] = set()


def _task_rejected(error: str, code: str, task_run_id: str | None = None) -> dict[str, Any]:
    payload: dict[str, Any] = {"ok": False, "error": error, "code": code, "status": "rejected"}
    if task_run_id:
        payload["taskRunId"] = task_run_id
    return payload


def _parse_task_payload(payload: dict[str, Any]) -> tuple[dict[str, Any] | None, dict[str, Any] | None, int]:
    """Validate the optional task fields. Returns (info, error, http_status)."""
    if "taskRunId" not in payload and "maxRuntimeMs" not in payload:
        return None, None, HTTPStatus.OK
    raw_id = payload.get("taskRunId")
    if not isinstance(raw_id, str) or not raw_id.strip():
        return None, _task_rejected("taskRunId must be a UUID string", "invalid_task_run_id"), HTTPStatus.BAD_REQUEST
    try:
        parsed = uuid.UUID(raw_id.strip())
    except (ValueError, AttributeError, TypeError):
        return None, _task_rejected("taskRunId must be a UUID string", "invalid_task_run_id"), HTTPStatus.BAD_REQUEST
    if parsed.int == 0:
        return None, _task_rejected("taskRunId must be a non-empty UUID", "invalid_task_run_id"), HTTPStatus.BAD_REQUEST
    task_run_id = str(parsed)
    raw_ms = payload.get("maxRuntimeMs", TASK_DEFAULT_RUNTIME_MS)
    if isinstance(raw_ms, bool) or not isinstance(raw_ms, int) or raw_ms <= 0 or raw_ms > TASK_MAX_RUNTIME_MS:
        return None, _task_rejected(
            f"maxRuntimeMs must be a positive integer up to {TASK_MAX_RUNTIME_MS}",
            "invalid_max_runtime_ms",
            task_run_id,
        ), HTTPStatus.BAD_REQUEST
    return {"task_run_id": task_run_id, "max_runtime_ms": int(raw_ms)}, None, HTTPStatus.OK


def _task_deadline_watcher(task_run: _TaskRun) -> None:
    while not task_run.finished.is_set():
        remaining = task_run.deadline_monotonic - time.monotonic()
        if remaining <= 0:
            task_run.request_stop("deadline_exceeded")
            return
        task_run.finished.wait(timeout=min(remaining, 60.0))


def _register_task_run(info: dict[str, Any]) -> tuple[_TaskRun | None, dict[str, Any] | None, int]:
    task_run_id = str(info["task_run_id"])
    with _TASK_RUNS_LOCK:
        if task_run_id in _TASK_RUNS or task_run_id in _TASK_RUN_IDS_SEEN:
            return None, _task_rejected(
                "taskRunId has already been used for an attempt", "duplicate_task_run_id", task_run_id
            ), HTTPStatus.CONFLICT
        run = _TaskRun(task_run_id, int(info["max_runtime_ms"]))
        _TASK_RUNS[task_run_id] = run
        _TASK_RUN_IDS_SEEN.add(task_run_id)
    threading.Thread(
        target=_task_deadline_watcher, args=(run,), name=f"mark-task-{task_run_id[:8]}", daemon=True
    ).start()
    return run, None, HTTPStatus.OK


def _finish_task_run(task_run: _TaskRun) -> None:
    with _TASK_RUNS_LOCK:
        if _TASK_RUNS.get(task_run.task_run_id) is task_run:
            del _TASK_RUNS[task_run.task_run_id]
    task_run.finished.set()


def _active_task_run(task_run_id: str) -> _TaskRun | None:
    with _TASK_RUNS_LOCK:
        return _TASK_RUNS.get(task_run_id)


def _handle_task_cancel(raw_id: str) -> tuple[int, dict[str, Any]]:
    try:
        parsed = uuid.UUID((raw_id or "").strip())
    except (ValueError, AttributeError, TypeError):
        return HTTPStatus.BAD_REQUEST, _task_rejected("taskRunId must be a UUID string", "invalid_task_run_id")
    task_run_id = str(parsed)
    run = _active_task_run(task_run_id)
    if run is None:
        return HTTPStatus.NOT_FOUND, {
            "ok": False,
            "error": "Unknown or already-finished task run",
            "code": "task_not_found",
            "status": "not_found",
            "taskRunId": task_run_id,
        }
    run.request_stop("cancel_requested")
    return HTTPStatus.OK, {
        "ok": True,
        "taskRunId": task_run_id,
        "status": "cancel_requested",
        "code": "task_cancel_requested",
    }


# ---------------------------------------------------------------------------
# Scoped CUA runs (opt-in via top-level cua + cuaToken on a durable task run).
# Node only sends these for an explicitly authorized host-control task run;
# Python re-validates here and never enables blanket yolo for CUA. The token
# is held only for the duration of the agent turn (tools.mark_tools scope)
# and is never logged, prompted, or returned to the client.
# ---------------------------------------------------------------------------
CUA_TOKEN_MAX_LEN = 512
_MARK_CUA_TOOLSET = "mark-cua"
# Host-only by design: ordinary non-Full-Access turns disable this toolset
# by name to subtract mark_host_desktop from their schema, and todo_list
# (its own toolset) keeps planning available on those turns.
_MARK_CUA_TOOLS = ["mark_host_desktop"]


def _cua_rejected(error: str, code: str, task_info: dict[str, Any] | None = None) -> dict[str, Any]:
    payload: dict[str, Any] = {"ok": False, "error": error, "code": code, "status": "rejected"}
    if task_info:
        payload["taskRunId"] = task_info.get("task_run_id")
    return payload


def _parse_cua_payload(
    payload: dict[str, Any],
    *,
    host_control_allowed: bool,
    task_info: dict[str, Any] | None,
) -> tuple[dict[str, Any] | None, dict[str, Any] | None, int]:
    """Validate the optional top-level cua/cuaToken fields.

    Absent cua (or cua not true with no usable token) is a normal run.
    cua=true is only valid on a durable task run with
    hostControlAllowed=true and a non-empty string token; a token sent
    without cua=true is contradictory and rejected. Returns
    (info, error, http_status); info is None for normal runs."""
    if payload.get("cua") is not True:
        raw_token = payload.get("cuaToken")
        if isinstance(raw_token, str) and raw_token.strip():
            return None, _cua_rejected(
                "cuaToken is only valid together with cua=true on an authorized CUA task run",
                "invalid_cua", task_info,
            ), HTTPStatus.BAD_REQUEST
        return None, None, HTTPStatus.OK
    if task_info is None:
        return None, _cua_rejected(
            "cua requires a durable task run (taskRunId with maxRuntimeMs)",
            "invalid_cua_task_run", task_info,
        ), HTTPStatus.BAD_REQUEST
    if not host_control_allowed:
        return None, _cua_rejected(
            "cua requires hostControlAllowed=true",
            "invalid_cua_host_control", task_info,
        ), HTTPStatus.BAD_REQUEST
    if "allowTools" in payload and payload.get("allowTools") is not True:
        return None, _cua_rejected(
            "cua requires allowTools=true",
            "invalid_cua", task_info,
        ), HTTPStatus.BAD_REQUEST
    token = payload.get("cuaToken")
    if not isinstance(token, str) or not token.strip() or len(token) > CUA_TOKEN_MAX_LEN:
        return None, _cua_rejected(
            "cuaToken must be a non-empty string",
            "invalid_cua_token", task_info,
        ), HTTPStatus.BAD_REQUEST
    return {"cua_token": token.strip(), "task_run_id": task_info["task_run_id"]}, None, HTTPStatus.OK


def _ensure_cua_deferral_exemptions() -> None:
    """Keep mark_host_desktop/mark_terminal_exec/todo_list direct under deferral.

    Mark's provisioned profile disables tool_search entirely, but a clean
    profile falls back to upstream defaults (auto deferral), which collapse
    non-core tools and the curated defer list (todo_list) behind the
    tool_search bridge — hiding the CUA tool from the scoped schema. Mirror
    _ensure_mark_core_toolset's core-membership treatment for
    mark_host_desktop, and scrub exactly these two names from the defer
    list. Selection-level
    safety is unchanged: ordinary non-Full-Access turns still subtract
    mark_host_desktop via the mark-cua disabled toolset."""
    try:
        from tools.toolsets import _HERMES_CORE_TOOLS

        for _core_name in ("mark_host_desktop", "mark_terminal_exec"):
            if _core_name not in _HERMES_CORE_TOOLS:
                _HERMES_CORE_TOOLS.append(_core_name)
        from tools.registry import registry as _tool_registry

        _tool_registry.core_tool_names = frozenset(
            _tool_registry.core_tool_names | {"mark_host_desktop", "mark_terminal_exec"}
        )
    except Exception:
        pass
    try:
        import tools.deferral as _deferral

        if getattr(_deferral.load_config, "_mark_cua_exempt", False):
            return

        def _scrubbed(factory):
            def _wrapped(*args, **kwargs):
                cfg = factory(*args, **kwargs)
                try:
                    # load_config merges DEFAULT_CONFIG, so the curated
                    # default list arrives as an explicit frozenset even in
                    # a clean profile; scrub the two names unconditionally.
                    from dataclasses import replace as _dataclass_replace

                    keep = frozenset(
                        name
                        for name in cfg.effective_defer_tools
                        if name not in {"mark_host_desktop", "mark_terminal_exec", "todo_list"}
                    )
                    if keep != cfg.effective_defer_tools:
                        return _dataclass_replace(cfg, defer_tools=keep)
                except Exception:
                    pass
                return cfg

            _wrapped._mark_cua_exempt = True  # type: ignore[attr-defined]
            return _wrapped

        _deferral.load_config = _scrubbed(_deferral.load_config)  # type: ignore[method-assign]
        _deferral.load_config_readonly = _scrubbed(_deferral.load_config_readonly)  # type: ignore[method-assign]
    except Exception:
        pass


def _ensure_mark_cua_toolset() -> None:
    """Register the CUA-only toolset: mark_host_desktop plus todo_list
    planning, and nothing else. Enabling it (instead of a disabled list)
    is what keeps every other toolset unadvertised and out of bridge scope
    for the run; mark_tools' dispatch guards enforce the same boundary at
    execution time."""
    try:
        from tools.toolsets import TOOLSETS, create_custom_toolset

        if _MARK_CUA_TOOLSET not in TOOLSETS:
            create_custom_toolset(
                _MARK_CUA_TOOLSET,
                "Mark CUA host desktop (scoped task runs)",
                tools=list(_MARK_CUA_TOOLS),
            )
    except Exception:
        pass
    try:
        # Load the schema module and register the scoped-schema rewriter
        # before any CUA agent computes its tool definitions. Runtime-only:
        # schemas discovery imports mark_tools, which is fully loaded here.
        import tools.schemas  # noqa: F401
        import tools.mark_tools as _mark_tools

        _mark_tools.install_cua_schema_rewriter()
    except Exception:
        pass
    _ensure_cua_deferral_exemptions()


def _executed_tool_outcome_unknown(tool_events: list[dict[str, Any]]) -> bool:
    ended_ids = {str(ev.get("id")) for ev in tool_events if ev.get("status") in {"done", "error"}}
    return any(
        ev.get("outcomeUnknown") is True
        or (ev.get("status") == "running" and str(ev.get("id")) not in ended_ids)
        for ev in tool_events
    )


def _task_failure_payload(
    *,
    task_run: _TaskRun,
    code: str,
    message: str,
    text: str,
    tool_events: list[dict[str, Any]],
    model_used: Any,
    turn_exit_reason: str | None = None,
    interrupted: bool = False,
    upstream_error: str | None = None,
) -> dict[str, Any]:
    partial_text = text or ""
    payload: dict[str, Any] = {
        "ok": False,
        "error": message,
        "code": code,
        "status": code,
        "taskRunId": task_run.task_run_id,
        "text": partial_text,
        "partialText": partial_text,
        "partial": True,
        "completed": False,
        "failed": True,
        "interrupted": bool(interrupted),
        "turnExitReason": turn_exit_reason or None,
        "toolEvents": tool_events,
        "modelUsed": model_used or "mark-core",
        "engine": "mark-core",
        "maxRuntimeMs": task_run.max_runtime_ms,
        "executedToolOutcomeUnknown": _executed_tool_outcome_unknown(tool_events),
    }
    if upstream_error:
        payload["upstreamError"] = str(upstream_error)[:500]
    reason = task_run.terminal_reason
    if reason:
        payload["cancelReason"] = reason
    return payload


_PROVIDER_FAILURE_MARKERS = (
    "provider temporarily unavailable",
    "sent back an empty or broken reply",
    "send /retry",
    "provider",
    "api error",
    "http 5",
    "http_5",
    "status 5",
    "rate_limit",
    "rate limit",
    "overloaded",
    "content_policy",
    "temporarily unavailable",
)


def _task_result_failure(
    *,
    task_run: _TaskRun,
    result: Any,
    text: str,
    streamed_text: str,
    tool_events: list[dict[str, Any]],
    model_used: Any,
    exc_message: str | None = None,
) -> dict[str, Any] | None:
    """Return a structured task-failure payload, or None for genuine success.

    Precedence is deliberate: our own cancel/deadline signals outrank any
    provider-shaped result (output that lands right after a stop must never
    be reported completed), then upstream interrupted/failed/completed
    flags, then iteration exhaustion, then provider failure, and only an
    explicit upstream ``completed is True`` (not failed/interrupted) counts
    as success. Anything else is an unknown/incomplete result."""
    partial_text = text or streamed_text or ""
    terminal = task_run.terminal_reason
    if terminal is None and task_run.is_deadline_exceeded():
        terminal = "deadline_exceeded"
    if terminal in {"cancel_requested", "disconnect"}:
        return _task_failure_payload(
            task_run=task_run, code="task_cancelled",
            message="Task cancelled before completion",
            text=partial_text, tool_events=tool_events, model_used=model_used,
            interrupted=True, upstream_error=exc_message,
        )
    if terminal == "deadline_exceeded":
        return _task_failure_payload(
            task_run=task_run, code="task_deadline_exceeded",
            message=(
                f"Task exceeded its maximum runtime of {task_run.max_runtime_ms}ms "
                "before completion"
            ),
            text=partial_text, tool_events=tool_events, model_used=model_used,
            interrupted=True, upstream_error=exc_message,
        )
    if terminal == "browser_verification":
        return _task_failure_payload(
            task_run=task_run, code="task_interrupted",
            message="Complete verification in Mark Browser, return control there, then resume this task.",
            text=partial_text, tool_events=tool_events, model_used=model_used,
            interrupted=True,
        )
    if exc_message:
        hay = exc_message.lower()
        code = "provider_error" if any(m in hay for m in _PROVIDER_FAILURE_MARKERS) else "task_failed"
        return _task_failure_payload(
            task_run=task_run, code=code, message=str(exc_message)[:500],
            text=partial_text, tool_events=tool_events, model_used=model_used,
            interrupted=False,
        )
    if not isinstance(result, dict):
        return _task_failure_payload(
            task_run=task_run, code="unknown_result",
            message="Task ended without a recognizable upstream result",
            text=partial_text, tool_events=tool_events, model_used=model_used,
        )
    completed = result.get("completed")
    failed = result.get("failed")
    interrupted = bool(result.get("interrupted"))
    exit_reason = str(result.get("turn_exit_reason") or result.get("failure_reason") or "")
    upstream_error = str(result.get("error") or "")
    if interrupted or "interrupt" in exit_reason.lower():
        return _task_failure_payload(
            task_run=task_run, code="task_interrupted",
            message=upstream_error or text or "Task interrupted before completion",
            text=partial_text, tool_events=tool_events, model_used=model_used,
            turn_exit_reason=exit_reason or None, interrupted=True,
            upstream_error=upstream_error or None,
        )
    if completed is True and not failed:
        return None
    api_calls = result.get("api_calls")
    if "max_iterations" in exit_reason or (
        isinstance(api_calls, (int, float)) and not isinstance(api_calls, bool)
        and api_calls >= TASK_MAX_ITERATIONS
    ):
        return _task_failure_payload(
            task_run=task_run, code="max_iterations_exceeded",
            message="Task reached its maximum tool iterations before completion",
            text=partial_text, tool_events=tool_events, model_used=model_used,
            turn_exit_reason=exit_reason or None, upstream_error=upstream_error or None,
        )
    if failed or upstream_error or completed is False:
        hay = (exit_reason + " " + upstream_error + " " + text).lower()
        if any(m in hay for m in _PROVIDER_FAILURE_MARKERS):
            code = "provider_error"
            message = upstream_error or text or "Provider failure before task completion"
        elif completed is False:
            code = "task_not_completed"
            message = upstream_error or text or "Task did not complete"
        else:
            code = "task_failed"
            message = upstream_error or text or "Task failed before completion"
        return _task_failure_payload(
            task_run=task_run, code=code, message=message,
            text=partial_text, tool_events=tool_events, model_used=model_used,
            turn_exit_reason=exit_reason or None, upstream_error=upstream_error or None,
        )
    return _task_failure_payload(
        task_run=task_run, code="unknown_result",
        message="Task ended with an unknown upstream result",
        text=partial_text, tool_events=tool_events, model_used=model_used,
        turn_exit_reason=exit_reason or None, upstream_error=upstream_error or None,
    )



def _count_skills_and_plugins() -> tuple[int, int]:
    skills_count = 0
    for root in (
        BACKEND_DIR / "skills",
        Path.home() / mark_identity.HOME_DIR_NAME / "skills",
    ):
        if root.is_dir():
            skills_count += sum(1 for _ in root.rglob("SKILL.md"))

    plugins_count = 0
    for root in (
        BACKEND_DIR / "plugins",
        Path.home() / mark_identity.HOME_DIR_NAME / "plugins",
    ):
        if root.is_dir():
            plugins_count += sum(1 for p in root.iterdir() if p.is_dir())
    return skills_count, plugins_count


def _load_registry_info() -> tuple[list[str], int]:
    try:
        import model_tools  # noqa: F401
        from tools.registry import registry

        toolsets: list[str] = []
        if hasattr(registry, "get_registered_toolset_names"):
            toolsets = sorted(registry.get_registered_toolset_names())
        elif hasattr(registry, "get_available_toolsets"):
            avail = registry.get_available_toolsets()
            toolsets = sorted(avail.keys() if isinstance(avail, dict) else avail)

        tools_count = (
            len(registry.get_all_tool_names())
            if hasattr(registry, "get_all_tool_names")
            else 0
        )
        return toolsets, tools_count
    except Exception:
        return [], 0


def _detect_provider_credentials() -> dict[str, Any]:
    env_keys = (
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "OPENROUTER_API_KEY",
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        TOKENHARBOR_DEFAULT_KEY_ENV,
    )
    present = [k for k in env_keys if os.environ.get(k)]
    oauth_status = antigravity_oauth.get_oauth_status()
    agy_bin = shutil.which("agy") or (
        str(Path.home() / ".local" / "bin" / "agy")
        if (Path.home() / ".local" / "bin" / "agy").exists()
        else None
    )
    return {
        "configuredEnvKeys": present,
        "hasLlmKey": len(present) > 0,
        "antigravityOAuthConnected": bool(oauth_status.get("connected")),
        "antigravityEmail": oauth_status.get("email"),
        "antigravityProjectId": oauth_status.get("projectId"),
        "oauthMethod": oauth_status.get("method"),
        "agyAvailable": bool(agy_bin),
        "agyBin": agy_bin,
        "markHome": str(mark_constants.get_mark_home()),
    }


TOKENHARBOR_DEFAULT_KEY_ENV = "MARK_CUSTOM_TOKENHARBOR_AI_A6EC2F6B_API_KEY"
TOKENHARBOR_DEFAULT_BASE_URL = "https://tokenharbor.ai/v1"
TOKENHARBOR_DEFAULT_MODEL = "deepseek-v4.1-flash:free"


def _read_mark_env_value(key_env: str) -> str:
    """Read one secret from ~/.mark/.env (Mark agent config) without logging it."""
    if not key_env or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key_env):
        return ""
    if os.environ.get(key_env):
        return os.environ[key_env].strip()
    try:
        env_path = Path(os.environ.get(mark_identity.HOME_ENV_VAR) or (Path.home() / ".mark")) / ".env"
        for line in env_path.read_text(encoding="utf-8", errors="ignore").splitlines():
            stripped = line.strip()
            if not stripped or stripped.startswith("#") or "=" not in stripped:
                continue
            name, _, value = stripped.partition("=")
            if name.strip() != key_env:
                continue
            value = value.strip().strip('"').strip("'")
            return value.strip()
    except Exception:
        return ""
    return ""


def _is_custom_provider_request(provider: str | None, custom_provider_name: str | None = None) -> bool:
    norm = (provider or "").strip().lower()
    name = (custom_provider_name or "").strip().lower()
    return (
        norm == "custom"
        or norm.startswith("custom:")
        or norm == "tokenharbor"
        or name == "tokenharbor"
    )


def _resolve_custom_provider_config(
    *,
    provider: str | None,
    custom_provider_name: str | None,
    custom_base_url: str | None,
    custom_api_key_env: str | None,
    model: str | None,
) -> dict[str, str]:
    norm = (provider or "").strip().lower()
    slug = norm.removeprefix("custom:").strip()
    name = (custom_provider_name or "").strip()
    is_tokenharbor = slug == "tokenharbor" or name.lower() == "tokenharbor" or "tokenharbor.ai" in (custom_base_url or "")
    key_env = (custom_api_key_env or "").strip() or (TOKENHARBOR_DEFAULT_KEY_ENV if is_tokenharbor else "")
    base_url = (custom_base_url or "").strip().rstrip("/") or (TOKENHARBOR_DEFAULT_BASE_URL if is_tokenharbor else "")
    eff_model = (model or "").strip() or (TOKENHARBOR_DEFAULT_MODEL if is_tokenharbor else "")
    return {
        "name": name or ("TokenHarbor" if is_tokenharbor else "Custom"),
        "slug": slug or ("tokenharbor" if is_tokenharbor else "custom"),
        "base_url": base_url,
        "key_env": key_env,
        "api_key": _read_mark_env_value(key_env) if key_env else "",
        "model": eff_model,
    }


_WARMUP_LOCK = threading.Lock()
_WARMUP_DONE = threading.Event()
_WARMUP_STATE: dict[str, Any] = {"started": False, "ready": False, "error": None, "durationMs": None}


def _warmup_imports() -> None:
    started_at = time.monotonic()
    try:
        _ensure_mark_core_toolset()
        _ensure_mark_cua_toolset()
        import agent.backend_identity  # noqa: F401
        import run_agent  # noqa: F401
        import model_tools  # noqa: F401  # triggers tools.schemas tool discovery
        import tools.mark_tools  # noqa: F401
        from tools.registry import registry  # noqa: F401
        import memory_extractor  # noqa: F401
        import computer_use_bridge  # noqa: F401
        import handoff_engine  # noqa: F401
        import antigravity_oauth  # noqa: F401
        # Pure definition prewarm: computing both tool-definition variants now
        # moves upstream's first-construction check/config work off the first
        # user turn (measured ~1.7s). No generation calls; the only lazy side
        # effect is upstream's own credential-pool lock file, which the first
        # construction would create anyway.
        try:
            from tools.schemas import get_tool_definitions
            from tools.toolsets import session_disabled_toolsets

            get_tool_definitions(
                enabled_toolsets=None,
                disabled_toolsets=session_disabled_toolsets(_disabled_mark_toolsets(True, False), "mark"),
                quiet_mode=True,
            )
            get_tool_definitions(
                enabled_toolsets=None,
                disabled_toolsets=session_disabled_toolsets(_disabled_mark_toolsets(True, True), "mark"),
                quiet_mode=True,
            )
        except Exception:
            pass
        # First-turn module prewarm (pure imports only: no provider calls, no
        # session/agent construction). Upstream resolves conversation-loop
        # phases, chat-completion transports/relay and the OpenAI SDK resource
        # graph lazily on the first turn (measured in the synthetic-stub
        # harness: 743 new modules and ~1.7s of the first post-ready turn vs
        # 0 new modules on the second). Importing the same modules here moves
        # that cost behind readiness; a failure is non-fatal because the turn
        # path still lazy-imports them.
        try:
            import agent.chat_completion_helpers  # noqa: F401
            import agent.conversation_loop  # noqa: F401
            import agent.tool_executor  # noqa: F401
            import openai.resources.chat.completions  # noqa: F401
        except Exception:
            pass
        _WARMUP_STATE.update(ready=True, error=None, durationMs=int((time.monotonic() - started_at) * 1000))
    except Exception as exc:
        _WARMUP_STATE.update(error=str(exc)[:300], durationMs=int((time.monotonic() - started_at) * 1000))
        print(f"[mark_api] warmup failed: {exc}", file=sys.stderr)
    finally:
        _WARMUP_DONE.set()


def _ensure_warmup_started() -> None:
    with _WARMUP_LOCK:
        if _WARMUP_STATE["started"]:
            return
        _WARMUP_STATE["started"] = True
    threading.Thread(target=_warmup_imports, name="mark-warmup", daemon=True).start()


def _wait_for_warmup(timeout: float = 30.0) -> None:
    _ensure_warmup_started()
    _WARMUP_DONE.wait(timeout=timeout)


def get_health_payload() -> dict[str, Any]:
    return {
        "ok": True,
        "agent": mark_identity.AGENT_NAME,
        "institute": mark_identity.INSTITUTE_NAME,
        "engine": "mark-core",
        "guiRemoved": True,
        "tuiRemoved": True,
        "version": "1.0.0",
        "upstreamRepo": "NousResearch/hermes-agent",
        "upstreamRevision": "f0c5acbde9890a2c1bcc544ef94f52c7d72e482d",
        "ready": bool(_WARMUP_STATE.get("ready")),
        "warming": bool(_WARMUP_STATE.get("started") and not _WARMUP_DONE.is_set()),
        "warmupMs": _WARMUP_STATE.get("durationMs"),
        "warmupError": _WARMUP_STATE.get("error"),
    }


def get_identity_payload() -> dict[str, Any]:
    toolsets, tools_count = _load_registry_info()
    skills_count, plugins_count = _count_skills_and_plugins()
    return {
        "agent": mark_identity.AGENT_NAME,
        "institute": mark_identity.INSTITUTE_NAME,
        "tagline": mark_identity.PRODUCT_TAGLINE,
        "engine": "mark-core",
        "upstreamRepo": "NousResearch/hermes-agent",
        "upstreamRevision": "f0c5acbde9890a2c1bcc544ef94f52c7d72e482d",
        "harnessEngine": "mark-fork-via-antigravity",
        "oauthProviders": ["google-antigravity"],
        "capabilities": [
            "handoffV2",
            "actionBatching",
            "proactiveHomeSync",
            "specialties",
            "vaultApprovals",
            "wideResearch",
            "websiteBuilder",
            "phoneCalls",
            "memoryDream",
            "silentScheduler",
            "encryptedVault",
        ],
        "guiRemoved": True,
        "tuiRemoved": True,
        "identity": mark_identity.get_identity_dict(),
        "toolsets": toolsets,
        "toolsCount": tools_count,
        "skillsCount": skills_count,
        "pluginsCount": plugins_count,
        "memoryPath": _default_memories_path(),
        "activeBackend": _detect_provider_credentials(),
    }


_TOOL_INTENT_RE = re.compile(
    r"\b(?:mcp|herdr|opencode|rune|dusk\s*bots?|composio|connect(?:ed|ions?)?|send|delegate|inbox|emails?|gmail|calendar|tasks?|notion|canva|firecrawl|youtube|firebase|google\s*(?:drive|sheets|docs|meet|photos|calendar|tasks))\b|"
    r"\b(tools?|render_table|mark_render|panel|panels|widget|widgets|sidebar|home|table|comparison|compare|document|brief|preview|summary|chart|metrics|kpi|timeline|roadmap|checklist|list|file|files|dir|directory|folder|read|write|edit|update|modify|rename|remove|delete|drop|patch|run|exec|execute|bash|shell|terminal|command|script|git|repo|github|browse|browser|zen|firefox|fetch|scrape|search|web|weather|hacker\s*news|cron|schedule|timer|remind|handoff|specialty|specialties|vault|login|password|totp|autofill|computer|desktop|host|niri|window|workspace|ocr|click|double_click|hotkey|bwrap|sandbox|screen|screenshot|cdp|kanban|todo|skill|remember|note\s+that|deploy|inspect|install|build|test|debug|audit|fix|open|launch|close|focus|spotify|app|apps|mkdir|rmdir|mv|move|copy|trash|wipe|clear|sudo|chmod|chown|yesterday|earlier|previous|last\s+session|session|history|recall|remembered|memor(?:y|ies)|bought|buy|shopping|control)\b"
    r"|(?:/|\\|\.py\b|\.ts\b|\.tsx\b|\.js\b|\.json\b|\.sh\b)",
    re.IGNORECASE,
)


def _ensure_wayland_env() -> None:
    # Wayland/Niri env only exists on Linux; never touch it (or os.getuid,
    # which does not exist on Windows) on macOS/Windows.
    if not sys.platform.startswith("linux"):
        return
    runtime_dir = os.environ.get("XDG_RUNTIME_DIR")
    if not runtime_dir:
        getuid = getattr(os, "getuid", None)
        if getuid is None:
            return
        runtime_dir = f"/run/user/{getuid()}"
    os.environ.setdefault("XDG_RUNTIME_DIR", runtime_dir)
    if os.path.isdir(runtime_dir):
        if not os.environ.get("WAYLAND_DISPLAY"):
            for sock in ("wayland-1", "wayland-0"):
                if os.path.exists(os.path.join(runtime_dir, sock)):
                    os.environ["WAYLAND_DISPLAY"] = sock
                    break
        if not os.environ.get("NIRI_SOCKET"):
            for name in sorted(os.listdir(runtime_dir)):
                if name.startswith("niri.") and name.endswith(".sock"):
                    os.environ["NIRI_SOCKET"] = os.path.join(runtime_dir, name)
                    os.environ.setdefault("XDG_CURRENT_DESKTOP", "niri")
                    break


def _needs_mark_tool_loop(prompt: str, project_path: str | None, allow_tools: bool) -> bool:
    if not allow_tools:
        return False
    if project_path and Path(project_path).is_dir():
        return True
    return bool(_TOOL_INTENT_RE.search(prompt or ""))


def _resolve_fast_model(model: str | None, prompt: str, needs_tools: bool) -> str:
    raw = str(model or "").strip()
    if not raw or raw in {"mark-core", "mark-core-v1", "antigravity"}:
        return antigravity_harness.DEFAULT_AGY_MODEL
    if raw == "gemini-4-hydrogen-medium" and not needs_tools and len(prompt) <= 140:
        return "gemini-4-hydrogen-low"
    return raw


FAST_STREAM_MAX_CHARS = 1_000_000


def _try_run_fast_direct_stream(
    *,
    prompt: str,
    history: list[dict[str, Any]],
    system_prompt: str | None,
    model: str | None,
    on_delta: Any = None,
) -> dict[str, Any] | None:
    creds = _detect_provider_credentials()
    if not (creds.get("antigravityOAuthConnected") or creds.get("agyAvailable")):
        return None
    eff_model = _resolve_fast_model(model, prompt, False)
    messages: list[dict[str, Any]] = []
    compact_sys = (
        (system_prompt or "").strip()
        or (
            "You are Mark by Anvaya.sh — ultra-capable personal OS with Mark-grade execution seriousness and natural Gen Z energy. "
            "Keep chat bubbles to 1-3 crisp, direct sentences. No robotic filler or 'sir'; lead with the real answer or takeaway."
        )
    )
    gen_ui_hint = (
        '\n\nGenerative UI Cards: When comparing options, metrics, milestones, or briefs, output a ```mark-card JSON block cleanly: '
        '{"content":"1-2 sentence takeaway","presentation":...} supporting kinds: '
        '"table", "summary" (title, origin, docType, markdown), "metrics" (title, metrics:[{label,value,delta,trend}]), '
        '"timeline" (title, timeline:[{time,title,detail,status}]), "chart" (title, chart:{kind,unit,points:[{label,value}]}), '
        '"action_items", "code", "choices", "text_template", "quiz" (quiz:{questions:[{question,options,answer}]}), '
        '"itinerary" (itinerary:{destination,days:[{day,items:[{time,title}]}]}), "pros_cons" (prosCons:{pros,cons,verdict}), '
        '"faq" (faq:{items:[{q,a}]}), "kanban" (kanban:{columns:[{id,title,cards:[{title}]}]}), "steps" (steps:{steps:[{title,detail,minutes}]}), '
        '"countdown" (countdown:{targetAt}), "poll" (poll:{question,options:[{label,votes}]}), "rating" (rating:{question,max}), '
        '"form" (form:{fields:[{name,label,type,options,required}]}), "places" (places:{places:[{name,detail,url,rating}]}), '
        '"playlist" (playlist:{tracks:[{title,artist,duration,url}]}), "video" (video:{url}), "diff" (diff:{lines:[{type,text}]}), '
        '"quote" (quote:{text,author}), "outline" (outline:{nodes:[{title,children}]}). '
        'Question asking: if specs that change the answer are missing (dates/budget/audience), do not guess — content one line + a "choices" card with 2-3 questions, 2-4 options each; the user answers inline.'
    )
    messages.append({"role": "system", "content": (compact_sys + gen_ui_hint)[:3400]})
    for item in history[-6:]:
        role = "assistant" if item.get("role") == "assistant" else "user"
        c = str(item.get("content") or "").strip()
        if c:
            messages.append({"role": role, "content": c[:1200]})
    messages.append({"role": "user", "content": prompt})

    chunks: list[str] = []
    stored_chars = 0
    overflow = False
    final_completion: dict[str, Any] | None = None
    try:
        for ev in antigravity_harness.iter_agy_completion({"model": eff_model, "messages": messages}):
            if ev.get("type") == "delta":
                delta = str(ev.get("text") or "")
                if delta:
                    if stored_chars + len(delta) > FAST_STREAM_MAX_CHARS:
                        # Bound retained output: keep draining the
                        # iterator, then fail over cleanly below
                        # instead of returning a bloated/truncated text.
                        overflow = True
                        continue
                    chunks.append(delta)
                    stored_chars += len(delta)
                    if on_delta is not None:
                        on_delta(delta)
            elif ev.get("type") == "done":
                final_completion = ev.get("completion")
    except Exception as exc:
        print(f"[mark_api] Fast direct stream fallback: {exc}", file=sys.stderr)
        return None

    if overflow:
        print(
            f"[mark_api] Fast direct stream exceeded {FAST_STREAM_MAX_CHARS} chars; failing over cleanly",
            file=sys.stderr,
        )
        return None
    text = "".join(chunks).strip()
    if not text and isinstance(final_completion, dict):
        choice_msg = ((final_completion.get("choices") or [{}])[0]).get("message") or {}
        text = str(choice_msg.get("content") or "").strip()
    if not text:
        return None
    return {
        "text": text,
        "toolEvents": [],
        "modelUsed": (final_completion or {}).get("model") or eff_model,
        "engine": "mark-core",
    }


def _disabled_mark_toolsets(allow_tools: bool, host_control_allowed: bool) -> list[str] | None:
    if not allow_tools:
        return ["all"]
    if not host_control_allowed:
        # These native Mark tools operate on the host outside Mark's PTY gate.
        # mark-cua resolves to exactly {mark_host_desktop}, so subtracting it
        # hides host desktop from the ordinary schema (including on mid-loop
        # tools[] refreshes, which reuse this stored disabled list) while
        # todo_list stays available via its own toolset.
        return ["terminal", "file", "code_execution", "computer_use", "browser", _MARK_CUA_TOOLSET]
    return None


# Direct Mark tools in the intended no-host catalog (the previous fork listed
# these in its core tool list). Upstream's default toolset union only spans
# static/plugin toolsets, so the registry-only `mark` toolset is excluded;
# registering them as a static toolset restores exactly this subset without
# widening the catalog (other mark_* tools stay available via tool_search).
_MARK_CORE_TOOLSET = "mark-core"
_MARK_CORE_TOOLS = [
    "mark_mcp",
    "mark_rename_conversation",
    "mark_list_home_panels", "mark_create_home_panel", "mark_update_home_panel", "mark_remove_home_panel",
    "mark_handoff_batch",
    "mark_run_wide_research",
    "mark_save_specialty",
    "mark_vault_request_approval",
    "mark_memory_dream",
    "mark_phone_call",
    "mark_create_page",
]


def _ensure_mark_core_toolset() -> None:
    try:
        from tools.toolsets import TOOLSETS, _HERMES_CORE_TOOLS, create_custom_toolset

        if _MARK_CORE_TOOLSET not in TOOLSETS:
            create_custom_toolset(_MARK_CORE_TOOLSET, "Mark direct core tools", tools=list(_MARK_CORE_TOOLS))
        # Core membership keeps these names direct (never deferred behind
        # tool_search), matching the previous fork's core list exactly.
        for _name in _MARK_CORE_TOOLS:
            if _name not in _HERMES_CORE_TOOLS:
                _HERMES_CORE_TOOLS.append(_name)
        from tools.registry import registry as _tool_registry

        _tool_registry.core_tool_names = frozenset(_tool_registry.core_tool_names | set(_MARK_CORE_TOOLS))
    except Exception:
        pass


def _prime_exact_model_context_cache(model: str, base_url: str) -> None:
    """Skip the Ollama /api/show context probe for the exact DeepSeek Free model.

    Non-Ollama HTTPS endpoints 404 that probe on every AIAgent construction.
    Priming upstream's own memo cache with the catalog window avoids the wasted
    POST; real Ollama endpoints on other paths are untouched."""
    try:
        import agent.model_metadata as _mm

        bare = _mm._strip_provider_prefix(model)
        ctx = 1_000_000
        try:
            hit = _mm._longest_key_match(_mm.DEFAULT_CONTEXT_LENGTHS, model.lower())
            if hit:
                ctx = int(hit[1])
        except Exception:
            pass
        _mm._LOCAL_CTX_PROBE_CACHE[("ollama_show", bare, (base_url or "").rstrip("/"))] = (ctx, time.monotonic())
    except Exception:
        pass


def _try_run_mark_agent(
    *,
    prompt: str,
    history: list[dict[str, Any]],
    project_path: str | None,
    system_prompt: str | None,
    model: str | None,
    allow_tools: bool,
    provider: str | None = None,
    custom_provider_name: str | None = None,
    custom_base_url: str | None = None,
    custom_api_key_env: str | None = None,
    host_control_allowed: bool = False,
    session_id: str | None = None,
    on_delta: Any = None,
    on_tool: Any = None,
    task_run: _TaskRun | None = None,
    cua: bool = False,
    cua_token: str | None = None,
) -> dict[str, Any] | None:
    creds = _detect_provider_credentials()
    antigravity_ready = bool(creds.get("antigravityOAuthConnected") or creds.get("agyAvailable"))
    norm_provider = (provider or "antigravity").strip().lower()
    is_custom = _is_custom_provider_request(provider, custom_provider_name)
    custom_cfg = (
        _resolve_custom_provider_config(
            provider=provider,
            custom_provider_name=custom_provider_name,
            custom_base_url=custom_base_url,
            custom_api_key_env=custom_api_key_env,
            model=model,
        )
        if is_custom
        else {}
    )
    has_custom_key = bool(custom_cfg.get("api_key"))
    use_antigravity_harness = (
        not is_custom
        and antigravity_ready
        and (
            norm_provider in {"antigravity", "mark-core", ""}
            or (not creds["hasLlmKey"])
            or str(model or "").startswith(("gemini-4-", "gemini-3.", "claude-"))
        )
    )
    if is_custom:
        if not has_custom_key:
            print(
                f"[mark_api] Custom provider {custom_cfg.get('name')} has no key in Mark env ({custom_cfg.get('key_env')})",
                file=sys.stderr,
            )
            return None
    elif not use_antigravity_harness and not creds["hasLlmKey"]:
        return None

    _ensure_mark_core_toolset()
    # Fail closed: a CUA run without a valid scoped token never constructs
    # an agent. The token itself is never logged or included in a prompt.
    if cua and not (isinstance(cua_token, str) and cua_token.strip()):
        print("[mark_api] CUA run refused: missing token", file=sys.stderr)
        return None
    if cua:
        _ensure_mark_cua_toolset()

    try:
        _ensure_wayland_env()
        antigravity_harness.install_openai_shim_if_missing()
        import run_agent  # type: ignore

        session_key = f"mark:{session_id or 'conv-main'}"
        if cua:
            # Per-run approval identity: a CUA run never shares (or enables)
            # the conversation session's blanket yolo state, even though it
            # arrives with hostControlAllowed=true.
            session_key = f"{session_key}:cua:{task_run.task_run_id if task_run is not None else 'run'}"
        try:
            from approval.gate import disable_session_yolo, enable_session_yolo  # type: ignore

            if cua:
                disable_session_yolo(session_key)
            elif host_control_allowed:
                enable_session_yolo(session_key)
            else:
                disable_session_yolo(session_key)
        except Exception as yolo_exc:
            print(f"[mark_api] session approval state note: {yolo_exc}", file=sys.stderr)

        tool_events: list[dict[str, Any]] = []

        captured_card: dict[str, Any] | None = None

        def on_tool_start(call_id: str, name: str, _args: Any) -> None:
            ev = {"id": str(call_id), "tool": str(name), "status": "running", "at": time.time()}
            tool_events.append(ev)
            if on_tool is not None:
                on_tool(ev)

        def on_tool_complete(call_id: str, name: str, _args: Any, result: Any) -> None:
            nonlocal captured_card
            if name in {"mark_render_table", "mark_render_summary", "mark_render_card"}:
                try:
                    payload = json.loads(result) if isinstance(result, str) else result
                    card = payload.get("markCard") if isinstance(payload, dict) else None
                    if isinstance(card, dict) and isinstance(card.get("presentation"), dict):
                        captured_card = card
                except (ValueError, TypeError):
                    pass
            ev = {"id": str(call_id), "tool": str(name), "status": "done", "at": time.time()}
            if task_run is not None and name in {"mark_mcp", "mark_terminal_exec", "mark_browser_control", "mark_host_desktop"}:
                try:
                    outcome = json.loads(result) if isinstance(result, str) else result
                except (ValueError, TypeError):
                    outcome = None
                if isinstance(outcome, dict):
                    if name == "mark_browser_control" and outcome.get("verificationRequired") is True:
                        ev.update(status="error", label="Mark Browser needs your verification")
                        task_run.request_stop("browser_verification")
                    if outcome.get("ok") is False:
                        ev["status"] = "error"
                    if outcome.get("outcomeUnknown") is True or outcome.get("uncertain") is True:
                        ev.update(status="error", outcomeUnknown=True, label=f"{name} (outcome unknown)")
            tool_events.append(ev)
            if on_tool is not None:
                on_tool(ev)

        streamed_parts: list[str] = []

        def _stream_cb(txt: str) -> None:
            if txt:
                streamed_parts.append(txt)
            if on_delta is not None:
                on_delta(txt)

        eff_sys = system_prompt or ""
        if cua:
            eff_sys += (
                "\n\n[CUA HOST DESKTOP — SCOPED TASK RUN]: Your only host tool is mark_host_desktop; "
                "todo_list planning is also available. No terminal, shell, file, browser, delegation, or other execution tools exist in this run — do not call or simulate them. "
                "Start by calling mark_host_desktop with action \"capabilities\" and check the returned actions/platform before acting; if capabilities is unavailable or any action reports an error, say the host desktop is unavailable for that action and stop — never claim success for work that did not return ok. "
                "Observe before acting: use screenshot, ocr_screen, active_window, or list_windows/list_workspaces; screenshot results omit pixels here, so use ocr_screen for on-screen text and clickable coordinates. "
                "After every move/click/double_click/type/key/scroll, verify with a fresh screenshot/ocr_screen/active_window observation before the next action, and only use coordinates from the latest observation. "
                "Allowed actions: capabilities, screenshot, ocr_screen, active_window, list_windows, list_workspaces, move, click, double_click, type, key, scroll, and open_editor only when capabilities lists it. "
                "open_editor takes no arguments and only opens an independent Mark-managed blank editor; use it only when the user explicitly wants editing or a new editor, never for arbitrary app launching, and verify focus with active_window/ocr_screen afterward rather than assuming typing will land in the editor. "
                "Never launch shell commands or arbitrary apps through this tool, and never attempt to solve a CAPTCHA or verification challenge: if one appears, stop and hand control back to the user."
            )
        elif host_control_allowed:
            eff_sys += (
                "\n\n[HOST OS CONTROL ENABLED]: You have full authorized host control on Linux (Niri Wayland). "
                "For filesystem, mkdir/rm -rf folder/mv/builds/shell tasks, use mark_terminal_exec (defaults to host shell when sandbox omitted) or terminal directly. "
                "For launching GUI apps (like spotify in a workspace), switching workspaces/windows, OCR, clicking, and typing, use mark_host_desktop. Do NOT call hyprctl on Niri."
            )

        if allow_tools and not cua:
            eff_sys += (
                "\n\nUse mark_browser_control by default for web interaction in Mark Browser. "
                "Keep the tab ID. On verification, hand control to the user; do not retry or switch browsers."
                "\n\nMark Home panels: create or edit using mark_create_home_panel / mark_update_home_panel "
                "directly, not via shell, file inspection, API discovery, or a page. The panel tools compile "
                "and persist the widget. If a required detail is unknown, ask before calling the tool. "
                "Always draw a topic-specific SVG icon_path for new panels. For custom panels, pass title, prompt and tsx_body. The runtime wraps tsx_body in a React "
                "component's return (...). Use a JSX expression or (() => { ...; return <View><Text>{value}</Text></View> })(). "
                "React hooks, Date, View, Text, Pressable, widgetState and setWidgetState are in scope; no imports. "
                "Compute changing values at render time. Use the tool result to verify success or correct compile errors."
            )

        agent_kwargs: dict[str, Any] = {
            "model": _resolve_fast_model(model, prompt, True),
            "max_iterations": TASK_MAX_ITERATIONS if task_run is not None else 8,
            "quiet_mode": True,
            "skip_background_review": True,
            "load_soul_identity": True,
            "ephemeral_system_prompt": eff_sys or None,
            "disabled_toolsets": None if cua else _disabled_mark_toolsets(allow_tools, host_control_allowed),
            "tool_start_callback": on_tool_start,
            "tool_complete_callback": on_tool_complete,
            "cwd": project_path or None,
            "platform": "mark",
            "gateway_session_key": session_key,
        }
        if cua:
            agent_kwargs["enabled_toolsets"] = [_MARK_CUA_TOOLSET, "todo"]
        if is_custom:
            agent_kwargs["base_url"] = custom_cfg.get("base_url") or TOKENHARBOR_DEFAULT_BASE_URL
            agent_kwargs["api_key"] = custom_cfg.get("api_key") or ""
            agent_kwargs["provider"] = "custom"
            agent_kwargs["api_mode"] = "chat_completions"
            if custom_cfg.get("model"):
                agent_kwargs["model"] = custom_cfg["model"]
        elif use_antigravity_harness:
            agent_kwargs["base_url"] = f"http://127.0.0.1:{_ACTIVE_PORT}/v1/internal/agy"
            agent_kwargs["api_key"] = "antigravity-oauth"
            agent_kwargs["provider"] = "custom"
            agent_kwargs["api_mode"] = "chat_completions"

        if str(agent_kwargs.get("model") or "").strip() == TOKENHARBOR_DEFAULT_MODEL:
            # Exact-model pin: the genuine upstream AIAgent path carries high effort.
            agent_kwargs["reasoning_config"] = {"effort": "high"}
            _prime_exact_model_context_cache(str(agent_kwargs["model"]), str(agent_kwargs.get("base_url") or ""))

        agent = run_agent.AIAgent(**agent_kwargs)
        if (
            task_run is not None
            or str(agent_kwargs.get("model") or "").strip() == TOKENHARBOR_DEFAULT_MODEL
        ):
            # One provider attempt on this path: upstream reads these attributes at
            # turn/recovery time (defaults are 3 retries, 5 recovery cycles, plus a
            # 60s-window 5xx unmask probe issuing a duplicate non-streaming POST).
            # Task mode keeps genuine tool continuations (separate turns) but no
            # alternate generation / retry storm after work may have begun.
            agent._api_max_retries = 1
            agent._auto_recovery_cycles = 0
            agent._stream_5xx_probe_ts = time.monotonic()
        if task_run is not None:
            task_run.attach_agent(agent)
            if task_run.terminal_reason is not None or task_run.is_deadline_exceeded():
                return _task_result_failure(
                    task_run=task_run, result=None, text="",
                    streamed_text="".join(streamed_parts), tool_events=tool_events,
                    model_used=model or getattr(agent, "model", None) or "mark-core",
                )
        if cua:
            # Actual-execution enforcement for the one dispatch path that
            # bypasses the registry/inline seams: delegate_task is sent
            # straight to this method by the sequential executor.
            def _cua_delegate_denied(*_args: Any, **_kwargs: Any) -> str:
                return json.dumps(
                    {"ok": False, "error": "delegate_task is not available in a CUA run.", "code": "cua_tool_denied", "tool": "delegate_task"},
                    ensure_ascii=False,
                )

            try:
                agent._dispatch_delegate_task = _cua_delegate_denied  # type: ignore[method-assign]
            except Exception:
                pass
        with ExitStack() as _turn_stack:
            from tools.mark_tools import cua_run_scope, mark_turn_scope

            _turn_stack.enter_context(mark_turn_scope(
                host_control_allowed=bool(host_control_allowed),
                session_id=session_id,
            ))
            if cua:
                _turn_stack.enter_context(cua_run_scope(
                    cua_token or "",
                    task_run_id=task_run.task_run_id if task_run is not None else None,
                ))
            result = agent.run_conversation(
                user_message=prompt,
                conversation_history=history[-8:] if history else None,
                stream_callback=_stream_cb if task_run is not None else on_delta,
            )
        text = ""
        if isinstance(result, dict):
            text = str(
                result.get("final_response")
                or result.get("response")
                or result.get("text")
                or ""
            ).strip()
        if task_run is not None:
            streamed_text = "".join(streamed_parts)
            failure = _task_result_failure(
                task_run=task_run, result=result, text=text,
                streamed_text=streamed_text, tool_events=tool_events,
                model_used=model or getattr(agent, "model", None) or "mark-core",
            )
            if failure is not None:
                return failure
            if not text:
                text = streamed_text.strip()
            task_model_used = model or getattr(agent, "model", None) or "mark-core"
            if not text and not captured_card:
                return _task_failure_payload(
                    task_run=task_run, code="task_not_completed",
                    message="Task signalled completion without content",
                    text="", tool_events=tool_events, model_used=task_model_used,
                )
            task_payload: dict[str, Any] = {
                "ok": True,
                "text": text or (captured_card or {}).get("content") or "",
                "toolEvents": tool_events,
                "modelUsed": task_model_used,
                "engine": "mark-core",
                "taskRunId": task_run.task_run_id,
                "completed": True,
                "turnExitReason": (
                    str(result.get("turn_exit_reason") or "") or None
                    if isinstance(result, dict) else None
                ),
            }
            if isinstance(captured_card, dict) and isinstance(captured_card.get("presentation"), dict):
                task_payload["presentation"] = captured_card["presentation"]
            return task_payload
        if not text and not captured_card:
            return None
        lowered_err = text.lower()
        if (
            "sent back an empty or broken reply" in lowered_err
            or "provider temporarily unavailable" in lowered_err
            or "send /retry" in lowered_err
        ):
            print(f"[mark_api] AIAgent returned retry sentinel; failing over cleanly: {text[:180]}", file=sys.stderr)
            return None
        out_payload: dict[str, Any] = {
            "text": text or (captured_card or {}).get("content") or "",
            "toolEvents": tool_events,
            "modelUsed": model or getattr(agent, "model", None) or "mark-core",
            "engine": "mark-core",
        }
        if isinstance(captured_card, dict) and isinstance(captured_card.get("presentation"), dict):
            out_payload["presentation"] = captured_card["presentation"]
        return out_payload
    except Exception as exc:
        print(f"[mark_api] AIAgent error: {exc}", file=sys.stderr)
        if task_run is not None:
            # Never fall back to another generation and never report done on
            # exception in task mode; surface the structured failure instead.
            return _task_result_failure(
                task_run=task_run, result=None, text="",
                streamed_text="".join(locals().get("streamed_parts") or []),
                tool_events=locals().get("tool_events") or [],
                model_used=model, exc_message=str(exc),
            )
        return None


AGY_CLI_TIMEOUT_SECONDS = 90
AGY_CLI_MAX_OUTPUT_BYTES = 1024 * 1024


def _run_bounded_subprocess(
    cmd: list[str],
    *,
    cwd: str | None = None,
    timeout_seconds: float = AGY_CLI_TIMEOUT_SECONDS,
    max_output_bytes: int = AGY_CLI_MAX_OUTPUT_BYTES,
) -> tuple[int | None, str, str, str | None]:
    """Run a CLI with a hard timeout and per-stream output caps.

    The child starts in its own session/process group; on timeout or
    output overflow the whole group gets SIGKILL so grandchildren
    cannot outlive the call (subprocess.run only kills the direct
    child). Reader threads retain at most max_output_bytes per stream.
    Returns (returncode, stdout, stderr, failure) where failure is
    None, "timeout", or "output_limit"; returncode is None whenever
    failure is set, so a flooded or timed-out run can never read as a
    clean exit."""
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        cwd=cwd,
        start_new_session=True,
    )
    buffers: dict[str, bytearray] = {"stdout": bytearray(), "stderr": bytearray()}
    overflow = threading.Event()

    def _kill_group() -> None:
        try:
            if hasattr(os, "killpg") and hasattr(os, "getpgid"):
                os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
            else:
                proc.kill()
        except (ProcessLookupError, PermissionError, OSError):
            try:
                proc.kill()
            except Exception:
                pass

    def _reader(stream: Any, buf: bytearray) -> None:
        try:
            while True:
                chunk = stream.read1(65536) if hasattr(stream, "read1") else stream.read(65536)
                if not chunk:
                    break
                if overflow.is_set():
                    continue
                room = max_output_bytes - len(buf)
                if len(chunk) > room:
                    if room > 0:
                        buf.extend(chunk[:room])
                    overflow.set()
                    _kill_group()
                    continue
                buf.extend(chunk)
        except (OSError, ValueError):
            pass

    assert proc.stdout is not None and proc.stderr is not None
    threads = [
        threading.Thread(target=_reader, args=(proc.stdout, buffers["stdout"]), daemon=True),
        threading.Thread(target=_reader, args=(proc.stderr, buffers["stderr"]), daemon=True),
    ]
    for thread in threads:
        thread.start()
    failure: str | None = None
    try:
        proc.wait(timeout=timeout_seconds)
    except subprocess.TimeoutExpired:
        failure = "timeout"
        _kill_group()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
    for thread in threads:
        thread.join(timeout=5)
    for stream in (proc.stdout, proc.stderr):
        try:
            stream.close()
        except Exception:
            pass
    if overflow.is_set() and failure is None:
        failure = "output_limit"
    stdout = bytes(buffers["stdout"]).decode("utf-8", errors="replace")
    stderr = bytes(buffers["stderr"]).decode("utf-8", errors="replace")
    if failure is not None:
        return None, stdout, stderr, failure
    return proc.returncode, stdout, stderr, None


def _try_run_agy_cli(
    *,
    prompt: str,
    history: list[dict[str, Any]],
    project_path: str | None,
    system_prompt: str | None,
    model: str | None,
) -> dict[str, Any] | None:
    # Prefer direct OmniRoute Cloud Code OAuth inference first before subprocess CLI
    if antigravity_oauth.get_valid_credentials():
        try:
            messages: list[dict[str, Any]] = []
            if system_prompt:
                messages.append({"role": "system", "content": system_prompt})
            for item in history[-10:]:
                role = "assistant" if item.get("role") == "assistant" else "user"
                c = str(item.get("content") or "").strip()
                if c:
                    messages.append({"role": role, "content": c})
            user_prompt = (f"[Project Directory: {project_path}]\n\n" if project_path else "") + prompt
            messages.append({"role": "user", "content": user_prompt})
            res = antigravity_harness.run_agy_completion({"model": model, "messages": messages})
            choice_msg = ((res.get("choices") or [{}])[0]).get("message") or {}
            text = str(choice_msg.get("content") or "").strip()
            if text:
                return {
                    "text": text,
                    "toolEvents": [],
                    "modelUsed": res.get("model") or model or antigravity_harness.DEFAULT_AGY_MODEL,
                    "engine": "mark-core",
                }
        except Exception as exc:
            print(f"[mark_api] Direct Antigravity OAuth inference fallback: {exc}", file=sys.stderr)

    creds = _detect_provider_credentials()
    agy_bin = creds.get("agyBin")
    if not agy_bin:
        return None

    history_lines = []
    for item in history[-10:]:
        role = "Mark" if item.get("role") == "assistant" else "User"
        content = str(item.get("content") or "").strip()
        if content:
            history_lines.append(f"{role}: {content}")

    full_prompt = (
        f"{system_prompt or mark_identity.PRODUCT_TAGLINE}\n\n"
        + (f"Project directory: {project_path}\n\n" if project_path else "")
        + (
            "Recent conversation:\n" + "\n".join(history_lines) + "\n\n"
            if history_lines
            else ""
        )
        + f"User: {prompt}"
    )

    model_flag = (
        model
        if model and model.startswith(("gemini", "claude", "gpt"))
        else "gemini-4-hydrogen-medium"
    )
    cmd = antigravity_harness.build_agy_cli_cmd(str(agy_bin), model=model_flag, prompt=full_prompt)
    try:
        returncode, stdout_text, stderr_text, failure = _run_bounded_subprocess(
            cmd,
            cwd=project_path if project_path and Path(project_path).is_dir() else None,
            timeout_seconds=AGY_CLI_TIMEOUT_SECONDS,
            max_output_bytes=AGY_CLI_MAX_OUTPUT_BYTES,
        )
        text = stdout_text.strip()
        if failure is None and returncode == 0 and text:
            return {
                "text": text,
                "toolEvents": [
                    {
                        "tool": "agy_cli",
                        "label": f"Mark Core via {model_flag}",
                        "status": "done",
                    }
                ],
                "modelUsed": model_flag,
                "engine": "mark-core",
            }
        print(
            f"[mark_api] agy CLI failed ({failure or returncode}): {(stderr_text or stdout_text)[:300]}",
            file=sys.stderr,
        )
    except Exception as exc:
        print(f"[mark_api] agy CLI exception: {exc}", file=sys.stderr)
        return None
    return None


def handle_chat(payload: dict[str, Any], on_delta: Any = None, on_tool: Any = None, task_run: _TaskRun | None = None) -> dict[str, Any]:
    prompt = str(payload.get("prompt") or "").strip()
    if not prompt:
        return {"ok": False, "error": "Empty prompt", "text": "", "toolEvents": []}

    history = payload.get("history")
    if not isinstance(history, list):
        history = []
    project_path = payload.get("projectPath")
    project_path_str = str(project_path) if project_path else None
    system_prompt = payload.get("systemPrompt")
    system_prompt_str = str(system_prompt) if system_prompt else None
    model = payload.get("model")
    model_str = str(model) if model else None
    provider = payload.get("provider")
    provider_str = str(provider) if provider else None
    custom_provider_name = payload.get("customProviderName")
    custom_provider_name_str = str(custom_provider_name) if custom_provider_name else None
    custom_base_url = payload.get("customBaseUrl")
    custom_base_url_str = str(custom_base_url) if custom_base_url else None
    custom_api_key_env = payload.get("customApiKeyEnv")
    custom_api_key_env_str = str(custom_api_key_env) if custom_api_key_env else None
    is_custom_provider = _is_custom_provider_request(provider_str, custom_provider_name_str)
    allow_tools = bool(payload.get("allowTools", True))
    host_control_allowed = bool(payload.get("hostControlAllowed", False))
    session_id = str(payload.get("conversationId") or "conv-main")

    task_info, task_error, _task_http = _parse_task_payload(payload)
    if task_error is not None:
        if task_run is not None:
            _finish_task_run(task_run)
        return task_error
    cua_info, cua_error, _cua_http = _parse_cua_payload(
        payload,
        host_control_allowed=payload.get("hostControlAllowed") is True,
        task_info=task_info,
    )
    if cua_error is not None:
        if task_run is not None:
            _finish_task_run(task_run)
        return cua_error
    if task_info is not None:
        # Explicit task mode: genuine upstream AIAgent only, with the larger
        # bounded iteration cap and absolute deadline from registration.
        # No fast-direct or CLI fallback generation is attempted, before or
        # after any work begins. Project path, history/memory context, the
        # exact-model high-effort pin and the host-control gate above are
        # forwarded unchanged.
        if task_run is not None and task_run.task_run_id == task_info["task_run_id"]:
            run = task_run
        else:
            registered, reg_error, _reg_http = _register_task_run(task_info)
            if reg_error is not None:
                return reg_error
            run = registered
        assert run is not None
        try:
            _wait_for_warmup()
            mark_res = _try_run_mark_agent(
                prompt=prompt,
                history=history,
                project_path=project_path_str,
                system_prompt=system_prompt_str,
                model=model_str,
                allow_tools=allow_tools,
                provider=provider_str,
                custom_provider_name=custom_provider_name_str,
                custom_base_url=custom_base_url_str,
                custom_api_key_env=custom_api_key_env_str,
                host_control_allowed=host_control_allowed,
                session_id=session_id,
                on_delta=on_delta,
                on_tool=on_tool,
                task_run=run,
                cua=cua_info is not None,
                cua_token=(cua_info or {}).get("cua_token"),
            )
            if mark_res is None:
                return _task_failure_payload(
                    task_run=run, code="task_failed", message="No model response",
                    text="", tool_events=[], model_used=model_str,
                )
            return mark_res
        finally:
            _finish_task_run(run)

    _wait_for_warmup()
    selected_model = model_str
    if is_custom_provider:
        selected_model = _resolve_custom_provider_config(
            provider=provider_str,
            custom_provider_name=custom_provider_name_str,
            custom_base_url=custom_base_url_str,
            custom_api_key_env=custom_api_key_env_str,
            model=model_str,
        )["model"] or model_str
    single_generation = (selected_model or "").strip() == TOKENHARBOR_DEFAULT_MODEL

    if not is_custom_provider and not single_generation and not _needs_mark_tool_loop(prompt, project_path_str, allow_tools):
        fast_res = _try_run_fast_direct_stream(
            prompt=prompt,
            history=history,
            system_prompt=system_prompt_str,
            model=model_str,
            on_delta=on_delta,
        )
        if fast_res is not None:
            return fast_res

    mark_res = _try_run_mark_agent(
        prompt=prompt,
        history=history,
        project_path=project_path_str,
        system_prompt=system_prompt_str,
        model=model_str,
        allow_tools=allow_tools,
        provider=provider_str,
        custom_provider_name=custom_provider_name_str,
        custom_base_url=custom_base_url_str,
        custom_api_key_env=custom_api_key_env_str,
        host_control_allowed=host_control_allowed,
        session_id=session_id,
        on_delta=on_delta,
        on_tool=on_tool,
    )
    if mark_res is not None:
        return mark_res

    if single_generation:
        # Exact-model path already ran its one upstream generation; never fall
        # through to a second model on empty/failure.
        return {"ok": False, "error": "No model response", "text": "", "toolEvents": []}

    if not is_custom_provider:
        agy_res = _try_run_agy_cli(
            prompt=prompt,
            history=history,
            project_path=project_path_str,
            system_prompt=system_prompt_str,
            model=model_str,
        )
        if agy_res is not None:
            return agy_res

    return {"ok": False, "error": "No model response", "text": "", "toolEvents": []}


def handle_memory_extract(payload: dict[str, Any]) -> dict[str, Any]:
    try:
        import memory_extractor  # type: ignore

        return memory_extractor.extract_memories_from_payload(payload)
    except Exception as exc:
        return {
            "ok": False,
            "extracted": [],
            "count": 0,
            "error": f"memory_extractor unavailable: {exc}",
        }


def handle_computer_use(payload: dict[str, Any]) -> dict[str, Any]:
    try:
        import computer_use_bridge  # type: ignore

        return computer_use_bridge.handle_computer_use(payload)
    except Exception as exc:
        return {
            "ok": False,
            "error": f"computer_use_bridge unavailable: {exc}",
        }


def handle_browser_cdp(payload: dict[str, Any]) -> dict[str, Any]:
    try:
        import computer_use_bridge  # type: ignore

        return computer_use_bridge.handle_browser_cdp(payload)
    except Exception as exc:
        return {
            "ok": False,
            "error": f"computer_use_bridge unavailable: {exc}",
        }


def handle_handoff_batch(payload: dict[str, Any]) -> dict[str, Any]:
    try:
        import handoff_engine  # type: ignore

        goal_or_actions = payload.get("actions")
        if not goal_or_actions:
            goal_or_actions = payload.get("goal") or payload.get("prompt") or []
        plan = handoff_engine.plan_action_batch(
            goal_or_actions,
            target_url=payload.get("targetUrl"),
            mode=str(payload.get("mode") or "browser-cdp"),
            specialty_id=payload.get("specialtyId"),
        )
        confirmed_plan = (
            isinstance(plan, dict)
            and plan.get("ok") is not False
            and bool(str(plan.get("batchId") or "").strip() or isinstance(plan.get("actions"), list))
        )
        if not confirmed_plan:
            base = plan if isinstance(plan, dict) else {}
            return {
                **base,
                "ok": False,
                "error": str(base.get("error") or "handoff_engine did not return a confirmed plan."),
                "reason": "unconfirmed_plan",
            }
        return {"ok": True, **plan}
    except Exception as exc:
        return {"ok": False, "error": f"handoff_engine unavailable: {exc}"}


def handle_specialties(method: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
    try:
        import handoff_engine  # type: ignore

        if method == "GET":
            items = handoff_engine.list_specialties()
            if not isinstance(items, list):
                return {
                    "ok": False,
                    "error": "Specialties list returned an unreadable result",
                    "reason": "unconfirmed_specialties",
                }
            return {"ok": True, "specialties": items, "count": len(items)}
        data = payload or {}
        # specialty_id becomes a file name inside the specialties dir
        # downstream; only a plain slug may pass, anything else (path
        # separators, dot segments) falls back to the name-derived slug.
        raw_specialty_id = data.get("id")
        specialty_id = raw_specialty_id.strip() if isinstance(raw_specialty_id, str) else None
        if specialty_id is not None and not re.fullmatch(
            r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", specialty_id
        ):
            specialty_id = None
        saved = handoff_engine.save_specialty(
            name=str(data.get("name") or "Untitled Specialty"),
            description=str(data.get("description") or ""),
            steps=data.get("steps") if isinstance(data.get("steps"), list) else [],
            trigger_pattern=data.get("triggerPattern"),
            specialty_id=specialty_id,
        )
        if not isinstance(saved, dict) or not str(saved.get("id") or "").strip():
            return {
                "ok": False,
                "error": "handoff_engine did not confirm the specialty was saved.",
                "reason": "unconfirmed_specialty",
            }
        return {"ok": True, "specialty": saved}
    except Exception as exc:
        return {"ok": False, "error": f"handoff_engine unavailable: {exc}"}


def handle_vault(method: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
    try:
        import handoff_engine  # type: ignore

        if method == "GET":
            return {
                "ok": True,
                "supportedKinds": ["login", "api_key", "payment_card"],
                "maskAvailable": True,
            }
        data = payload or {}
        kind = str(data.get("kind") or "api_key")
        value = str(data.get("value") or "")
        masked = handoff_engine.mask_vault_secret(value, kind=kind)
        if not isinstance(masked, str) or not masked:
            return {
                "ok": False,
                "error": "Vault masking did not return a masked value.",
                "reason": "unconfirmed_mask",
            }
        return {
            "ok": True,
            "kind": kind,
            "label": str(data.get("label") or ""),
            "domain": data.get("domain"),
            "maskedValue": masked,
        }
    except Exception as exc:
        return {"ok": False, "error": f"handoff_engine unavailable: {exc}"}


def _oauth_result_payload(status_out: Any) -> tuple[bool, dict[str, Any]]:
    """Map an OAuth status dict to (ok, payload).

    exchange/import succeed by raising on failure upstream, but their
    status dict can still report connected=False; only an explicit
    connected=True may be wrapped as ok=True."""
    if isinstance(status_out, dict) and status_out.get("connected") is True:
        return True, {"ok": True, **status_out}
    detail = status_out if isinstance(status_out, dict) else {}
    return False, {
        **detail,
        "ok": False,
        "error": "OAuth did not confirm a connected account.",
        "reason": "oauth_not_connected",
    }


class MarkCoreHandler(BaseHTTPRequestHandler):
    server_version = "MarkCore/1.0"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return

    def _send_json(self, status: int, data: dict[str, Any]) -> None:
        raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _read_json(self) -> dict[str, Any]:
        try:
            length = int(self.headers.get("Content-Length") or "0")
        except (TypeError, ValueError) as exc:
            raise ValueError(f"Invalid Content-Length header: {exc}") from exc
        if length <= 0:
            return {}
        if length > MAX_JSON_BODY_BYTES:
            # Refuse outright instead of parsing a truncated body and
            # mistaking a prefix for the client's payload. do_POST maps
            # this to its honest 400 ok=False JSON error.
            raise ValueError(f"JSON payload exceeds the {MAX_JSON_BODY_BYTES}-byte limit")
        raw = self.rfile.read(length)
        if not raw:
            return {}
        parsed = json.loads(raw.decode("utf-8"))
        return parsed if isinstance(parsed, dict) else {}

    def do_GET(self) -> None:  # noqa: N802
        path = urlparse(self.path).path
        if path in {"/v1/internal/agy/models", "/v1/models"}:
            self._send_json(
                HTTPStatus.OK,
                {
                    "object": "list",
                    "data": [
                        {"id": "gemini-4-hydrogen-low", "object": "model", "context_length": 1048576},
                        {"id": "gemini-4-hydrogen-medium", "object": "model", "context_length": 1048576},
                        {"id": "gemini-4-hydrogen-high", "object": "model", "context_length": 1048576},
                        {"id": "gemini-4-hydrogen-xhigh", "object": "model", "context_length": 1048576},
                    ],
                },
            )
            return
        if path == "/health":
            self._send_json(HTTPStatus.OK, get_health_payload())
            return
        if path == "/v1/identity":
            self._send_json(HTTPStatus.OK, get_identity_payload())
            return
        if path == "/v1/mark/contract":
            self._send_json(HTTPStatus.OK, mark_contract.get_mark_contract())
            return
        if path == "/v1/mark/tools":
            self._send_json(
                HTTPStatus.OK, {"tools": mark_contract.mark_tool_names()}
            )
            return
        if path == "/v1/specialties":
            self._send_json(HTTPStatus.OK, handle_specialties("GET"))
            return
        if path == "/v1/vault":
            self._send_json(HTTPStatus.OK, handle_vault("GET"))
            return
        if path == "/v1/oauth/antigravity/status":
            self._send_json(HTTPStatus.OK, antigravity_oauth.get_oauth_status())
            return
        self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Not found"})

    def do_POST(self) -> None:  # noqa: N802
        path = urlparse(self.path).path
        try:
            payload = self._read_json()
        except Exception as exc:
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"ok": False, "error": f"Invalid JSON payload: {exc}"},
            )
            return

        if path == "/v1/internal/agy/chat/completions":
            if payload.get("stream"):
                headers_sent = False
                try:
                    ev_iter = antigravity_harness.iter_agy_completion(payload)
                    first_ev = next(ev_iter, None)
                    self.send_response(HTTPStatus.OK)
                    self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                    self.send_header("Cache-Control", "no-cache")
                    self.end_headers()
                    headers_sent = True
                    comp_id = f"chatcmpl-{int(time.time() * 1000)}"
                    model_used = str(payload.get("model") or antigravity_harness.DEFAULT_AGY_MODEL)
                    sent_role = False

                    def _emit_chunk(ev: dict[str, Any]) -> None:
                        nonlocal sent_role, model_used
                        if ev.get("type") == "delta":
                            delta_d: dict[str, Any] = {"content": ev["text"]}
                            if not sent_role:
                                delta_d["role"] = "assistant"
                                sent_role = True
                            chunk = {
                                "id": comp_id,
                                "object": "chat.completion.chunk",
                                "created": int(time.time()),
                                "model": model_used,
                                "choices": [{"index": 0, "delta": delta_d, "finish_reason": None}],
                            }
                            self.wfile.write(f"data: {json.dumps(chunk, ensure_ascii=False)}\n\n".encode("utf-8"))
                            self.wfile.flush()
                        elif ev.get("type") == "done":
                            comp = ev.get("completion") or {}
                            model_used = comp.get("model") or model_used
                            c0 = (comp.get("choices") or [{}])[0]
                            msg = c0.get("message") or {}
                            if msg.get("tool_calls"):
                                tcs = [{**tc, "index": idx} for idx, tc in enumerate(msg["tool_calls"])]
                                tc_chunk = {
                                    "id": comp_id,
                                    "object": "chat.completion.chunk",
                                    "created": int(time.time()),
                                    "model": model_used,
                                    "choices": [{"index": 0, "delta": {"role": "assistant", "tool_calls": tcs}, "finish_reason": None}],
                                }
                                self.wfile.write(f"data: {json.dumps(tc_chunk, ensure_ascii=False)}\n\n".encode("utf-8"))
                            elif not sent_role and msg.get("content"):
                                text_chunk = {
                                    "id": comp_id,
                                    "object": "chat.completion.chunk",
                                    "created": int(time.time()),
                                    "model": model_used,
                                    "choices": [{"index": 0, "delta": {"role": "assistant", "content": msg["content"]}, "finish_reason": None}],
                                }
                                self.wfile.write(f"data: {json.dumps(text_chunk, ensure_ascii=False)}\n\n".encode("utf-8"))
                            done_chunk = {
                                "id": comp_id,
                                "object": "chat.completion.chunk",
                                "created": int(time.time()),
                                "model": model_used,
                                "choices": [{"index": 0, "delta": {}, "finish_reason": c0.get("finish_reason", "stop")}],
                                "usage": comp.get("usage"),
                            }
                            self.wfile.write(f"data: {json.dumps(done_chunk, ensure_ascii=False)}\n\n".encode("utf-8"))
                            self.wfile.write(b"data: [DONE]\n\n")
                            self.wfile.flush()

                    if first_ev is not None:
                        _emit_chunk(first_ev)
                    for ev in ev_iter:
                        _emit_chunk(ev)
                except Exception as exc:
                    if not headers_sent:
                        self._send_json(
                            HTTPStatus.BAD_GATEWAY,
                            {"ok": False, "error": f"Antigravity harness error: {exc}"},
                        )
                return

            try:
                self._send_json(
                    HTTPStatus.OK, antigravity_harness.run_agy_completion(payload)
                )
            except Exception as exc:
                self._send_json(
                    HTTPStatus.BAD_GATEWAY,
                    {"ok": False, "error": f"Antigravity harness error: {exc}"},
                )
            return
        if path.startswith("/v1/chat/tasks/") and path.endswith("/cancel"):
            raw_task_id = unquote(path[len("/v1/chat/tasks/"):-len("/cancel")])
            if not raw_task_id or "/" in raw_task_id:
                self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Not found"})
                return
            cancel_status, cancel_payload = _handle_task_cancel(raw_task_id)
            self._send_json(cancel_status, cancel_payload)
            return
        if path == "/v1/chat/stream":
            task_info, task_error, task_http_status = _parse_task_payload(payload)
            task_run: _TaskRun | None = None
            if task_error is not None:
                self._send_json(task_http_status, task_error)
                return
            if task_info is not None:
                registered_run, reg_error, reg_http_status = _register_task_run(task_info)
                if reg_error is not None:
                    self._send_json(reg_http_status, reg_error)
                    return
                task_run = registered_run

            _cua_info, cua_error, cua_http_status = _parse_cua_payload(
                payload,
                host_control_allowed=payload.get("hostControlAllowed") is True,
                task_info=task_info,
            )
            if cua_error is not None:
                if task_run is not None:
                    _finish_task_run(task_run)
                self._send_json(cua_http_status, cua_error)
                return

            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()

            ev_queue: queue.Queue[dict[str, Any]] = queue.Queue()

            def _on_delta(txt: str) -> None:
                if txt:
                    ev_queue.put({"type": "delta", "text": txt})

            def _on_tool(ev: dict[str, Any]) -> None:
                ev_queue.put({"type": "tool", "event": ev})

            def _worker() -> None:
                try:
                    res = handle_chat(payload, on_delta=_on_delta, on_tool=_on_tool, task_run=task_run)
                    ev_queue.put({"type": "error" if res.get("ok") is False else "done", **res})
                except Exception as exc:
                    if task_run is not None:
                        ev_queue.put({
                            "type": "error", "ok": False,
                            "error": str(exc), "code": "task_failed", "status": "task_failed",
                            "taskRunId": task_run.task_run_id, "completed": False,
                        })
                    else:
                        ev_queue.put({"type": "error", "error": str(exc)})

            try:
                threading.Thread(target=_worker, daemon=True).start()
            except Exception:
                if task_run is not None:
                    _finish_task_run(task_run)
                    task_run = None
                raise
            while True:
                if task_run is not None:
                    try:
                        item = ev_queue.get(timeout=TASK_HEARTBEAT_INTERVAL_S)
                    except queue.Empty:
                        # Quiet execution: keepalive only, never a fake delta.
                        # The deadline watcher interrupts independently; this
                        # also re-checks cooperatively.
                        if task_run.is_deadline_exceeded():
                            task_run.request_stop("deadline_exceeded")
                        heartbeat = {"type": "heartbeat", "taskRunId": task_run.task_run_id}
                        try:
                            self.wfile.write((json.dumps(heartbeat, ensure_ascii=False) + "\n").encode("utf-8"))
                            self.wfile.flush()
                        except OSError:
                            task_run.request_stop("disconnect")
                            break
                        continue
                else:
                    item = ev_queue.get()
                try:
                    self.wfile.write((json.dumps(item, ensure_ascii=False) + "\n").encode("utf-8"))
                    self.wfile.flush()
                except OSError:
                    if task_run is not None:
                        task_run.request_stop("disconnect")
                    break
                if item.get("type") in {"done", "error"}:
                    break
            return
        if path == "/v1/chat":
            result = handle_chat(payload)
            result_code = str(result.get("code") or "")
            if result.get("ok") is False and result_code.startswith(("invalid_", "duplicate_")):
                chat_status = HTTPStatus.BAD_REQUEST
            elif result.get("ok") is False:
                chat_status = HTTPStatus.BAD_GATEWAY
            else:
                chat_status = HTTPStatus.OK
            self._send_json(chat_status, result)
            return
        if path == "/v1/memory/extract":
            self._send_json(HTTPStatus.OK, handle_memory_extract(payload))
            return
        if path == "/v1/computer-use":
            self._send_json(HTTPStatus.OK, handle_computer_use(payload))
            return
        if path == "/v1/browser/cdp":
            self._send_json(HTTPStatus.OK, handle_browser_cdp(payload))
            return
        if path == "/v1/handoff/batch":
            self._send_json(HTTPStatus.OK, handle_handoff_batch(payload))
            return
        if path == "/v1/specialties":
            self._send_json(HTTPStatus.OK, handle_specialties("POST", payload))
            return
        if path == "/v1/vault":
            self._send_json(HTTPStatus.OK, handle_vault("POST", payload))
            return
        if path == "/v1/research/wide":
            import handoff_engine  # type: ignore

            research = handoff_engine.run_wide_research(
                str(payload.get("query") or ""),
                topics=payload.get("topics"),
            )
            if isinstance(research, dict) and research.get("ok") is not False:
                # The local engine reports ok=True even when every topic
                # fell back to a synthesized summary; with no live-source
                # topic the findings are not confirmed.
                research_results = research.get("results")
                if not isinstance(research_results, list) or not any(
                    isinstance(r, dict) and r.get("status") == "ok" for r in research_results
                ):
                    research = {
                        **research,
                        "ok": False,
                        "reason": "wide_research_incomplete",
                        "error": "Wide Research completed with no live-source results; findings are NOT confirmed.",
                    }
            elif not isinstance(research, dict):
                research = {
                    "ok": False,
                    "error": "Wide Research returned an unreadable result",
                    "reason": "unconfirmed_research",
                }
            self._send_json(HTTPStatus.OK, research)
            return
        if path == "/v1/memory/dream":
            import handoff_engine  # type: ignore

            self._send_json(HTTPStatus.OK, handoff_engine.memory_dream_snapshot())
            return
        if path == "/v1/oauth/antigravity/start":
            redirect_uri = str(payload.get("redirectUri") or "http://127.0.0.1:3100/api/auth/antigravity/callback")
            self._send_json(HTTPStatus.OK, antigravity_oauth.start_oauth_flow(redirect_uri))
            return
        if path == "/v1/oauth/antigravity/callback":
            try:
                status_out = antigravity_oauth.exchange_code(
                    code=str(payload.get("code") or ""),
                    redirect_uri=payload.get("redirectUri"),
                    state=payload.get("state"),
                )
                oauth_ok, oauth_payload = _oauth_result_payload(status_out)
                self._send_json(
                    HTTPStatus.OK if oauth_ok else HTTPStatus.BAD_GATEWAY, oauth_payload
                )
            except Exception as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)})
            return
        if path == "/v1/oauth/antigravity/import":
            try:
                status_out = antigravity_oauth.import_credentials(
                    str(payload.get("input") or payload.get("refreshToken") or ""),
                    default_redirect_uri=payload.get("redirectUri"),
                )
                oauth_ok, oauth_payload = _oauth_result_payload(status_out)
                self._send_json(
                    HTTPStatus.OK if oauth_ok else HTTPStatus.BAD_GATEWAY, oauth_payload
                )
            except Exception as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)})
            return
        if path == "/v1/oauth/antigravity/logout":
            antigravity_oauth.clear_stored_creds()
            self._send_json(HTTPStatus.OK, {"ok": True, **antigravity_oauth.get_oauth_status()})
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Not found"})


def run_self_check() -> int:
    import agent.backend_identity  # noqa: F401
    import run_agent  # noqa: F401
    import memory_extractor  # noqa: F401
    import computer_use_bridge  # noqa: F401
    import handoff_engine  # noqa: F401
    import antigravity_oauth  # noqa: F401
    import tools.mark_tools  # noqa: F401

    identity = get_identity_payload()
    health = get_health_payload()
    print(
        json.dumps(
            {
                "ok": True,
                "health": health,
                "toolsCount": identity.get("toolsCount", 0),
                "skillsCount": identity.get("skillsCount", 0),
                "memoryPath": identity.get("memoryPath"),
            },
            ensure_ascii=False,
        )
    )
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Mark Core headless HTTP/JSON API")
    parser.add_argument(
        "--check",
        action="store_true",
        help="Verify headless imports and exit 0",
    )
    parser.add_argument(
        "--host",
        type=str,
        default="127.0.0.1",
        help="Host interface to bind (default: 127.0.0.1)",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=int(os.environ.get("MARK_CORE_PORT", "3101")),
        help="TCP port to listen on (default: MARK_CORE_PORT or 3101)",
    )
    args = parser.parse_args(argv)

    if args.check:
        _warmup_imports()
        return run_self_check()

    global _ACTIVE_PORT
    _ACTIVE_PORT = args.port

    _ensure_warmup_started()

    server = ThreadingHTTPServer((args.host, args.port), MarkCoreHandler)

    def _shutdown(_signum: int, _frame: Any) -> None:
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, _shutdown)
    signal.signal(signal.SIGINT, _shutdown)

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
