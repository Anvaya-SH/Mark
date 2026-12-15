import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from tools import mark_tools
from tools.registry import registry


class SaveMemoryToolTests(unittest.TestCase):
    def test_registered_tool_posts_to_mark_and_returns_confirmed_memory(self):
        with patch.object(mark_tools, "_node_api_request", return_value={"memory": {"id": "m1", "content": "User likes tea"}}) as request:
            result = json.loads(registry.dispatch("mark_save_memory", {"content": "  User likes tea  "}))
        request.assert_called_once_with("POST", "/api/memory", {"content": "User likes tea"}, timeout=8.0)
        self.assertTrue(result["ok"])
        self.assertEqual(result["memory"]["id"], "m1")

    def test_failure_empty_and_unconfirmed_responses_are_not_success(self):
        for response in ({"ok": False, "error": "unavailable"}, {"httpStatus": 400, "error": "Sensitive information cannot be saved"}, {}):
            with self.subTest(response=response), patch.object(mark_tools, "_node_api_request", return_value=response):
                result = json.loads(registry.dispatch("mark_save_memory", {"content": "User likes tea"}))
                self.assertFalse(result.get("ok", False))
        with patch.object(mark_tools, "_node_api_request") as request:
            result = json.loads(registry.dispatch("mark_save_memory", {"content": "  "}))
            self.assertFalse(result["ok"])
            request.assert_not_called()


if __name__ == "__main__":
    unittest.main()
