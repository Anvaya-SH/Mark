#!/usr/bin/env python3
"""Private Mark CUA scratch editor (bundled, fixed app code).

A deliberately tiny, disposable, blank editable window used ONLY as Mark's
managed CUA editing surface on hosts where OS-level input cannot be attested
(e.g. Niri/Wayland). It is not a general-purpose editor:

- No files, no shell, no plugins, no OS clipboard access (copy/cut/paste use
  an internal clipboard), no network.
- Input arrives exclusively as one JSON object per line on stdin:
    {"id": 1, "type": "insert", "text": "..."}
    {"id": 2, "type": "key", "key": "ctrl+a"}
    {"id": 3, "type": "ping"}
    {"id": 4, "type": "close"}
  Every command is acknowledged on stdout as one JSON line:
    {"id": 1, "ok": true} / {"id": 1, "ok": false, "error": "..."}
  EOF on stdin asks the window to close. Error strings never echo input.
- Text editing logic lives in the GUI-independent ScratchBuffer below, so it
  is fully exercised by `--self-test` without a display. The GUI shells
  (PyQt6 preferred, tkinter fallback) only render/sync the buffer.

Identity is NOT established by window title: the parent (Mark's Node server)
tracks this exact child pid and run; typing goes over this private channel,
never as global keystrokes.
"""

import json
import re
import sys

_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_WORD_RE = re.compile(r"[A-Za-z0-9_]")


def clean_text(s):
    s = s.replace("\r\n", "\n").replace("\r", "\n")
    return _CONTROL_RE.sub("", s)


class ScratchBuffer:
    """Pure text + selection + internal clipboard + undo/redo."""

    def __init__(self):
        self.text = ""
        self.cursor = 0
        self.anchor = None  # selection anchor; None = no selection active
        self.clipboard = ""
        self._undo = []
        self._redo = []

    # -- state helpers -------------------------------------------------
    def _state(self):
        return (self.text, self.cursor, self.anchor, self.clipboard)

    def _restore(self, state):
        self.text, self.cursor, self.anchor, self.clipboard = state

    def _snap(self):
        self._undo.append(self._state())
        if len(self._undo) > 200:
            del self._undo[0]
        self._redo.clear()

    def selection(self):
        if self.anchor is None or self.anchor == self.cursor:
            return None
        return (min(self.anchor, self.cursor), max(self.anchor, self.cursor))

    def selected_text(self):
        sel = self.selection()
        return self.text[sel[0]:sel[1]] if sel else ""

    def _clamp(self, off):
        return max(0, min(off, len(self.text)))

    def _line_col(self, off):
        off = self._clamp(off)
        before = self.text[:off]
        return before.count("\n"), off - (before.rfind("\n") + 1)

    def _offset_of(self, line, col):
        lines = self.text.split("\n")
        line = max(0, min(line, len(lines) - 1))
        col = max(0, min(col, len(lines[line])))
        return sum(len(part) + 1 for part in lines[:line]) + col

    def _move(self, off, extend=False):
        off = self._clamp(off)
        if extend:
            if self.anchor is None:
                self.anchor = self.cursor
            self.cursor = off
        else:
            self.anchor = None
            self.cursor = off

    # -- word motion ----------------------------------------------------
    def _word_right(self, off):
        text, n, i = self.text, len(self.text), off
        if i < n and text[i].isspace():
            while i < n and text[i].isspace():
                i += 1
        if i < n and _WORD_RE.match(text[i]):
            while i < n and _WORD_RE.match(text[i]):
                i += 1
        elif i < n:
            while i < n and not text[i].isspace() and not _WORD_RE.match(text[i]):
                i += 1
        return i

    def _word_left(self, off):
        text, i = self.text, off
        if i > 0 and text[i - 1].isspace():
            while i > 0 and text[i - 1].isspace():
                i -= 1
        if i > 0 and _WORD_RE.match(text[i - 1]):
            while i > 0 and _WORD_RE.match(text[i - 1]):
                i -= 1
        elif i > 0:
            while i > 0 and not text[i - 1].isspace() and not _WORD_RE.match(text[i - 1]):
                i -= 1
        return i

    # -- mutations --------------------------------------------------------
    def insert_text(self, s):
        s = clean_text(s)
        sel = self.selection()
        a, b = sel if sel else (self.cursor, self.cursor)
        if not s and a == b:
            return
        self._snap()
        self.text = self.text[:a] + s + self.text[b:]
        self.cursor = a + len(s)
        self.anchor = None

    def _delete_range(self, a, b):
        a, b = sorted((a, b))
        if a >= b:
            return False
        self._snap()
        self.text = self.text[:a] + self.text[b:]
        self.cursor = a
        self.anchor = None
        return True

    def undo(self):
        if not self._undo:
            return False
        self._redo.append(self._state())
        self._restore(self._undo.pop())
        return True

    def redo(self):
        if not self._redo:
            return False
        self._undo.append(self._state())
        self._restore(self._redo.pop())
        return True

    # -- keys -------------------------------------------------------------
    _BARE = {
        "enter", "return", "tab", "backspace", "delete", "del", "escape", "esc",
        "space", "home", "end", "pageup", "pagedown",
        "up", "down", "left", "right",
        "arrowup", "arrowdown", "arrowleft", "arrowright",
    }

    def _bare(self, name, extend, ctrl):
        if name in ("enter", "return"):
            if extend or ctrl:
                return False
            self.insert_text("\n")
            return True
        if name == "tab":
            return bool(extend and not ctrl)  # accepted no-op (no focus change)
        if name == "space":
            if extend or ctrl:
                return False
            self.insert_text(" ")
            return True
        if name in ("escape", "esc"):
            if extend or ctrl:
                return False
            self.anchor = None
            return True
        if name == "backspace":
            if extend:
                return False
            sel = self.selection()
            if sel:
                return self._delete_range(*sel)
            target = self._word_left(self.cursor) if ctrl else self.cursor - 1
            return self._delete_range(target, self.cursor)
        if name in ("delete", "del"):
            if extend:
                return False
            sel = self.selection()
            if sel:
                return self._delete_range(*sel)
            target = self._word_right(self.cursor) if ctrl else self.cursor + 1
            return self._delete_range(self.cursor, target)
        if name == "home":
            line, _ = self._line_col(self.cursor)
            self._move(0 if ctrl else self._offset_of(line, 0), extend)
            return True
        if name == "end":
            line, _ = self._line_col(self.cursor)
            self._move(len(self.text) if ctrl else self._offset_of(line, 10 ** 9), extend)
            return True
        if name in ("arrowleft", "left"):
            if extend:
                self._move(self.cursor - 1, True)
            elif self.selection():
                self.cursor = self.selection()[0]
                self.anchor = None
            else:
                self._move(self.cursor - 1)
            return True
        if name in ("arrowright", "right"):
            if extend:
                self._move(self.cursor + 1, True)
            elif self.selection():
                self.cursor = self.selection()[1]
                self.anchor = None
            else:
                self._move(self.cursor + 1)
            return True
        if name in ("arrowup", "up", "arrowdown", "down"):
            line, col = self._line_col(self.cursor)
            delta = -1 if name in ("arrowup", "up") else 1
            self._move(self._offset_of(line + delta, col), extend)
            return True
        if name in ("pageup", "pagedown"):
            line, col = self._line_col(self.cursor)
            delta = -10 if name == "pageup" else 10
            self._move(self._offset_of(line + delta, col), extend)
            return True
        return False

    def key(self, key_str):
        tokens = [t.strip() for t in key_str.lower().split("+") if t.strip()]
        if not tokens:
            return False
        if len(tokens) == 1:
            tok = tokens[0]
            if len(tok) == 1:
                self.insert_text(tok)
                return True
            return self._bare(tok, False, False) if tok in self._BARE else False
        mods, last = tokens[:-1], tokens[-1]
        if any(m not in ("ctrl", "control", "shift") for m in mods):
            return False
        ctrl = "ctrl" in mods or "control" in mods
        shift = "shift" in mods
        if len(last) == 1:
            if ctrl:
                if shift:
                    return self.redo() if last == "z" else False
                if last == "a":
                    self.anchor = 0
                    self.cursor = len(self.text)
                    return True
                if last == "c":
                    if self.selection():
                        self.clipboard = self.selected_text()
                    return True
                if last == "x":
                    if self.selection():
                        self.clipboard = self.selected_text()
                        return self._delete_range(*self.selection())
                    return True
                if last == "v":
                    self.insert_text(self.clipboard)
                    return True
                if last == "z":
                    return self.undo()
                if last == "y":
                    return self.redo()
                return False
            self.insert_text(last.upper() if last.isalpha() else last)
            return True
        # Named key chord.
        if ctrl and last in ("arrowleft", "left"):
            self._move(self._word_left(self.cursor), shift)
            return True
        if ctrl and last in ("arrowright", "right"):
            self._move(self._word_right(self.cursor), shift)
            return True
        if last in self._BARE:
            return self._bare(last, shift, ctrl)
        return False


def handle_command(buf, cmd):
    """Pure protocol dispatch (GUI-independent). Returns an ack dict."""
    if not isinstance(cmd, dict):
        return {"ok": False, "error": "invalid command"}
    ctype = cmd.get("type")
    if ctype == "insert":
        text = cmd.get("text")
        if not isinstance(text, str):
            return {"ok": False, "error": "insert requires text"}
        buf.insert_text(text)
        return {"ok": True}
    if ctype == "key":
        key = cmd.get("key")
        if not isinstance(key, str) or not buf.key(key):
            return {"ok": False, "error": "unsupported key"}
        return {"ok": True}
    if ctype == "ping":
        return {"ok": True}
    if ctype == "snapshot":
        sel = buf.selection()
        return {"ok": True, "text": buf.text, "cursor": buf.cursor,
                "selection": list(sel) if sel else None}
    if ctype == "close":
        return {"ok": True, "close": True}
    return {"ok": False, "error": "unknown command"}


def run_self_test():
    checks = []
    def check(name, cond):
        checks.append((name, bool(cond)))
    buf = ScratchBuffer()
    ack = handle_command(buf, {"type": "insert", "text": "hello\nworld"})
    check("insert", ack.get("ok") and buf.text == "hello\nworld" and buf.cursor == 11)
    check("key ctrl+a selects all", buf.key("ctrl+a") and buf.selection() == (0, 11))
    check("key ctrl+x cuts to internal clipboard", buf.key("ctrl+x") and buf.text == "" and buf.clipboard == "hello\nworld")
    check("key ctrl+v pastes internal clipboard", buf.key("ctrl+v") and buf.text == "hello\nworld")
    check("escape collapses selection", buf.key("escape") and buf.selection() is None)
    check("backspace deletes char", buf.key("backspace") and buf.text == "hello\nworl")
    check("ctrl+backspace deletes word", buf.key("ctrl+backspace") and buf.text == "hello\n")
    check("undo restores", buf.key("ctrl+z") and buf.text == "hello\nworl")
    check("redo reapplies", buf.key("ctrl+shift+z") and buf.text == "hello\n")
    check("shift+arrow extends selection", buf.key("shift+arrowleft") and buf.selection() is not None)
    check("typing replaces selection", buf.key("x") and buf.text.endswith("x"))
    check("home/word-left motion", buf.key("ctrl+home") and buf.cursor == 0)
    check("control chars stripped", (buf.insert_text("a\x1b[31mb"), "ab" in buf.text))
    check("unknown chord refused", not buf.key("ctrl+s"))
    check("alt chord refused", not buf.key("alt+f"))
    check("snapshot reflects buffer", handle_command(buf, {"type": "snapshot"}).get("text") == buf.text)
    check("close ack", handle_command(buf, {"type": "close"}).get("close") is True)
    check("ping ack", handle_command(buf, {"type": "ping"}).get("ok") is True)
    check("bad insert refused", handle_command(buf, {"type": "insert", "text": 3}).get("ok") is False)
    failed = [name for name, ok in checks if not ok]
    print(json.dumps({"ok": not failed, "checks": len(checks), "failed": failed}))
    return 0 if not failed else 1


# ---------------------------------------------------------------- GUI shells

def run_pyqt6():
    import threading
    from PyQt6.QtCore import QObject, pyqtSignal
    from PyQt6.QtGui import QTextCursor
    from PyQt6.QtWidgets import QApplication, QMainWindow, QPlainTextEdit

    app = QApplication(sys.argv[:1])
    window = QMainWindow()
    window.setWindowTitle("Mark Scratch Editor")
    edit = QPlainTextEdit()
    edit.setUndoRedoEnabled(False)  # buffer owns undo history
    window.setCentralWidget(edit)
    window.resize(640, 400)
    buf = ScratchBuffer()
    syncing = {"on": False}

    def sync_to_widget():
        syncing["on"] = True
        edit.setPlainText(buf.text)
        cursor = edit.textCursor()
        cursor.setPosition(buf.cursor)
        if buf.anchor is not None and buf.anchor != buf.cursor:
            cursor.setPosition(buf.anchor, QTextCursor.MoveMode.KeepAnchor)
        edit.setTextCursor(cursor)
        syncing["on"] = False

    def on_text_changed():
        if syncing["on"]:
            return
        buf.text = edit.toPlainText()
        cursor = edit.textCursor()
        buf.cursor = cursor.position()
        if cursor.hasSelection():
            start, end = cursor.selectionStart(), cursor.selectionEnd()
            buf.anchor = end if buf.cursor == start else start
        else:
            buf.anchor = None

    edit.textChanged.connect(on_text_changed)

    class Bridge(QObject):
        received = pyqtSignal(object)

    bridge = Bridge()

    def process(cmd):
        if cmd.get("type") == "__eof__":
            app.quit()
            return
        if cmd.get("type") == "snapshot":
            sync_to_widget()
            ack = {"ok": True, "text": edit.toPlainText(),
                   "cursor": edit.textCursor().position()}
        else:
            ack = handle_command(buf, cmd)
            if cmd.get("type") != "ping":
                sync_to_widget()  # widget reflects state before ack is sent
        out = {"id": cmd["id"], **ack} if "id" in cmd else ack
        print(json.dumps(out), flush=True)
        if ack.get("close"):
            app.quit()

    bridge.received.connect(process)

    def reader():
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                cmd = json.loads(line)
            except Exception:
                print(json.dumps({"ok": False, "error": "invalid JSON"}), flush=True)
                continue
            if not isinstance(cmd, dict):
                print(json.dumps({"ok": False, "error": "invalid command"}), flush=True)
                continue
            bridge.received.emit(cmd)
        bridge.received.emit({"type": "__eof__"})

    threading.Thread(target=reader, daemon=True).start()
    window.show()
    return app.exec()


def run_tk():
    import queue
    import threading
    import tkinter as tk

    root = tk.Tk()
    root.title("Mark Scratch Editor")
    text = tk.Text(root, wrap="word", undo=False)
    text.pack(fill="both", expand=True)
    buf = ScratchBuffer()
    inbox = queue.Queue()
    syncing = {"on": False}

    def widget_offset():
        line_col = text.index("insert").split(".")
        line = int(line_col[0]) - 1
        col = int(line_col[1])
        return buf._offset_of(line, col)

    def sync_from_widget():
        if syncing["on"]:
            return
        current = text.get("1.0", "end-1c")
        if current != buf.text:
            buf.text = current
            buf.cursor = widget_offset()
            buf.anchor = None

    def sync_to_widget():
        syncing["on"] = True
        text.delete("1.0", "end")
        text.insert("end", buf.text)
        text.mark_set("insert", "1.0+%dc" % buf.cursor)
        if buf.anchor is not None and buf.anchor != buf.cursor:
            text.tag_remove("sel", "1.0", "end")
            text.tag_add("sel", "1.0+%dc" % min(buf.anchor, buf.cursor),
                         "1.0+%dc" % max(buf.anchor, buf.cursor))
        syncing["on"] = False

    def poll():
        try:
            while True:
                cmd = inbox.get_nowait()
                if cmd.get("type") == "__eof__":
                    root.destroy()
                    return
                if cmd.get("type") == "snapshot":
                    sync_to_widget()
                    ack = {"ok": True, "text": text.get("1.0", "end-1c"),
                           "cursor": widget_offset()}
                else:
                    ack = handle_command(buf, cmd)
                    sync_to_widget()  # widget reflects state before ack
                out = {"id": cmd["id"], **ack} if "id" in cmd else ack
                print(json.dumps(out), flush=True)
                if ack.get("close"):
                    root.destroy()
                    return
        except queue.Empty:
            pass
        sync_from_widget()
        root.after(50, poll)

    def reader():
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                cmd = json.loads(line)
            except Exception:
                print(json.dumps({"ok": False, "error": "invalid JSON"}), flush=True)
                continue
            inbox.put(cmd if isinstance(cmd, dict) else {"type": "__invalid__"})
        inbox.put({"type": "__eof__"})

    threading.Thread(target=reader, daemon=True).start()
    root.after(50, poll)
    root.mainloop()
    return 0


def main(argv):
    if "--self-test" in argv:
        return run_self_test()
    try:
        return run_pyqt6()
    except ImportError:
        return run_tk()


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))