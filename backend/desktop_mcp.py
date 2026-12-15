"""Mark's desktop MCP adapters. Local servers use the installed desktop CLIs."""
from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import subprocess
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import mcp
from mcp import types
from mcp.client.stdio import stdio_client
from mcp.server.lowlevel import Server

HOME = Path.home()
COMPOSIO = Path(os.getenv("MARK_HOME") or HOME / ".mark") / "mcp/composio"
COMPOSIO_URL = "https://connect.composio.dev/mcp"
AGENTS = ("claude", "codex", "pi", "gemini", "opencode", "kimi", "copilot", "grok")
STRING = {"type": "string", "minLength": 1}


def tool(tool_name, description, required=(), **props):
    return types.Tool(name=tool_name, description=description, inputSchema={
        "type": "object", "properties": props, "required": list(required), "additionalProperties": False,
    })


HERDR = [
    tool("list", "List local Herdr Core agents, terminals, addresses and state."),
    tool("window", "List desktop spaces, tabs and panes in the open Herdr window."),
    tool("open", "Open the Herdr Desktop window."),
    tool("start", "Start an interactive agent with its first task. Use desktop=true for a new visible space in an open window.",
         ("agent", "task", "name", "directory"), agent={"enum": list(AGENTS), "type": "string"},
         task=STRING, name=STRING, directory=STRING, desktop={"type": "boolean"}),
    tool("send", "Send a follow-up to a running coding agent by terminal address.", ("id", "text"), id=STRING, text=STRING),
    tool("read", "Read an agent's recent terminal screen.", ("id",), id=STRING),
    tool("focus", "Focus the agent in the desktop window.", ("id",), id=STRING),
    tool("interrupt", "Interrupt an agent's current turn.", ("id",), id=STRING),
]
RUNE = [
    tool("agents", "List available Rune agents."),
    tool("list", "List recent OpenCode Rune sessions.", directory=STRING, search=STRING),
    tool("create", "Create a Rune session; send a prompt using its returned id.", ("directory", "title"),
         directory=STRING, title=STRING, agent=STRING),
    tool("send", "Queue a message in a Rune session. Read later for the reply.", ("id", "text"), id=STRING, text=STRING),
    tool("read", "Return recent user and assistant text, newest first.", ("id",), id=STRING),
    tool("agent", "Change the agent for the next turn.", ("id", "agent"), id=STRING, agent=STRING),
    tool("interrupt", "Interrupt the active turn.", ("id",), id=STRING),
]


def binary(name):
    path = shutil.which(name) or HOME / ".local/bin" / name
    if not os.access(path, os.X_OK):
        raise RuntimeError(f"{name} is not installed")
    return str(path)


def directory(value):
    path = Path(value).expanduser()
    if not path.is_absolute() or not path.is_dir():
        raise ValueError("Use an existing absolute project directory")
    return str(path.resolve())


def run(*args):
    result = subprocess.run(args, capture_output=True, text=True, timeout=25, stdin=subprocess.DEVNULL)
    if result.returncode:
        raise RuntimeError((result.stderr or "Desktop command failed")[:500])
    if not result.stdout.strip():
        return {"ok": True}
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError:
        return result.stdout[-12000:]


def herdr(action, args):
    if action == "open":
        subprocess.Popen([binary("herdr-app")], start_new_session=True, stdin=subprocess.DEVNULL,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return {"launched": True}
    if action == "window":
        return run(binary("herdr-app"), "ls")
    hc = binary("herdr-core")
    if action == "list":
        return run(hc, "ls", "--json")
    if action == "start":
        agent, task, name = args["agent"], args["task"], args["name"]
        cwd = directory(args["directory"])
        if agent not in AGENTS or task.startswith("-"):
            raise ValueError("Use a supported agent and a plain-language task")
        binary(agent)
        if args.get("desktop"):
            return run(binary("herdr-app"), "do", "space.new", json.dumps({
                "name": name, "folder": cwd, "argv": [agent], "task": task, "focus": False,
            }))
        if not re.fullmatch("[a-z0-9_-]{1,32}", name):
            raise ValueError("Use a short lowercase name with letters, numbers, underscores or dashes")
        return run(hc, "run", "--json", "--bg", "--no-notify", "--name", name, "--cwd", cwd, "--", agent, task)
    target = args["id"]
    if not re.fullmatch("t[a-z0-9]+", target):
        raise ValueError("Use a local terminal address from list")
    if action == "focus":
        return run(binary("herdr-app"), "do", "agent.focus", "--terminal", target)
    if action == "read":
        return run(hc, "read", "--lines", "60", target)
    terminals = run(hc, "ls", "--json")["terminals"]
    if not any(t["address"] == target and t["agent"] in AGENTS and t["state"] == "live" for t in terminals):
        raise ValueError("Not a running coding agent; refusing to type a prompt into a plain shell")
    if action == "send":
        return run(hc, "send", "--json", "--", target, args["text"])
    return run(hc, "interrupt", "--json", target)


def rune(action, args):
    # The normal opencode binary can be a different release and server.
    from urllib.parse import urlencode
    path = os.getenv("MARK_RUNE_CLI")
    if not path:
        installs = (HOME / ".local/share/rune-opencode/cli").glob("*/opencode-cli")
        path = max(installs, key=lambda p: p.stat().st_mtime, default=None)
    if not path:
        raise RuntimeError("Open Rune first or set MARK_RUNE_CLI")

    def api(route, body=None):
        if body is None:
            return run(str(path), "api", "get", "/api/" + route)
        return run(str(path), "api", "post", "/api/" + route, "--data", json.dumps(body))

    if action == "agents":
        return [{"id": a["id"], "name": a["name"]} for a in api("agent")["data"] if not a.get("hidden")]
    if action == "list":
        query = {"limit": "30", "archived": "false", **args}
        rows = api("session?" + urlencode(query))["data"]
        return [{k: row.get(k) for k in ("id", "title", "agent", "location")} for row in rows]
    if action == "create":
        body = {"title": args["title"], "location": {"directory": directory(args["directory"])}}
        if args.get("agent"):
            body["agent"] = args["agent"]
        return {"id": api("session", body)["data"]["id"]}
    if not re.fullmatch("ses_[a-zA-Z0-9_-]+", args["id"]):
        raise ValueError("Use a Rune session id from list or create")
    route = "session/" + args["id"] + "/"
    if action == "send":
        api(route + "prompt", {"text": args["text"], "delivery": "queue"})
        return {"queued": True, "id": args["id"]}
    if action == "read":
        rows = api(route + "message?limit=20&order=desc")["data"]
        return [{"role": row["type"], "text": part["text"]} for row in rows
                if row.get("type") in ("user", "assistant")
                for part in row.get("content", []) if part.get("type") == "text" and part.get("text")]
    return api(route + action, {"agent": args["agent"]} if action == "agent" else {})


def desktop_server(name):
    tools, invoke = {"herdr": (HERDR, herdr), "rune": (RUNE, rune)}[name]

    async def listing(ctx, params):
        return types.ListToolsResult(tools=tools)

    async def call(ctx, params):
        try:
            selected = next(t for t in tools if t.name == params.name)
            args = params.arguments or {}
            schema = selected.input_schema
            if args.keys() - schema["properties"].keys() or not all(args.get(k) for k in schema["required"]):
                raise ValueError("Invalid arguments: check the tool schema")
            for k, v in args.items():
                expected = bool if schema["properties"][k]["type"] == "boolean" else str
                if not isinstance(v, expected):
                    raise ValueError(f"Invalid {k}")
            result = await asyncio.to_thread(invoke, params.name, args)
            text = json.dumps(result, ensure_ascii=False)
            return types.CallToolResult(content=[types.TextContent(type="text", text=text)])
        except Exception as exc:
            return types.CallToolResult(isError=True, content=[types.TextContent(type="text", text=str(exc) or "Unknown tool")])

    return Server("mark-" + name, version="1.0", on_list_tools=listing, on_call_tool=call)


@asynccontextmanager
async def connect(server):
    if server in ("herdr", "rune"):
        async with mcp.Client(desktop_server(server)) as client:
            yield client
        return
    if server == "duskbot":
        script = os.getenv("MARK_DUSKBOT_MCP") or HOME / ".local/opt/duskbot/DuskBot-patched.AppDir/resources/server/mcp-server.js"
        if not Path(script).is_file():
            raise RuntimeError("Set MARK_DUSKBOT_MCP to the installed DuskBot server/mcp-server.js")
        spec = mcp.StdioServerParameters(command=binary("node"), args=[str(script)])
    elif server == "composio":
        auth = COMPOSIO / "auth"
        if not any(auth.rglob("*tokens.json")):
            raise RuntimeError("Sign in to Composio first: scripts/mark-composio-login.sh")
        spec = mcp.StdioServerParameters(
            # Keep expired credentials from opening the user's default browser.
            command=binary("node"),
            args=["--permission", "--allow-net", "--allow-fs-read=*", f"--allow-fs-write={auth}",
                  str(COMPOSIO / "node_modules/.bin/mcp-remote"), COMPOSIO_URL, "--transport", "http-only"],
            env={"MCP_REMOTE_CONFIG_DIR": str(auth)},
        )
    else:
        raise ValueError("Unknown MCP connection")
    with open(os.devnull, "w") as quiet:
        async with stdio_client(spec, errlog=quiet) as (reader, writer):
            async with mcp.ClientSession(reader, writer) as client:
                await client.initialize()
                yield client


def connected_apps(description: str) -> list[str] | None:
    # Composio advertises the current user's toolkit slugs in the search metadata.
    match = re.search(r"manually connected the apps:\s*([\w, -]+)", description, re.I)
    if not match:
        return None
    return sorted({slug.strip() for slug in match[1].split(",") if slug.strip()})


def _unwrap_mcp_error(exc: BaseException) -> BaseException:
    while isinstance(exc, BaseExceptionGroup) and exc.exceptions:
        exc = exc.exceptions[0]
    return exc


def _mcp_error_detail(exc: BaseException) -> str:
    exc = _unwrap_mcp_error(exc)
    if isinstance(exc, (ValueError, RuntimeError)):
        return str(exc)[:400]
    # Other transport/protocol errors may carry server-provided text; surface
    # only the exception type (and a short numeric/string code if present).
    code = getattr(exc, "code", None)
    if isinstance(code, (int, str)) and str(code):
        return f"{type(exc).__name__} (code={str(code)[:40]})"
    return type(exc).__name__


def _mcp_failure(server: str, stage: str, detail: str, *, timed_out: bool = False,
                 timeout_s: float = 90) -> dict[str, Any]:
    """Honest outcome metadata for a failed MCP request.

    stage is 'connect' (nothing dispatched — a fresh caller retry cannot
    replay a mutation), 'list' (read-only discovery), or 'dispatch' (the
    tool call was sent; a timeout/transport loss after that point has an
    unknown outcome and must never be blindly retried or replayed here).
    """
    dispatched = stage == "dispatch"
    if timed_out:
        if dispatched:
            outcome, unknown = "unknown_after_dispatch", True
        elif stage == "list":
            outcome, unknown = "timeout_during_list", False
        else:
            outcome, unknown = "timeout_during_connect", False
        detail = f"timed out after {timeout_s:g}s during {stage}: {detail}"[:400]
    elif stage == "connect":
        unknown = False
        if "Sign in to Composio" in detail:
            outcome = "auth_missing"
        elif "Unknown MCP connection" in detail:
            outcome = "invalid_server"
        elif "not installed" in detail or "MARK_DUSKBOT_MCP" in detail or "mcp-server.js" in detail:
            outcome = "server_unavailable"
        else:
            outcome = "connect_failed"
    elif stage == "list":
        outcome, unknown = "list_failed", False
    else:
        outcome, unknown = "transport_failed_after_dispatch", True
    return {
        "ok": False,
        "server": server,
        "outcome": outcome,
        "phase": stage,
        "dispatched": dispatched,
        "outcomeUnknown": unknown,
        # True only when provably nothing was dispatched, so a caller retry
        # cannot replay a mutation. This layer never retries on its own.
        "safeToRetry": not dispatched,
        "error": detail,
    }


async def request(server: str, name: str = "", arguments: dict[str, Any] | None = None,
                  timeout_s: float = 90):
    stage = "connect"
    try:
        async with asyncio.timeout(timeout_s), connect(server) as client:
            if not name:
                stage = "list"
                tools = []
                catalog = {"tools": tools}
                cursor = None
                while True:
                    if isinstance(client, mcp.ClientSession):
                        page = await client.list_tools(params=types.PaginatedRequestParams(cursor=cursor))
                    else:
                        page = await client.list_tools(cursor=cursor)
                    for t in page.tools:
                        description = t.description or ""
                        if server == "composio" and t.name == "COMPOSIO_SEARCH_TOOLS":
                            catalog["connected_apps"] = connected_apps(description)
                        tools.append({"name": t.name, "description": description[:200], "schema": t.input_schema})
                    cursor = page.next_cursor
                    if not cursor:
                        return {**catalog, "ok": True, "outcome": "ok", "phase": "list",
                                "dispatched": False, "outcomeUnknown": False, "safeToRetry": True}
            stage = "dispatch"
            result = await client.call_tool(name, arguments or {})
            text = "\n".join(c.text for c in result.content if c.type == "text")
            try:
                data = json.loads(text)
            except json.JSONDecodeError:
                data = text
            if server == "duskbot" and name == "list_bots" and isinstance(data, dict) and "bots" in data:
                data = [{k: b.get(k) for k in ("id", "name", "title", "threadId")} for b in data["bots"]]
            payload = data if text else result.structured_content
            if server == "composio" and isinstance(payload, dict):
                if payload.get("successful") is False:
                    return {"ok": False, "result": payload, "outcome": "tool_error",
                            "phase": "dispatch", "dispatched": True,
                            "outcomeUnknown": False, "safeToRetry": False}
                # Keep routing metadata ahead of large tool schemas in bounded previews.
                if name == "COMPOSIO_SEARCH_TOOLS" and isinstance(payload.get("data"), dict):
                    details = payload["data"]
                    payload["data"] = {k: details[k] for k in ("session", "toolkit_connection_statuses") if k in details} | details
            failed = bool(result.is_error)
            return {"ok": not failed, "result": payload,
                    "outcome": "tool_error" if failed else "ok",
                    "phase": "dispatch", "dispatched": True,
                    "outcomeUnknown": False, "safeToRetry": False}
    except TimeoutError:
        return _mcp_failure(server, stage, "deadline exceeded", timed_out=True,
                            timeout_s=timeout_s)
    except Exception as exc:
        # A caller-side cancellation (CancelledError derives from
        # BaseException) is deliberately not caught here.
        return _mcp_failure(server, stage, _mcp_error_detail(exc), timeout_s=timeout_s)