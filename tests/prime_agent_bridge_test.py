import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
import prime_agent_bridge as bridge
from tools import mark_tools

FAKE = "#!" + sys.executable + r'''
import json, os, sys, time
args = sys.argv[1:]
for line in sys.stdin:
    req = json.loads(line)
    if req["type"] == "prompt":
        task = req["message"]
        if task == "timeout":
            time.sleep(5)
        if task == "flood":
            print("x" * 270000, flush=True)
        elif task == "bad":
            print("not-json", flush=True)
        elif task == "rejected":
            print(json.dumps({"type":"response","id":"task","success":False}), flush=True)
        else:
            print(json.dumps({"type":"response","id":"task","success":True}), flush=True)
            print(json.dumps({"type":"agent_end"}), flush=True)
    elif req["type"] == "get_last_assistant_text":
        text = "z" * 33000 if task == "long-answer" else json.dumps({"args": args, "task": task})
        print(json.dumps({"type":"response","id":"result","success":True,"data":{"text":text}}), flush=True)
'''


class PrimeAgentBridgeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.binary = Path(self.temp.name) / "prime-agent"
        self.binary.write_text(FAKE)
        self.binary.chmod(0o755)

    def run_task(self, task, **kw):
        return bridge.run_prime_agent(task, binary=self.binary, **kw)

    def test_rpc_task_and_workspace(self):
        task = 'literal "quote"; no shell execution'
        result = self.run_task(task, workspace=self.temp.name)
        self.assertTrue(result["ok"], result)
        answer = json.loads(result["text"])
        self.assertEqual(answer["task"], task)
        args = answer["args"]
        self.assertEqual(args[args.index("--cwd") + 1], self.temp.name)
        for flag in ("--mode", "rpc", "--no-session", "--no-skills", "--no-prompt-templates", "--no-context-files"):
            self.assertIn(flag, args)
        self.assertFalse(result["truncated"])

    def test_answer_is_truncated_at_documented_limit(self):
        result = self.run_task("long-answer")
        self.assertTrue(result["ok"])
        self.assertTrue(result["truncated"])
        self.assertEqual(len(result["text"]), bridge.MAX_RESULT_CHARS)

    def test_missing_workspace_and_invalid_task(self):
        self.assertFalse(self.run_task("task", workspace="relative")["ok"])
        self.assertFalse(self.run_task("")["ok"])
        self.assertFalse(self.run_task("x" * (bridge.MAX_PROMPT_CHARS + 1))["ok"])
        self.assertFalse(bridge.run_prime_agent("task", binary=Path(self.temp.name) / "missing")["ok"])

    def test_failures_are_bounded_and_reported(self):
        self.assertIn("timed out", self.run_task("timeout", timeout=0.05)["error"])
        self.assertIn("limit", self.run_task("flood")["error"])
        self.assertIn("invalid", self.run_task("bad")["error"])
        self.assertIn("rejected", self.run_task("rejected")["error"])

    def test_timeout_also_covers_a_cli_that_does_not_read_the_task(self):
        self.binary.write_text("#!" + sys.executable + "\nimport time\ntime.sleep(5)\n")
        result = self.run_task("💠" * bridge.MAX_PROMPT_CHARS, timeout=0.05)
        self.assertIn("timed out", result["error"])

    def test_handler_gate_and_limits(self):
        with patch.object(mark_tools, "_is_host_control_allowed", return_value=False), \
             patch.object(bridge, "run_prime_agent") as run:
            result = json.loads(mark_tools._tool_prime_agent("task"))
            self.assertFalse(result["ok"])
            run.assert_not_called()
        with patch.object(mark_tools, "_is_host_control_allowed", return_value=True), \
             patch.object(bridge, "run_prime_agent", return_value={"ok": True, "text": "done"}) as run:
            result = json.loads(mark_tools._tool_prime_agent("task", self.temp.name))
            run.assert_called_once_with("task", workspace=self.temp.name)
            self.assertEqual(result["limits"], {"taskChars": 16000, "answerChars": 32000,
                                                  "rpcBytes": 262144, "timeoutSeconds": 70})
            self.assertIn("unsandboxed", result["runtime"])
            self.assertIn("no saved session", result["runtime"])


if __name__ == "__main__":
    unittest.main()
