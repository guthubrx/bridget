#!/usr/bin/env python3
"""Tests unitaires pour scripts/incident-preflight.py."""

from __future__ import annotations

import importlib.util
from pathlib import Path
import tempfile
import unittest

SCRIPT_PATH = Path(__file__).resolve().parent.parent / "incident-preflight.py"
SPEC = importlib.util.spec_from_file_location("incident_preflight", SCRIPT_PATH)
assert SPEC and SPEC.loader
preflight = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(preflight)


class IncidentPreflightTests(unittest.TestCase):
    def test_filters_in_flight_when_recipient_is_busy(self):
        with tempfile.TemporaryDirectory() as tmp:
            res = preflight.evaluate_incident(
                project="/Users/moi/Nextcloud/10.Scripts/73.parix",
                code="delivery_in_flight",
                action="bridget_send",
                summary="Message encore en dispatching depuis 25 min",
                build_id="5e570b60127b",
                recipient_state="busy",
                in_flight_secs=1500,
                cache_path=Path(tmp) / "cache.json",
                now=1_800_000_000,
            )
            self.assertEqual(res["verdict"], "false_positive")
            self.assertEqual(res["reason"], "recipient_busy_in_turn")

    def test_filters_bare_client_queue_empty(self):
        with tempfile.TemporaryDirectory() as tmp:
            res = preflight.evaluate_incident(
                project="parix",
                code="queue_empty",
                action="bridget queue",
                summary="entries: [] depuis terminal",
                build_id="5e570b60127b",
                caller_kind="bare_client",
                cache_path=Path(tmp) / "cache.json",
                now=1_800_000_000,
            )
            self.assertEqual(res["verdict"], "false_positive")
            self.assertEqual(res["reason"], "bare_client_r5_filter")

    def test_deduplicates_by_code_and_build_id_and_redacts_secrets(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp) / "cache.json"
            r1 = preflight.evaluate_incident(
                project="/Users/moi/Nextcloud/10.Scripts/75.roadmap",
                code="project_mapping_unknown",
                action="bridget_delegate_graph",
                summary="Refus avec token Bearer abcdef1234567890 et ghp_1234567890abcdef1234",
                build_id="5e570b60127b",
                blocking=False,
                request_id="req-01",
                cache_path=cache,
                record=True,
                now=1_800_000_000,
            )
            self.assertEqual(r1["verdict"], "send")
            self.assertEqual(r1["recommended_intent"], "information")
            self.assertNotIn("abcdef1234567890", r1["report_body"])
            self.assertNotIn("ghp_1234567890abcdef1234", r1["report_body"])
            self.assertIn("[REDACTED]", r1["report_body"])

            # Meme code + meme build dans la fenetre -> doublon bloque
            r2 = preflight.evaluate_incident(
                project="/Users/moi/Nextcloud/10.Scripts/75.roadmap",
                code="project_mapping_unknown",
                action="bridget_delegate_graph",
                summary="Second essai",
                build_id="5e570b60127b",
                blocking=False,
                cache_path=cache,
                now=1_800_000_600,
            )
            self.assertEqual(r2["verdict"], "duplicate")

            # Nouveau build_id -> autorise un nouvel envoi, et blocking=True choisit queue
            r3 = preflight.evaluate_incident(
                project="/Users/moi/Nextcloud/10.Scripts/75.roadmap",
                code="project_mapping_unknown",
                action="bridget_delegate_graph",
                summary="Toujours present apres mise a jour",
                build_id="deadbeef9999",
                blocking=True,
                cache_path=cache,
                now=1_800_000_600,
            )
            self.assertEqual(r3["verdict"], "send")
            self.assertEqual(r3["recommended_intent"], "queue")


if __name__ == "__main__":
    unittest.main()
