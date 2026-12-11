#!/usr/bin/env python3
"""
Mozilla Native Messaging Host for Lark Zen Companion Bridge (Anvaya.sh).

Reads 32-bit length-prefixed JSON from sys.stdin (sent by Zen Browser),
bridges bidirectionally over ~/.lark/zen-bridge.sock to Lark's Node supervisor,
and writes 32-bit length-prefixed JSON replies to sys.stdout.
"""

from __future__ import annotations

import json
import os
import socket
import struct
import sys
import threading
import time
from pathlib import Path


SOCK_PATH = str(Path.home() / ".lark" / "zen-bridge.sock")


def _send_native(obj: dict) -> None:
    encoded = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    header = struct.pack("@I", len(encoded))
    sys.stdout.buffer.write(header + encoded)
    sys.stdout.buffer.flush()


def _read_native() -> dict | None:
    raw_len = sys.stdin.buffer.read(4)
    if not raw_len or len(raw_len) < 4:
        return None
    msg_len = struct.unpack("@I", raw_len)[0]
    if msg_len == 0 or msg_len > 32 * 1024 * 1024:
        return None
    raw_body = sys.stdin.buffer.read(msg_len)
    if not raw_body:
        return None
    return json.loads(raw_body.decode("utf-8"))


def main() -> int:
    sock_lock = threading.Lock()
    active_sock: list[socket.socket | None] = [None]
    stop = threading.Event()

    def _connect_loop() -> None:
        while not stop.is_set():
            if active_sock[0] is not None:
                time.sleep(0.5)
                continue
            try:
                s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                s.connect(SOCK_PATH)
                with sock_lock:
                    active_sock[0] = s
                carry = ""
                while not stop.is_set():
                    data = s.recv(65536)
                    if not data:
                        break
                    carry += data.decode("utf-8", errors="replace")
                    while "\n" in carry:
                        line, carry = carry.split("\n", 1)
                        line = line.strip()
                        if not line:
                            continue
                        try:
                            _send_native(json.loads(line))
                        except Exception:
                            pass
            except OSError:
                time.sleep(1.5)
            finally:
                with sock_lock:
                    if active_sock[0] is not None:
                        try:
                            active_sock[0].close()
                        except OSError:
                            pass
                        active_sock[0] = None

    threading.Thread(target=_connect_loop, daemon=True).start()

    try:
        while True:
            msg = _read_native()
            if msg is None:
                break
            line = (json.dumps(msg, ensure_ascii=False) + "\n").encode("utf-8")
            with sock_lock:
                s = active_sock[0]
                if s is not None:
                    try:
                        s.sendall(line)
                    except OSError:
                        pass
    finally:
        stop.set()
        with sock_lock:
            if active_sock[0] is not None:
                try:
                    active_sock[0].close()
                except OSError:
                    pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
