import os
import unittest
from unittest.mock import patch

import page_watcher


class TestPageWatcher(unittest.TestCase):
    def test_blocks_private_and_local_urls(self):
        for bad in [
            "http://127.0.0.1:3000/",
            "http://localhost:8080/",
            "http://169.254.169.254/latest/meta-data",
            "ftp://example.com/file",
        ]:
            with self.assertRaises(ValueError):
                page_watcher.validate_safe_external_url(bad)

    def test_line_diff_and_change_notification(self):
        watcher = {
            "id": "w-1",
            "name": "Admission Portal",
            "url": "https://example.com/admissions",
            "selector": "#notice",
            "interval_minutes": 30,
            "enabled": True,
            "ignore_whitespace": True,
            "last_text": "Spring 2026 Closed",
            "last_hash": page_watcher.hash_text("Spring 2026 Closed"),
            "last_checked_at": "2026-12-14 08:00 UTC",
            "last_changed_at": None,
            "last_status": "ok",
            "change_count": 0,
            "has_unread_change": False,
            "history": [],
        }

        with patch.object(page_watcher, "send_ntfy_notification", return_value=True) as mock_ntfy:
            updated, changed = page_watcher.evaluate_watcher_text(
                watcher,
                "Spring 2026 Open Now!",
                1,
                "2026-12-14 08:30 UTC",
            )

        self.assertTrue(changed)
        self.assertEqual(updated["last_status"], "changed")
        self.assertEqual(updated["change_count"], 1)
        self.assertTrue(updated["has_unread_change"])
        self.assertEqual(updated["history"][0]["removed_lines"], ["Spring 2026 Closed"])
        self.assertEqual(updated["history"][0]["added_lines"], ["Spring 2026 Open Now!"])
        self.assertTrue(updated["history"][0]["notified"])
        mock_ntfy.assert_called_once()
        self.assertIn("Admission Portal", mock_ntfy.call_args.kwargs["title"])
        self.assertIn("Spring 2026 Open Now!", mock_ntfy.call_args.kwargs["body"])

    def test_unchanged_text_does_not_notify(self):
        watcher = {
            "id": "w-2",
            "name": "Status Box",
            "url": "https://example.com/status",
            "selector": ".status",
            "last_text": "Operational",
            "last_hash": page_watcher.hash_text("Operational"),
            "history": [],
        }

        with patch.object(page_watcher, "send_ntfy_notification") as mock_ntfy:
            updated, changed = page_watcher.evaluate_watcher_text(
                watcher,
                "Operational",
                1,
                "2026-12-14 09:00 UTC",
            )

        self.assertFalse(changed)
        self.assertEqual(updated["last_status"], "ok")
        mock_ntfy.assert_not_called()


if __name__ == "__main__":
    unittest.main()
