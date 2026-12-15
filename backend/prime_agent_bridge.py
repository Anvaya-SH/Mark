"""Run a single, unsandboxed Prime Agent task through its local RPC CLI."""

from __future__ import annotations

import json
import math
import os
from pathlib import Path
import selectors
import signal
import subprocess
import tempfile
import time
from typing import Any

PRIME_AGENT_BIN = Path.home() / ".local/bin/prime-agent"
MAX_PROMPT_CHARS = 16_000
MAX_RESULT_CHARS = 32_000
MAX_RPC_BYTES = 262_144
TURN_TIMEOUT_SECONDS = 70


def _bounded_timeout(timeout: float) -> float:
    """Finite, non-negative, capped deadline (seconds).

    Non-finite/unparseable values fall back to the turn default instead
    of handing an infinite/NaN timeout to the selector, which would
    hang forever; oversized values are capped at the turn limit.
    """
    try:
        value = float(timeout)
    except (TypeError, ValueError):
        return float(TURN_TIMEOUT_SECONDS)
    if math.isnan(value) or math.isinf(value):
        return float(TURN_TIMEOUT_SECONDS)
    if value <= 0:
        return 0.0
    return min(value, float(TURN_TIMEOUT_SECONDS))


def run_prime_agent(prompt: str, *, workspace: str = "", binary: Path = PRIME_AGENT_BIN, timeout: float = TURN_TIMEOUT_SECONDS) -> dict[str, Any]:
    """Run an isolated *conversation*, not a security sandbox or persistent session."""
    timeout = _bounded_timeout(timeout)
    if not prompt.strip():
        return {"ok": False, "error": "A task is required."}
    if len(prompt) > MAX_PROMPT_CHARS:
        return {"ok": False, "error": f"Task exceeds {MAX_PROMPT_CHARS} characters."}
    if not binary.is_file() or not os.access(binary, os.X_OK):
        return {"ok": False, "error": "Prime Agent CLI is not installed or executable."}

    if workspace and (not Path(workspace).is_absolute() or not Path(workspace).is_dir()):
        return {"ok": False, "error": "Workspace must be an existing absolute directory."}

    with tempfile.TemporaryDirectory(prefix="mark-prime-") as temp_cwd:
        cwd = workspace or temp_cwd
        try:
            proc = subprocess.Popen(
                [str(binary), "--mode", "rpc", "--no-session", "--no-skills",
                 "--no-prompt-templates", "--no-context-files", "--cwd", cwd],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                start_new_session=True,
            )
        except OSError as exc:
            return {"ok": False, "error": f"Could not start Prime Agent: {exc.strerror or 'execution failed'}."}
        try:
            assert proc.stdin and proc.stdout and proc.stderr
            outgoing = (json.dumps({"id": "task", "type": "prompt", "message": prompt}) + "\n").encode()
            os.set_blocking(proc.stdin.fileno(), False)
            deadline = time.monotonic() + timeout
            received = 0
            pending = b""
            requested_text = False
            stdin_registered = True

            def handle_line(line: bytes) -> dict[str, Any] | None:
                nonlocal outgoing, requested_text, stdin_registered
                try:
                    event = json.loads(line)
                except (ValueError, UnicodeDecodeError):
                    return {"ok": False, "error": "Prime Agent returned invalid RPC output."}
                if not isinstance(event, dict):
                    return {"ok": False, "error": "Prime Agent returned invalid RPC output."}
                if event.get("type") == "response" and event.get("id") in ("task", "result"):
                    if event.get("success") is not True:
                        # RPC errors can include sensitive provider details; do not return them to the model.
                        return {"ok": False, "error": "Prime Agent rejected the RPC request."}
                    if event.get("id") == "result":
                        data = event.get("data")
                        text = data.get("text") if isinstance(data, dict) else None
                        if not isinstance(text, str) or not text.strip():
                            return {"ok": False, "error": "Prime Agent completed without a final answer."}
                        return {"ok": True, "text": text[:MAX_RESULT_CHARS], "truncated": len(text) > MAX_RESULT_CHARS}
                if event.get("type") == "agent_end" and not requested_text:
                    requested_text = True
                    # Append, never overwrite: an unsent prompt tail must
                    # not be discarded, and stdin may still be registered.
                    outgoing += b'{"id":"result","type":"get_last_assistant_text"}\n'
                    if not stdin_registered:
                        selector.register(proc.stdin, selectors.EVENT_WRITE, "stdin")
                        stdin_registered = True
                return None

            with selectors.DefaultSelector() as selector:
                selector.register(proc.stdin, selectors.EVENT_WRITE, "stdin")
                selector.register(proc.stdout, selectors.EVENT_READ, "stdout")
                selector.register(proc.stderr, selectors.EVENT_READ, "stderr")
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        return {"ok": False, "error": "Prime Agent task timed out; background work may still be running."}
                    events = selector.select(remaining)
                    if not events:
                        return {"ok": False, "error": "Prime Agent task timed out; background work may still be running."}
                    for key, _ in events:
                        if key.data == "stdin":
                            outgoing = outgoing[os.write(key.fileobj.fileno(), outgoing):]
                            if not outgoing:
                                selector.unregister(key.fileobj)
                                stdin_registered = False
                            continue
                        chunk = os.read(key.fileobj.fileno(), 65536)
                        if not chunk:
                            selector.unregister(key.fileobj)
                            if key.data == "stdout":
                                # EOF terminates the final record too: a
                                # complete line flushed without a trailing
                                # newline must not be discarded with the
                                # carry buffer.
                                if pending.strip():
                                    result = handle_line(pending)
                                    pending = b""
                                    if result is not None:
                                        return result
                                return {"ok": False, "error": "Prime Agent exited before completing the task."}
                            continue
                        if key.data == "stderr":
                            continue
                        received += len(chunk)
                        if received > MAX_RPC_BYTES:
                            return {"ok": False, "error": "Prime Agent output exceeded the RPC limit."}
                        pending += chunk
                        while b"\n" in pending:
                            line, pending = pending.split(b"\n", 1)
                            result = handle_line(line)
                            if result is not None:
                                return result
        except (BrokenPipeError, OSError):
            return {"ok": False, "error": "Prime Agent connection closed unexpectedly."}
        finally:
            # A daemon, detached child or persistent job may outlive this client.
            if proc.poll() is None:
                try:
                    os.killpg(proc.pid, signal.SIGTERM)
                except OSError:
                    pass
                try:
                    proc.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except OSError:
                        pass
                    try:
                        proc.wait()
                    except OSError:
                        pass
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                if stream:
                    try:
                        stream.close()
                    except OSError:
                        pass
