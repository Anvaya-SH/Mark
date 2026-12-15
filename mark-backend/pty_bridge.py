#!/usr/bin/env python3
"""
Interactive POSIX PTY worker for Mark Terminal (Anvaya.sh).

Reads JSON commands over stdin (newline-delimited):
  {"type": "input", "data": "ls -la\n"}
  {"type": "resize", "cols": 120, "rows": 32}
  {"type": "signal", "sig": "SIGINT" | "SIGTERM" | "SIGKILL"}

Streams JSON events to stdout (newline-delimited):
  {"type": "ready", "pid": 12345, "pgid": 12345, "sandbox": "host", "cwd": "..."}
  {"type": "output", "data": "<base64>"}
  {"type": "exit", "code": 0}
"""

from __future__ import annotations

import argparse
import base64
import fcntl
import json
import os
import pty
import select
import shutil
import signal
import struct
import sys
import termios
import threading
import time
from typing import List


def _set_winsize(fd: int, cols: int, rows: int) -> None:
    try:
        cols = max(20, min(400, int(cols)))
        rows = max(5, min(200, int(rows)))
        winsize = struct.pack("HHHH", rows, cols, 0, 0)
        fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)
    except OSError:
        pass


def _build_shell_argv(cwd: str, sandbox: str, container_name: str) -> List[str]:
    shell_bin = os.environ.get("SHELL") or "/bin/bash"
    if not os.path.exists(shell_bin):
        shell_bin = "/bin/sh"

    if sandbox == "bwrap":
        if not shutil.which("bwrap"):
            raise RuntimeError("Bubblewrap is required for a bwrap terminal")
        sandbox_home = "/home/mark-sandbox"
        argv: List[str] = [
            "bwrap",
            "--die-with-parent",
            "--unshare-all",
            "--share-net",
            "--proc", "/proc",
            "--dev", "/dev",
            "--tmpfs", "/tmp",
            "--tmpfs", "/run",
            "--dir", sandbox_home,
            "--setenv", "HOME", sandbox_home,
            "--setenv", "TERM", "xterm-256color",
            "--ro-bind", "/usr", "/usr",
        ]
        for opt_ro in ("/etc", "/opt"):
            if os.path.exists(opt_ro):
                argv.extend(["--ro-bind", opt_ro, opt_ro])
        for sym_target, sym_link in (
            ("usr/lib", "/lib"),
            ("usr/lib64", "/lib64"),
            ("usr/bin", "/bin"),
            ("usr/sbin", "/sbin"),
        ):
            if os.path.islink(sym_link):
                argv.extend(["--symlink", sym_target, sym_link])
            elif os.path.exists(sym_link):
                argv.extend(["--ro-bind", sym_link, sym_link])
        argv.extend([
            "--bind", cwd, cwd,
            "--chdir", cwd,
            "/bin/bash", "-i",
        ])
        return argv

    if sandbox == "microvm":
        if not shutil.which("docker"):
            raise RuntimeError("Docker is required for a microvm terminal")
        return [
            "docker", "exec", "-it", container_name or "mark-microvm",
            "/bin/bash", "-i",
        ]

    if sandbox == "host":
        return [shell_bin, "-i"]
    raise ValueError(f"Unknown terminal sandbox: {sandbox}")


def _emit(obj: dict) -> None:
    try:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except BrokenPipeError:
        pass


def main() -> int:
    parser = argparse.ArgumentParser(description="Mark Interactive POSIX PTY Worker")
    parser.add_argument("--cwd", default=os.getcwd())
    parser.add_argument("--sandbox", default="host", choices=["host", "bwrap", "microvm"])
    parser.add_argument("--container", default="mark-microvm")
    parser.add_argument("--cols", type=int, default=110)
    parser.add_argument("--rows", type=int, default=30)
    args = parser.parse_args()

    cwd = os.path.abspath(os.path.expanduser(args.cwd or os.getcwd()))
    if not os.path.isdir(cwd):
        cwd = os.getcwd()

    argv = _build_shell_argv(cwd, args.sandbox, args.container)
    master_fd, slave_fd = pty.openpty()
    _set_winsize(slave_fd, args.cols, args.rows)

    pid = os.fork()
    if pid == 0:
        # Child process: create detached session so process group signals reap cleanly
        try:
            os.close(master_fd)
            os.setsid()
            try:
                fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
            except OSError:
                pass
            os.dup2(slave_fd, 0)
            os.dup2(slave_fd, 1)
            os.dup2(slave_fd, 2)
            if slave_fd > 2:
                os.close(slave_fd)
            os.environ["TERM"] = "xterm-256color"
            os.environ["COLORTERM"] = "truecolor"
            os.environ.setdefault("PS1", "\\w \\$ ")
            os.chdir(cwd)
            os.execvp(argv[0], argv)
        except Exception as exc:
            sys.stderr.write(f"PTY exec failed: {exc}\n")
            os._exit(127)

    os.close(slave_fd)
    pgid = pid
    _emit({"type": "ready", "pid": pid, "pgid": pgid, "sandbox": args.sandbox, "cwd": cwd})

    stop_flag = threading.Event()

    def _stdin_pump() -> None:
        while not stop_flag.is_set():
            line = sys.stdin.readline()
            if not line:
                # Parent disconnected -> signal child group cleanly
                try:
                    os.killpg(pgid, signal.SIGTERM)
                except OSError:
                    pass
                break
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue
            kind = msg.get("type")
            if kind == "input":
                data = str(msg.get("data") or "")
                try:
                    os.write(master_fd, data.encode("utf-8", errors="replace"))
                except OSError:
                    break
            elif kind == "resize":
                _set_winsize(master_fd, int(msg.get("cols") or 110), int(msg.get("rows") or 30))
            elif kind == "signal":
                sig_name = str(msg.get("sig") or "SIGTERM").upper()
                sig = getattr(signal, sig_name, signal.SIGTERM)
                try:
                    os.killpg(pgid, sig)
                except OSError:
                    pass

    t = threading.Thread(target=_stdin_pump, daemon=True)
    t.start()

    exit_code = 0
    try:
        while True:
            rlist, _, _ = select.select([master_fd], [], [], 0.2)
            if master_fd in rlist:
                try:
                    chunk = os.read(master_fd, 4096)
                    if not chunk:
                        break
                    _emit({"type": "output", "data": base64.b64encode(chunk).decode("ascii")})
                except OSError:
                    break
            done_pid, status = os.waitpid(pid, os.WNOHANG)
            if done_pid == pid:
                if os.WIFEXITED(status):
                    exit_code = os.WEXITSTATUS(status)
                elif os.WIFSIGNALED(status):
                    exit_code = 128 + os.WTERMSIG(status)
                # Drain any remaining bytes on master_fd
                while True:
                    r2, _, _ = select.select([master_fd], [], [], 0.05)
                    if master_fd not in r2:
                        break
                    try:
                        chunk = os.read(master_fd, 4096)
                        if not chunk:
                            break
                        _emit({"type": "output", "data": base64.b64encode(chunk).decode("ascii")})
                    except OSError:
                        break
                break
    finally:
        stop_flag.set()
        try:
            os.close(master_fd)
        except OSError:
            pass
        try:
            os.killpg(pgid, signal.SIGTERM)
            time.sleep(0.05)
            os.killpg(pgid, signal.SIGKILL)
        except OSError:
            pass

    _emit({"type": "exit", "code": exit_code})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
