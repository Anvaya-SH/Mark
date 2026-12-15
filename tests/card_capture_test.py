import json
import sys
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
import mark_api
from tools import mark_tools
from agent.tool_executor import _emit_tool_complete_and_risk


class CardCaptureTests(unittest.TestCase):
    def test_worker_tool_results_are_captured_per_turn(self):
        barrier = threading.Barrier(2)

        class FakeAgent:
            def __init__(self, **kwargs):
                self.start = kwargs["tool_start_callback"]
                self.complete = kwargs["tool_complete_callback"]

            def run_conversation(self, user_message, **kwargs):
                self.start("call-1", "mark_render_summary", {})
                with ThreadPoolExecutor(max_workers=1) as executor:
                    result = executor.submit(mark_tools._tool_render_summary, user_message, "Document body").result()
                barrier.wait(timeout=5)
                ref = SimpleNamespace(call_id="call-1", name="mark_render_summary", args={})
                agent = SimpleNamespace(tool_complete_callback=self.complete, tool_progress_callback=None)
                _emit_tool_complete_and_risk(agent, ref, result, None, False)
                return {"final_response": ""}

        def turn(title):
            events = []
            response = mark_api._try_run_mark_agent(
                prompt=title, history=[], project_path=None, system_prompt=None,
                model=None, allow_tools=True, on_tool=events.append,
            )
            return response, events

        with patch.object(mark_api, "_detect_provider_credentials", return_value={"hasLlmKey": True}), \
             patch.object(mark_api, "_ensure_wayland_env"), \
             patch("run_agent.AIAgent", FakeAgent):
            with ThreadPoolExecutor(max_workers=2) as executor:
                results = list(executor.map(turn, ["First", "Second"]))

        for expected_title, (response, events) in zip(["First", "Second"], results):
            self.assertEqual(response["presentation"]["kind"], "summary")
            self.assertEqual(response["presentation"]["title"], expected_title)
            self.assertEqual(response["presentation"]["markdown"], "Document body")
            self.assertEqual([(e["id"], e["tool"], e["status"]) for e in events], [
                ("call-1", "mark_render_summary", "running"),
                ("call-1", "mark_render_summary", "done"),
            ])

    def test_render_tools_include_card_in_result(self):
        result = json.loads(mark_tools._tool_render_table(
            title="Comparison", columns=["Name", "Value"], rows=[["A", "1"]]
        ))
        self.assertEqual(result["markCard"]["presentation"]["kind"], "table")
        self.assertEqual(result["markCard"]["presentation"]["table"]["rows"][0]["name"], "A")


if __name__ == "__main__":
    unittest.main()
