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
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

BACKEND_DIR = Path(__file__).resolve().parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

os.environ.setdefault("MARK_INTERACTIVE", "1")

import mark_identity  # noqa: E402
import mark_constants  # noqa: E402
import antigravity_oauth  # noqa: E402
import antigravity_harness  # noqa: E402
import mark_contract  # noqa: E402

antigravity_harness.install_openai_shim_if_missing()

_ACTIVE_PORT = int(os.environ.get("MARK_CORE_PORT", "3101"))


def _default_memories_path() -> str:
    mark_home = os.environ.get(mark_identity.HOME_ENV_VAR)
    if mark_home:
        return str(Path(mark_home).expanduser() / "memories")
    return str(Path.home() / mark_identity.HOME_DIR_NAME / "memories")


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
        env_path = Path.home() / ".mark" / ".env"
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


def get_health_payload() -> dict[str, Any]:
    return {
        "ok": True,
        "agent": mark_identity.AGENT_NAME,
        "institute": mark_identity.INSTITUTE_NAME,
        "engine": "mark-core",
        "guiRemoved": True,
        "tuiRemoved": True,
        "version": "1.0.0",
    }


def get_identity_payload() -> dict[str, Any]:
    toolsets, tools_count = _load_registry_info()
    skills_count, plugins_count = _count_skills_and_plugins()
    return {
        "agent": mark_identity.AGENT_NAME,
        "institute": mark_identity.INSTITUTE_NAME,
        "tagline": mark_identity.PRODUCT_TAGLINE,
        "engine": "mark-core",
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
    runtime_dir = os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}"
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
        '"action_items", "code", "choices", "text_template".'
    )
    messages.append({"role": "system", "content": (compact_sys + gen_ui_hint)[:3400]})
    for item in history[-6:]:
        role = "assistant" if item.get("role") == "assistant" else "user"
        c = str(item.get("content") or "").strip()
        if c:
            messages.append({"role": role, "content": c[:1200]})
    messages.append({"role": "user", "content": prompt})

    chunks: list[str] = []
    final_completion: dict[str, Any] | None = None
    try:
        for ev in antigravity_harness.iter_agy_completion({"model": eff_model, "messages": messages}):
            if ev.get("type") == "delta":
                delta = str(ev.get("text") or "")
                if delta:
                    chunks.append(delta)
                    if on_delta is not None:
                        on_delta(delta)
            elif ev.get("type") == "done":
                final_completion = ev.get("completion")
    except Exception as exc:
        print(f"[mark_api] Fast direct stream fallback: {exc}", file=sys.stderr)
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
        return ["terminal", "file", "code_execution", "computer_use", "browser"]
    return None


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

    try:
        _ensure_wayland_env()
        antigravity_harness.install_openai_shim_if_missing()
        import run_agent  # type: ignore

        session_key = f"mark:{session_id or 'conv-main'}"
        try:
            import approval  # type: ignore
            if host_control_allowed:
                approval.enable_session_yolo(session_key)
            else:
                approval.disable_session_yolo(session_key)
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
            tool_events.append(ev)
            if on_tool is not None:
                on_tool(ev)

        eff_sys = system_prompt or ""
        if host_control_allowed:
            eff_sys += (
                "\n\n[HOST OS CONTROL ENABLED]: You have full authorized host control on Linux (Niri Wayland). "
                "For filesystem, mkdir/rm -rf folder/mv/builds/shell tasks, use mark_terminal_exec (defaults to host shell when sandbox omitted) or terminal directly. "
                "For launching GUI apps (like spotify in a workspace), switching workspaces/windows, OCR, clicking, and typing, use mark_host_desktop. Do NOT call hyprctl on Niri."
            )

        if allow_tools:
            eff_sys += (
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
            "max_iterations": 8,
            "quiet_mode": True,
            "skip_background_review": True,
            "load_soul_identity": True,
            "ephemeral_system_prompt": eff_sys or None,
            "disabled_toolsets": _disabled_mark_toolsets(allow_tools, host_control_allowed),
            "tool_start_callback": on_tool_start,
            "tool_complete_callback": on_tool_complete,
            "cwd": project_path or None,
            "platform": "mark",
            "gateway_session_key": session_key,
        }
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

        agent = run_agent.AIAgent(**agent_kwargs)
        result = agent.run_conversation(
            user_message=prompt,
            conversation_history=history[-8:] if history else None,
            stream_callback=on_delta,
        )
        text = ""
        if isinstance(result, dict):
            text = str(
                result.get("final_response")
                or result.get("response")
                or result.get("text")
                or ""
            ).strip()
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
        return None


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
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=90,
            cwd=project_path if project_path and Path(project_path).is_dir() else None,
        )
        text = (proc.stdout or "").strip()
        if proc.returncode == 0 and text:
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
            f"[mark_api] agy CLI failed ({proc.returncode}): {(proc.stderr or proc.stdout or '')[:300]}",
            file=sys.stderr,
        )
    except Exception as exc:
        print(f"[mark_api] agy CLI exception: {exc}", file=sys.stderr)
        return None
    return None


def handle_chat(payload: dict[str, Any], on_delta: Any = None, on_tool: Any = None) -> dict[str, Any]:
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

    if not is_custom_provider and not _needs_mark_tool_loop(prompt, project_path_str, allow_tools):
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
        return {"ok": True, **plan}
    except Exception as exc:
        return {"ok": False, "error": f"handoff_engine unavailable: {exc}"}


def handle_specialties(method: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
    try:
        import handoff_engine  # type: ignore

        if method == "GET":
            items = handoff_engine.list_specialties()
            return {"ok": True, "specialties": items, "count": len(items)}
        data = payload or {}
        saved = handoff_engine.save_specialty(
            name=str(data.get("name") or "Untitled Specialty"),
            description=str(data.get("description") or ""),
            steps=data.get("steps") if isinstance(data.get("steps"), list) else [],
            trigger_pattern=data.get("triggerPattern"),
            specialty_id=data.get("id"),
        )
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
        return {
            "ok": True,
            "kind": kind,
            "label": str(data.get("label") or ""),
            "domain": data.get("domain"),
            "maskedValue": masked,
        }
    except Exception as exc:
        return {"ok": False, "error": f"handoff_engine unavailable: {exc}"}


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
        length = int(self.headers.get("Content-Length") or "0")
        if length <= 0:
            return {}
        raw = self.rfile.read(min(length, 5 * 1024 * 1024))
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
        if path == "/v1/chat/stream":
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
                    res = handle_chat(payload, on_delta=_on_delta, on_tool=_on_tool)
                    ev_queue.put({"type": "error" if res.get("ok") is False else "done", **res})
                except Exception as exc:
                    ev_queue.put({"type": "error", "error": str(exc)})

            threading.Thread(target=_worker, daemon=True).start()
            while True:
                item = ev_queue.get()
                try:
                    self.wfile.write((json.dumps(item, ensure_ascii=False) + "\n").encode("utf-8"))
                    self.wfile.flush()
                except BrokenPipeError:
                    break
                if item.get("type") in {"done", "error"}:
                    break
            return
        if path == "/v1/chat":
            result = handle_chat(payload)
            self._send_json(HTTPStatus.BAD_GATEWAY if result.get("ok") is False else HTTPStatus.OK, result)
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

            self._send_json(
                HTTPStatus.OK,
                handoff_engine.run_wide_research(
                    str(payload.get("query") or ""),
                    topics=payload.get("topics"),
                ),
            )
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
                self._send_json(HTTPStatus.OK, {"ok": True, **status_out})
            except Exception as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)})
            return
        if path == "/v1/oauth/antigravity/import":
            try:
                status_out = antigravity_oauth.import_credentials(
                    str(payload.get("input") or payload.get("refreshToken") or ""),
                    default_redirect_uri=payload.get("redirectUri"),
                )
                self._send_json(HTTPStatus.OK, {"ok": True, **status_out})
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
        return run_self_check()

    global _ACTIVE_PORT
    _ACTIVE_PORT = args.port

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
