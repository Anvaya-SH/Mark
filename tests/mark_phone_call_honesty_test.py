import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from tools import mark_tools
from tools.registry import registry


class PhoneCallHonestyTests(unittest.TestCase):
    def test_unreachable_api_reports_queued_not_ringing_or_active(self):
        with patch.object(mark_tools, "_node_api_post", return_value=None) as post:
            raw = mark_tools._tool_phone_call(
                "Ada Lovelace",
                "Confirm the reservation",
                phone_number="+15551234567",
                require_approval=True,
            )
        post.assert_called_once_with(
            "/api/calls",
            {
                "targetName": "Ada Lovelace",
                "purpose": "Confirm the reservation",
                "phoneNumber": "+15551234567",
                "requireApproval": True,
            },
            timeout=8.0,
        )
        result = json.loads(raw)
        self.assertFalse(result["ok"])
        self.assertEqual(result["delivery"], "queued")
        self.assertEqual(result["error"], "Mark API unreachable; call was NOT placed.")
        self.assertEqual(
            result["call"],
            {
                "targetName": "Ada Lovelace",
                "purpose": "Confirm the reservation",
                "phoneNumber": "+15551234567",
                "status": "queued",
            },
        )
        # The fabricated live-call statuses must never leak into the
        # fallback payload (neither as values nor quoted substrings).
        self.assertNotIn("ringing", raw)
        self.assertNotIn('"active"', raw)

    def test_unreachable_api_without_approval_gate_is_still_queued(self):
        with patch.object(mark_tools, "_node_api_post", return_value=None):
            raw = mark_tools._tool_phone_call(
                "Grace Hopper",
                "Reschedule the meeting",
                phone_number=None,
                require_approval=False,
            )
        result = json.loads(raw)
        self.assertFalse(result["ok"])
        self.assertEqual(result["delivery"], "queued")
        self.assertEqual(result["call"]["status"], "queued")
        self.assertIsNone(result["call"]["phoneNumber"])
        self.assertNotIn("ringing", raw)
        self.assertNotIn('"active"', raw)

    def test_remote_response_passes_through_exactly(self):
        remote = {
            "ok": True,
            "call": {
                "id": "call-1",
                "targetName": "Ada Lovelace",
                "purpose": "Confirm the reservation",
                "phoneNumber": "+15551234567",
                "status": "ringing",
            },
        }
        with patch.object(mark_tools, "_node_api_post", return_value=remote) as post:
            raw = mark_tools._tool_phone_call(
                "Ada Lovelace",
                "Confirm the reservation",
                phone_number="+15551234567",
                require_approval=True,
            )
        post.assert_called_once()
        self.assertEqual(json.loads(raw), remote)

    def test_registry_dispatch_unreachable_api_is_honest(self):
        with patch.object(mark_tools, "_node_api_post", return_value=None):
            result = json.loads(
                registry.dispatch(
                    "mark_phone_call",
                    {
                        "target_name": "Ada Lovelace",
                        "purpose": "Confirm the reservation",
                        "phone_number": "+15551234567",
                    },
                )
            )
        self.assertFalse(result["ok"])
        self.assertEqual(result["delivery"], "queued")
        self.assertEqual(result["call"]["status"], "queued")
        self.assertNotIn("ringing", json.dumps(result))
        self.assertNotIn('"active"', json.dumps(result))


if __name__ == "__main__":
    unittest.main()
