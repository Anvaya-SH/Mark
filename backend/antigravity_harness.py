"""Google Antigravity OAuth harness & OpenAI-compatible stdlib shim for Mark Core."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import time
import types
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Iterator

import antigravity_oauth

DEFAULT_AGY_MODEL = "gemini-4-hydrogen-low"
AGY_TIMEOUT_SECONDS = 90


def find_agy_binary() -> str | None:
    found = shutil.which("agy")
    if found:
        return found
    candidate = Path.home() / ".local" / "bin" / "agy"
    if candidate.exists():
        return str(candidate)
    return None


def _normalize_agy_model(model: str | None) -> str:
    if model:
        clean = str(model).strip().split()[0]
        if clean.startswith(("gemini", "claude", "gpt")):
            return clean
    return DEFAULT_AGY_MODEL


def build_agy_cli_cmd(
    agy_bin: str,
    *,
    model: str,
    prompt: str,
    effort: str | None = "medium",
    output_format: str = "text",
) -> list[str]:
    """Build an agy CLI command without conflicting --effort flags on tiered model IDs."""
    cmd = [
        agy_bin,
        '--settings={"modelProvider":null}',
        f"--output-format={output_format}",
        "--disable-slash-commands",
        f"--model={model}",
    ]
    if effort and not re.search(r"-(?:none|low|medium|high|xhigh|max)$", model, re.IGNORECASE):
        cmd.append(f"--effort={effort}")
    cmd.append(f"-p={prompt}")
    return cmd


def _content_to_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, dict) and item.get("type") == "text":
                parts.append(str(item.get("text") or ""))
            elif isinstance(item, str):
                parts.append(item)
        return "\n".join(p for p in parts if p)
    return str(content or "")


def build_agy_prompt(
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]] | None = None,
) -> str:
    """Convert OpenAI chat messages and tool schemas into a structured agy prompt."""
    sections: list[str] = []

    if tools:
        priority = {
            "mark_render_table": 0,
            "mark_render_summary": 1,
            "mark_render_card": 2,
            "mark_create_home_panel": 3,
            "mark_vault_autofill": 4,
            "mark_browser_control": 5,
            "mark_host_desktop": 6,
            "mark_terminal_exec": 7,
            "mark_mcp": 7,
            "mark_computer_action": 8,
            "mark_run_wide_research": 9,
            "mark_handoff_batch": 10,
            "mark_create_page": 11,
            "web_search": 12,
            "web_extract": 13,
            "read_file": 14,
            "search_files": 15,
            "write_file": 16,
            "patch": 17,
            "terminal": 18,
            "execute_code": 19,
            "memory": 20,
            "cronjob_manage": 21,
            "clarify": 22,
            "todo_list": 23,
            "desktop_project": 24,
        }
        ordered_tools = sorted(
            (t for t in tools if isinstance(t, dict) and isinstance(t.get("function"), dict)),
            key=lambda t: (priority.get(str(t["function"].get("name") or ""), 100), str(t["function"].get("name") or "")),
        )
        tool_lines: list[str] = []
        for t in ordered_tools[:45]:
            fn = t.get("function") or {}
            name = str(fn.get("name") or "")
            desc = str(fn.get("description") or "").strip().replace("\n", " ")[:96]
            props = list(((fn.get("parameters") or {}).get("properties") or {}).keys())
            req_args = set((fn.get("parameters") or {}).get("required") or [])
            sig = ", ".join(f"{k}{'*' if k in req_args else ''}" for k in props[:8])
            tool_lines.append(f"- {name}({sig}): {desc}")
        if tool_lines:
            sections.append(
                "Available tools (only emit a tool_call block if a tool is strictly needed):\n"
                + "\n".join(tool_lines)
                + "\n\nTo call a tool, respond ONLY with one or more fenced blocks:\n"
                "```tool_call\n"
                '{"name": "tool_name", "arguments": {"arg": "value"}}\n'
                "```\n"
                "If no tool is needed, answer directly in Mark's concise executive voice."
            )

    msg_lines: list[str] = []
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "user").upper()
        text = _content_to_text(msg.get("content"))
        tool_calls = msg.get("tool_calls")
        if role == "TOOL":
            name = msg.get("name") or msg.get("tool_call_id") or "tool"
            msg_lines.append(f"[TOOL RESULT ({name})]: {text}")
        elif tool_calls and isinstance(tool_calls, list):
            calls_summary = json.dumps(tool_calls, ensure_ascii=False)
            msg_lines.append(f"[ASSISTANT TOOL_CALLS]: {calls_summary}")
            if text:
                msg_lines.append(f"[ASSISTANT]: {text}")
        elif text:
            msg_lines.append(f"[{role}]: {text}")

    sections.append("\n\n".join(msg_lines))
    return "\n\n---\n\n".join(s for s in sections if s.strip())


_TOOL_CALL_FENCE_RE = re.compile(
    r"```tool_call\s*\n(.*?)\n```", re.DOTALL | re.IGNORECASE
)
_TOOL_CALL_TAG_RE = re.compile(
    r"<tool_call>\s*(.*?)\s*</tool_call>", re.DOTALL | re.IGNORECASE
)


def parse_agy_response(
    raw_text: str,
    tools: list[dict[str, Any]] | None = None,
) -> tuple[str, list[dict[str, Any]]]:
    """Extract optional structured tool_calls from agy text output."""
    allowed_names: set[str] = set()
    if tools:
        for t in tools:
            fn = t.get("function") if isinstance(t, dict) else None
            if isinstance(fn, dict) and fn.get("name"):
                allowed_names.add(str(fn["name"]))

    extracted: list[dict[str, Any]] = []

    def _collect(match: re.Match[str]) -> str:
        raw_json = match.group(1).strip()
        try:
            parsed = json.loads(raw_json)
        except Exception:
            return match.group(0)
        items = parsed if isinstance(parsed, list) else [parsed]
        kept_any = False
        for item in items:
            if not isinstance(item, dict):
                continue
            name = str(item.get("name") or "").strip()
            if not name:
                continue
            if allowed_names and name not in allowed_names:
                continue
            args = item.get("arguments", {})
            args_str = (
                args if isinstance(args, str) else json.dumps(args, ensure_ascii=False)
            )
            extracted.append(
                {
                    "id": f"call_{uuid.uuid4().hex[:12]}",
                    "type": "function",
                    "function": {"name": name, "arguments": args_str},
                }
            )
            kept_any = True
        return "" if kept_any else match.group(0)

    cleaned = _TOOL_CALL_FENCE_RE.sub(_collect, raw_text)
    cleaned = _TOOL_CALL_TAG_RE.sub(_collect, cleaned).strip()
    return cleaned, extracted


def iter_agy_completion(payload: dict[str, Any]) -> Iterator[dict[str, Any]]:
    """Stream completion events via OmniRoute Google Antigravity OAuth first,
    then fall back to `agy --output-format=stream-json` for live token streaming."""
    messages = payload.get("messages")
    if not isinstance(messages, list):
        messages = []
    tools = payload.get("tools")
    if not isinstance(tools, list):
        tools = None

    model = _normalize_agy_model(
        str(payload.get("model") or "") if payload.get("model") else None
    )

    # 1. Primary path: Direct OmniRoute Google Antigravity Cloud Code OAuth2 + live SSE
    oauth_creds = antigravity_oauth.get_valid_credentials()
    if oauth_creds and oauth_creds.get("access_token"):
        emitted_any = False
        try:
            temp = payload.get("temperature")
            max_tok = payload.get("max_tokens")
            for ev in antigravity_oauth.iter_generate_content(
                messages=messages,
                model=model,
                tools=tools,
                temperature=float(temp) if isinstance(temp, (int, float)) else None,
                max_tokens=int(max_tok) if isinstance(max_tok, int) else None,
            ):
                if ev.get("type") == "delta":
                    emitted_any = True
                yield ev
            return
        except Exception as oauth_exc:
            if emitted_any:
                raise
            print(f"[antigravity_harness] direct OAuth stream fell back to agy CLI: {oauth_exc}", file=sys.stderr)

    # 2. Local CLI stream-json fallback with incremental line reading
    agy_bin = find_agy_binary()
    if not agy_bin:
        raise RuntimeError(
            "Google Antigravity OAuth is not connected and `agy` CLI is not installed"
        )

    prompt = build_agy_prompt(messages, tools=tools)
    cmd = build_agy_cli_cmd(agy_bin, model=model, prompt=prompt, output_format="stream-json")

    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )

    raw_parts: list[str] = []
    result_response = ""
    hold_tool_fence = False
    usage_data: dict[str, int] | None = None
    deadline = time.time() + AGY_TIMEOUT_SECONDS

    try:
        assert proc.stdout is not None
        for line in proc.stdout:
            if time.time() > deadline:
                proc.kill()
                raise TimeoutError(f"agy timed out after {AGY_TIMEOUT_SECONDS}s")
            s = line.strip()
            if not s:
                continue
            try:
                obj = json.loads(s)
            except Exception:
                continue

            ev_name = obj.get("event")
            if ev_name == "step_update":
                su = obj.get("step_update") or {}
                step_type = str(su.get("step_type") or "")
                delta = su.get("text_delta")
                if step_type == "agent_response" and isinstance(delta, str) and delta:
                    raw_parts.append(delta)
                    if tools and not hold_tool_fence:
                        joined = "".join(raw_parts)
                        if "```tool_call" in joined or "<tool_call>" in joined:
                            hold_tool_fence = True
                    if not hold_tool_fence:
                        yield {"type": "delta", "text": delta}
            elif ev_name == "result":
                res = obj.get("result") or {}
                if str(res.get("status") or "").upper() == "ERROR":
                    err_msg = str(res.get("error") or "agy returned ERROR").strip()
                    raise RuntimeError(f"agy error: {err_msg[:300]}")
                result_response = str(res.get("response") or "")
                u = res.get("usage")
                if isinstance(u, dict):
                    pt = int(u.get("input_tokens") or 0)
                    ct = int(u.get("output_tokens") or 0) + int(u.get("thinking_tokens") or 0)
                    tt = int(u.get("total_tokens") or (pt + ct))
                    usage_data = {"prompt_tokens": pt, "completion_tokens": ct, "total_tokens": tt}

        rc = proc.wait(timeout=5)
        if rc != 0 and not raw_parts and not result_response:
            err = (proc.stderr.read() if proc.stderr else "").strip()
            raise RuntimeError(f"agy exited {rc}: {err[:300]}")
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()

    raw_text = ("".join(raw_parts).strip() or result_response.strip())
    if not raw_text:
        raise RuntimeError("agy returned empty response")

    content_text, tool_calls = parse_agy_response(raw_text, tools=tools)
    message_obj: dict[str, Any] = {
        "role": "assistant",
        "content": content_text if content_text or not tool_calls else None,
    }
    if tool_calls:
        message_obj["tool_calls"] = tool_calls

    if usage_data is None:
        prompt_tokens = max(1, len(prompt) // 4)
        completion_tokens = max(1, len(raw_text) // 4)
        usage_data = {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": prompt_tokens + completion_tokens,
        }

    yield {
        "type": "done",
        "completion": {
            "id": f"chatcmpl-{uuid.uuid4().hex[:16]}",
            "object": "chat.completion",
            "created": int(time.time()),
            "model": model,
            "choices": [
                {
                    "index": 0,
                    "message": message_obj,
                    "finish_reason": "tool_calls" if tool_calls else "stop",
                }
            ],
            "usage": usage_data,
        },
    }


def run_agy_completion(payload: dict[str, Any]) -> dict[str, Any]:
    """Execute a blocking chat completion by consuming `iter_agy_completion`."""
    for ev in iter_agy_completion(payload):
        if ev.get("type") == "done":
            return ev["completion"]
    raise RuntimeError("Antigravity completion stream ended unexpectedly")


# ---------------------------------------------------------------------------
# Minimal stdlib OpenAI SDK shim when `openai` package is absent in venv
# ---------------------------------------------------------------------------

class _ShimBase:
    def __init__(self, **kwargs: Any) -> None:
        for k, v in kwargs.items():
            setattr(self, k, v)

    def model_dump(self) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for k, v in self.__dict__.items():
            if isinstance(v, _ShimBase):
                out[k] = v.model_dump()
            elif isinstance(v, list):
                out[k] = [
                    x.model_dump() if isinstance(x, _ShimBase) else x for x in v
                ]
            else:
                out[k] = v
        return out


def _wrap_completion(data: dict[str, Any]) -> Any:
    choices = []
    for c in data.get("choices") or []:
        msg = c.get("message") or {}
        tcs = None
        if msg.get("tool_calls"):
            tcs = [
                _ShimBase(
                    id=tc.get("id", ""),
                    type=tc.get("type", "function"),
                    function=_ShimBase(
                        name=(tc.get("function") or {}).get("name", ""),
                        arguments=(tc.get("function") or {}).get("arguments", "{}"),
                    ),
                )
                for tc in msg["tool_calls"]
            ]
        choices.append(
            _ShimBase(
                index=c.get("index", 0),
                message=_ShimBase(
                    role=msg.get("role", "assistant"),
                    content=msg.get("content"),
                    tool_calls=tcs,
                ),
                finish_reason=c.get("finish_reason", "stop"),
            )
        )
    usage_d = data.get("usage") or {}
    usage = _ShimBase(
        prompt_tokens=usage_d.get("prompt_tokens", 0),
        completion_tokens=usage_d.get("completion_tokens", 0),
        total_tokens=usage_d.get("total_tokens", 0),
    )
    return _ShimBase(
        id=data.get("id", ""),
        object=data.get("object", "chat.completion"),
        created=data.get("created", int(time.time())),
        model=data.get("model", DEFAULT_AGY_MODEL),
        choices=choices,
        usage=usage,
    )


def _iter_stream_chunks(data: dict[str, Any]) -> Iterator[Any]:
    choices = data.get("choices") or []
    first = choices[0] if choices else {}
    msg = first.get("message") or {}
    content = msg.get("content")
    tool_calls = msg.get("tool_calls") or []
    finish_reason = first.get("finish_reason", "stop")
    comp_id = data.get("id", "")
    model = data.get("model", DEFAULT_AGY_MODEL)
    created = data.get("created", int(time.time()))

    if content:
        yield _ShimBase(
            id=comp_id,
            object="chat.completion.chunk",
            created=created,
            model=model,
            choices=[
                _ShimBase(
                    index=0,
                    delta=_ShimBase(role="assistant", content=content, tool_calls=None),
                    finish_reason=None,
                )
            ],
            usage=None,
        )

    if tool_calls:
        tc_deltas = [
            _ShimBase(
                index=idx,
                id=tc.get("id", ""),
                type=tc.get("type", "function"),
                function=_ShimBase(
                    name=(tc.get("function") or {}).get("name", ""),
                    arguments=(tc.get("function") or {}).get("arguments", "{}"),
                ),
            )
            for idx, tc in enumerate(tool_calls)
        ]
        yield _ShimBase(
            id=comp_id,
            object="chat.completion.chunk",
            created=created,
            model=model,
            choices=[
                _ShimBase(
                    index=0,
                    delta=_ShimBase(
                        role="assistant", content=None, tool_calls=tc_deltas
                    ),
                    finish_reason=None,
                )
            ],
            usage=None,
        )

    usage_d = data.get("usage") or {}
    yield _ShimBase(
        id=comp_id,
        object="chat.completion.chunk",
        created=created,
        model=model,
        choices=[
            _ShimBase(
                index=0,
                delta=_ShimBase(role=None, content=None, tool_calls=None),
                finish_reason=finish_reason,
            )
        ],
        usage=_ShimBase(
            prompt_tokens=usage_d.get("prompt_tokens", 0),
            completion_tokens=usage_d.get("completion_tokens", 0),
            total_tokens=usage_d.get("total_tokens", 0),
        ),
    )


def _dict_to_shim_chunk(chunk_dict: dict[str, Any]) -> Any:
    choices_out = []
    for c in chunk_dict.get("choices") or []:
        delta_d = c.get("delta") or {}
        tcs = None
        if delta_d.get("tool_calls"):
            tcs = [
                _ShimBase(
                    index=tc.get("index", idx),
                    id=tc.get("id", ""),
                    type=tc.get("type", "function"),
                    function=_ShimBase(
                        name=(tc.get("function") or {}).get("name", ""),
                        arguments=(tc.get("function") or {}).get("arguments", "{}"),
                    ),
                )
                for idx, tc in enumerate(delta_d["tool_calls"])
            ]
        choices_out.append(
            _ShimBase(
                index=c.get("index", 0),
                delta=_ShimBase(
                    role=delta_d.get("role"),
                    content=delta_d.get("content"),
                    tool_calls=tcs,
                ),
                finish_reason=c.get("finish_reason"),
            )
        )
    usage_d = chunk_dict.get("usage")
    usage = (
        _ShimBase(
            prompt_tokens=usage_d.get("prompt_tokens", 0),
            completion_tokens=usage_d.get("completion_tokens", 0),
            total_tokens=usage_d.get("total_tokens", 0),
        )
        if isinstance(usage_d, dict)
        else None
    )
    return _ShimBase(
        id=chunk_dict.get("id", ""),
        object=chunk_dict.get("object", "chat.completion.chunk"),
        created=chunk_dict.get("created", int(time.time())),
        model=chunk_dict.get("model", DEFAULT_AGY_MODEL),
        choices=choices_out,
        usage=usage,
    )


def _iter_sse_response_chunks(resp: Any) -> Iterator[Any]:
    try:
        for raw_line in resp:
            line = raw_line.decode("utf-8", errors="replace").strip()
            if not line.startswith("data:"):
                continue
            payload = line[5:].strip()
            if not payload or payload == "[DONE]":
                if payload == "[DONE]":
                    break
                continue
            try:
                chunk_dict = json.loads(payload)
            except Exception:
                continue
            if isinstance(chunk_dict, dict):
                yield _dict_to_shim_chunk(chunk_dict)
    finally:
        try:
            resp.close()
        except Exception:
            pass


def install_httpx_shim_if_missing() -> bool:
    """Install a minimal stdlib httpx shim if `httpx` is not installed."""
    if "httpx" in sys.modules:
        return True
    try:
        import httpx  # noqa: F401

        return True
    except ImportError:
        pass

    hmod = types.ModuleType("httpx")

    class HTTPError(Exception):
        pass

    class TimeoutException(HTTPError):
        pass

    class ConnectTimeout(TimeoutException):
        pass

    class ReadTimeout(TimeoutException):
        pass

    class PoolTimeout(TimeoutException):
        pass

    class WriteTimeout(TimeoutException):
        pass

    class TransportError(HTTPError):
        pass

    class ConnectError(TransportError):
        pass

    class ReadError(TransportError):
        pass

    class RemoteProtocolError(TransportError):
        pass

    class HTTPStatusError(HTTPError):
        def __init__(self, message: str = "", request: Any = None, response: Any = None) -> None:
            super().__init__(message)
            self.request = request
            self.response = response

    class Timeout:
        def __init__(
            self,
            timeout: Any = None,
            *,
            read: Any = None,
            connect: Any = None,
            write: Any = None,
            pool: Any = None,
            **_kwargs: Any,
        ) -> None:
            self.connect = connect if connect is not None else timeout
            self.read = read if read is not None else timeout
            self.write = write if write is not None else timeout
            self.pool = pool if pool is not None else timeout
            candidates = [
                float(v)
                for v in (self.read, timeout)
                if isinstance(v, (int, float)) and v > 0
            ]
            self.timeout = max(candidates) if candidates else 95.0

    class Limits:
        def __init__(self, **_kwargs: Any) -> None:
            pass

    class Headers(dict):
        pass

    class URL:
        def __init__(self, url: str = "") -> None:
            self._raw = str(url or "")

        def __str__(self) -> str:
            return self._raw

    class Request:
        def __init__(self, method: str = "GET", url: str = "", **_kwargs: Any) -> None:
            self.method = method
            self.url = URL(url)

    class ByteStream:
        def __init__(self, data: bytes = b"") -> None:
            self.data = data

    class BaseTransport:
        pass

    class HTTPTransport(BaseTransport):
        def __init__(self, **_kwargs: Any) -> None:
            pass

    class AsyncHTTPTransport(BaseTransport):
        def __init__(self, **_kwargs: Any) -> None:
            pass

    class Auth:
        pass

    class _Codes:
        OK = 200
        BAD_REQUEST = 400
        UNAUTHORIZED = 401
        FORBIDDEN = 403
        NOT_FOUND = 404
        TOO_MANY_REQUESTS = 429

        @staticmethod
        def is_error(code: int) -> bool:
            return code >= 400

        @staticmethod
        def is_success(code: int) -> bool:
            return 200 <= code < 300

    class _Response:
        def __init__(self, status_code: int, body: bytes, headers: dict[str, str] | None = None) -> None:
            self.status_code = status_code
            self.content = body
            self.text = body.decode("utf-8", errors="replace")
            self.headers = headers or {}

        def json(self) -> Any:
            return json.loads(self.text)

        def raise_for_status(self) -> None:
            if self.status_code >= 400:
                raise HTTPStatusError(f"HTTP {self.status_code}", response=self)

    class Client:
        def __init__(self, timeout: Any = 10.0, **_kwargs: Any) -> None:
            self.timeout = float(timeout.timeout if isinstance(timeout, Timeout) else (timeout or 10.0))

        def __enter__(self) -> "Client":
            return self

        def __exit__(self, *_args: Any) -> None:
            return None

        def close(self) -> None:
            return None

        def request(self, method: str, url: str, *, headers: dict[str, str] | None = None, json: Any = None, content: Any = None, data: Any = None, timeout: Any = None, **_kwargs: Any) -> _Response:
            import json as _json
            req_headers = dict(headers or {})
            body: bytes | None = None
            if json is not None:
                body = _json.dumps(json, ensure_ascii=False).encode("utf-8")
                req_headers.setdefault("Content-Type", "application/json")
            elif isinstance(content, (bytes, bytearray)):
                body = bytes(content)
            elif isinstance(content, str):
                body = content.encode("utf-8")
            elif isinstance(data, (bytes, bytearray)):
                body = bytes(data)
            req = urllib.request.Request(url, data=body, headers=req_headers, method=method.upper())
            t = float(timeout.timeout if isinstance(timeout, Timeout) else (timeout or self.timeout))
            try:
                with urllib.request.urlopen(req, timeout=t) as resp:
                    return _Response(resp.status, resp.read(), dict(resp.headers.items()))
            except urllib.error.HTTPError as exc:
                return _Response(exc.code, exc.read(), dict(exc.headers.items()) if exc.headers else {})
            except urllib.error.URLError as exc:
                raise ConnectError(str(exc)) from exc

        def get(self, url: str, **kwargs: Any) -> _Response:
            return self.request("GET", url, **kwargs)

        def post(self, url: str, **kwargs: Any) -> _Response:
            return self.request("POST", url, **kwargs)

    class AsyncClient(Client):
        pass

    hmod.HTTPError = HTTPError  # type: ignore[attr-defined]
    hmod.TimeoutException = TimeoutException  # type: ignore[attr-defined]
    hmod.ConnectTimeout = ConnectTimeout  # type: ignore[attr-defined]
    hmod.ReadTimeout = ReadTimeout  # type: ignore[attr-defined]
    hmod.PoolTimeout = PoolTimeout  # type: ignore[attr-defined]
    hmod.WriteTimeout = WriteTimeout  # type: ignore[attr-defined]
    hmod.TransportError = TransportError  # type: ignore[attr-defined]
    hmod.ConnectError = ConnectError  # type: ignore[attr-defined]
    hmod.ReadError = ReadError  # type: ignore[attr-defined]
    hmod.RemoteProtocolError = RemoteProtocolError  # type: ignore[attr-defined]
    hmod.HTTPStatusError = HTTPStatusError  # type: ignore[attr-defined]
    hmod.Timeout = Timeout  # type: ignore[attr-defined]
    hmod.Limits = Limits  # type: ignore[attr-defined]
    hmod.Headers = Headers  # type: ignore[attr-defined]
    hmod.URL = URL  # type: ignore[attr-defined]
    hmod.Request = Request  # type: ignore[attr-defined]
    hmod.ByteStream = ByteStream  # type: ignore[attr-defined]
    hmod.BaseTransport = BaseTransport  # type: ignore[attr-defined]
    hmod.HTTPTransport = HTTPTransport  # type: ignore[attr-defined]
    hmod.AsyncHTTPTransport = AsyncHTTPTransport  # type: ignore[attr-defined]
    hmod.Auth = Auth  # type: ignore[attr-defined]
    hmod.codes = _Codes  # type: ignore[attr-defined]
    hmod.iter_bytes = lambda b, *_a, **_kw: iter([b])  # type: ignore[attr-defined]
    hmod.Response = _Response  # type: ignore[attr-defined]
    hmod.Client = Client  # type: ignore[attr-defined]
    hmod.AsyncClient = AsyncClient  # type: ignore[attr-defined]
    hmod.get = lambda url, **kw: Client().get(url, **kw)  # type: ignore[attr-defined]
    hmod.post = lambda url, **kw: Client().post(url, **kw)  # type: ignore[attr-defined]
    hmod.stream = lambda method, url, **kw: Client().request(method, url, **kw)  # type: ignore[attr-defined]

    sys.modules["httpx"] = hmod
    return True


def install_openai_shim_if_missing() -> bool:
    """Install minimal stdlib httpx + OpenAI SDK shims if absent."""
    install_httpx_shim_if_missing()
    if "openai" in sys.modules:
        return True
    try:
        import openai  # noqa: F401

        return True
    except ImportError:
        pass

    mod = types.ModuleType("openai")

    class APIError(Exception):
        def __init__(self, message: str = "", request: Any = None, body: Any = None) -> None:
            super().__init__(message)
            self.message = message
            self.request = request
            self.body = body

    class APIConnectionError(APIError):
        pass

    class APITimeoutError(APIConnectionError):
        pass

    class RateLimitError(APIError):
        pass

    class BadRequestError(APIError):
        pass

    class AuthenticationError(APIError):
        pass

    class _Completions:
        def __init__(self, base_url: str, api_key: str, timeout: float) -> None:
            self._base_url = base_url.rstrip("/")
            self._api_key = api_key
            self._timeout = timeout

        def create(self, **kwargs: Any) -> Any:
            stream = bool(kwargs.pop("stream", False))
            kwargs.pop("stream_options", None)
            timeout_arg = kwargs.pop("timeout", None)
            kwargs.pop("extra_headers", None)
            kwargs.pop("extra_query", None)
            extra_body = kwargs.pop("extra_body", None)
            if isinstance(extra_body, dict):
                kwargs.update(extra_body)

            req_timeout = max(95.0, float(self._timeout))
            if isinstance(timeout_arg, (int, float)) and timeout_arg > 0:
                req_timeout = max(req_timeout, float(timeout_arg))
            elif hasattr(timeout_arg, "read") and isinstance(timeout_arg.read, (int, float)):
                req_timeout = max(req_timeout, float(timeout_arg.read))
            elif hasattr(timeout_arg, "timeout") and isinstance(timeout_arg.timeout, (int, float)):
                req_timeout = max(req_timeout, float(timeout_arg.timeout))

            kwargs["stream"] = stream
            url = f"{self._base_url}/chat/completions"
            body = json.dumps(kwargs, ensure_ascii=False, default=str).encode("utf-8")
            req = urllib.request.Request(
                url,
                data=body,
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {self._api_key}",
                },
                method="POST",
            )
            try:
                resp = urllib.request.urlopen(req, timeout=req_timeout)
            except urllib.error.HTTPError as exc:
                msg = exc.read().decode("utf-8", errors="replace")
                raise APIError(f"HTTP {exc.code}: {msg}") from exc
            except urllib.error.URLError as exc:
                raise APIConnectionError(str(exc)) from exc

            ctype = str(resp.headers.get("Content-Type") or "").lower()
            if stream and "text/event-stream" in ctype:
                return _iter_sse_response_chunks(resp)

            try:
                data = json.loads(resp.read().decode("utf-8"))
            finally:
                resp.close()

            if stream:
                return _iter_stream_chunks(data)
            return _wrap_completion(data)

    class _Chat:
        def __init__(self, base_url: str, api_key: str, timeout: float) -> None:
            self.completions = _Completions(base_url, api_key, timeout)

    class OpenAI:
        def __init__(
            self,
            *,
            api_key: str | None = None,
            base_url: str | None = None,
            timeout: float | None = None,
            **_kwargs: Any,
        ) -> None:
            self.api_key = api_key or os.environ.get("OPENAI_API_KEY") or "antigravity-oauth"
            self.base_url = (base_url or "http://127.0.0.1:3101/v1/internal/agy").rstrip("/")
            self.timeout = float(timeout) if isinstance(timeout, (int, float)) else 95.0
            self.chat = _Chat(self.base_url, self.api_key, self.timeout)

        def close(self) -> None:
            return None

    class AsyncOpenAI(OpenAI):
        pass

    mod.OpenAI = OpenAI  # type: ignore[attr-defined]
    mod.AsyncOpenAI = AsyncOpenAI  # type: ignore[attr-defined]
    mod.APIError = APIError  # type: ignore[attr-defined]
    mod.APIConnectionError = APIConnectionError  # type: ignore[attr-defined]
    mod.APITimeoutError = APITimeoutError  # type: ignore[attr-defined]
    mod.RateLimitError = RateLimitError  # type: ignore[attr-defined]
    mod.BadRequestError = BadRequestError  # type: ignore[attr-defined]
    mod.AuthenticationError = AuthenticationError  # type: ignore[attr-defined]

    types_mod = types.ModuleType("openai.types")
    chat_mod = types.ModuleType("openai.types.chat")
    tc_mod = types.ModuleType("openai.types.chat.chat_completion_message_tool_call")
    tc_mod.ChatCompletionMessageToolCall = _ShimBase  # type: ignore[attr-defined]
    tc_mod.Function = _ShimBase  # type: ignore[attr-defined]

    sys.modules["openai"] = mod
    sys.modules["openai.types"] = types_mod
    sys.modules["openai.types.chat"] = chat_mod
    sys.modules["openai.types.chat.chat_completion_message_tool_call"] = tc_mod
    return True
