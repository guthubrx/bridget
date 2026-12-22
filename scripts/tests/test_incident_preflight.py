#!/usr/bin/env python3
"""Tests unitaires pour scripts/incident-preflight.py avec registre partage incidents.db."""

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

REG_PATH = Path(__file__).resolve().parent.parent / "incident-registry.py"
SPEC_R = importlib.util.spec_from_file_location("incident_registry_pf_t", REG_PATH)
assert SPEC_R and SPEC_R.loader
reg = importlib.util.module_from_spec(SPEC_R)
SPEC_R.loader.exec_module(reg)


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

    def test_shared_registry_recommends_queue_once_and_suppresses_when_claimed(self):
        now = 1_800_000_000
        with tempfile.TemporaryDirectory() as tmp:
            inc_db = Path(tmp) / "incidents.db"
            r1 = preflight.evaluate_incident(
                project="/Users/moi/Nextcloud/10.Scripts/75.roadmap",
                code="project_mapping_unknown",
                action="bridget_delegate_graph",
                summary="Refus avec token Bearer abcdef1234567890 et ghp_1234567890abcdef1234",
                build_id="5e570b60127b",
                blocking=False,
                reporter="roadmappeur",
                request_id="req-01",
                incidents_db=inc_db,
                now=now,
            )
            self.assertEqual(r1["verdict"], "send")
            self.assertEqual(r1["recommended_intent"], "queue")
            self.assertTrue(str(r1["incident_id"]).startswith("inc-"))
            self.assertNotIn("abcdef1234567890", r1["report_body"])
            self.assertNotIn("ghp_1234567890abcdef1234", r1["report_body"])
            self.assertIn("[REDACTED]", r1["report_body"])

            # Le mainteneur prend l'incident en charge -> le second agent obtient already_handled (0 spam)
            con = reg.connect_db(inc_db)
            reg.claim_incident(con, r1["incident_id"], "mainteneur-bridget", now=now + 30)
            con.close()

            r2 = preflight.evaluate_incident(
                project="/Users/moi/Nextcloud/10.Scripts/73.parix",
                code="project_mapping_unknown",
                action="bridget_delegate_graph",
                summary="Second agent touche",
                build_id="5e570b60127b",
                reporter="agent-parix",
                incidents_db=inc_db,
                now=now + 60,
            )
            self.assertEqual(r2["verdict"], "already_handled")
            self.assertEqual(r2["incident_status"], "in_progress")
            self.assertEqual(r2["occurrences"], 2)


    def test_filters_transient_reconnect_when_recovered(self):
        with tempfile.TemporaryDirectory() as tmp:
            res = preflight.evaluate_incident(
                project="/Users/moi/Nextcloud/10.Scripts/73.parix",
                code="permission_attestation_unavailable:origin_binding_unavailable",
                action="bridget_auto_delegate",
                summary="Refus transitoire recupere 45 s plus tard",
                build_id="cc3ec0e8f1a9",
                recovered=True,
                cache_path=Path(tmp) / "cache.json",
                now=1_800_000_000,
            )
            self.assertEqual(res["verdict"], "false_positive")
            self.assertEqual(res["reason"], "transient_reconnect_recovered")
            res2 = preflight.evaluate_incident(
                project="/Users/moi/Nextcloud/10.Scripts/73.parix",
                code="t3_session_unavailable: binding_transport_unavailable",
                action="bridget_thread",
                summary="Coupure breve pendant deploiement puis acquittement OK",
                build_id="ddefd2d7e58d",
                recovered=True,
                cache_path=Path(tmp) / "cache.json",
                now=1_800_000_000,
            )
            self.assertEqual(res2["verdict"], "false_positive")
            self.assertEqual(res2["reason"], "transient_reconnect_recovered")
            res_unrec = preflight.evaluate_incident(
                project="/Users/moi/Nextcloud/10.Scripts/73.parix",
                code="t3_session_unavailable: binding_transport_unavailable",
                action="bridget_thread",
                summary="Coupure persistante",
                build_id="ddefd2d7e58d",
                recovered=False,
                cache_path=Path(tmp) / "cache.json",
                now=1_800_000_000,
            )
            self.assertEqual(res_unrec["verdict"], "send")

    def test_short_code_with_link_delay_is_filtered_only_when_recovered(self):
        """inc-20261222-a38306fd : code court, cause écrite dans le fait observé."""
        delay = "binding_transport_unavailable : délai dépassé (binding_read_timeout), lecture rétablie"
        short = "t3_session_unavailable"
        for code, summary, options, expected in (
            (short, delay, {"recovered": True}, "false_positive"),
            (short + ":binding_read_timeout", "rétabli", {"recovered": True}, "false_positive"),
            (short, delay, {}, "send"),
            (short, "cause inconnue, rétabli", {"recovered": True}, "send"),
            (short, delay + " puis credential_mismatch", {"recovered": True}, "send"),
            (short + ":credential_mismatch", "rétabli", {"recovered": True}, "send"),
            (short, delay, {"recovered": True, "blocking": True}, "send"),
            (short, delay, {"recovered": True, "unexpected": True}, "send"),
        ):
            with tempfile.TemporaryDirectory() as tmp, self.subTest(code=code, summary=summary, options=options):
                res = preflight.evaluate_incident(
                    project="parix",
                    code=code,
                    action="bridget_thread",
                    summary=summary,
                    build_id="13bbeee1c777",
                    cache_path=Path(tmp) / "cache.json",
                    now=1_800_000_000,
                    **options,
                )
                self.assertEqual(res["verdict"], expected)

    def test_filters_async_view_conservation_closure_when_recovered(self):
        with tempfile.TemporaryDirectory() as tmp:
            res = preflight.evaluate_incident(
                project="/Volumes/8TB2/50-repos-archives/11.Repositories/revue",
                code="view_conservation_unconfirmed",
                action="bridget_task_status",
                summary="Cloture en cours juste apres ack puis cleanup_done=true",
                build_id="cc3ec0e8f1a9",
                recovered=True,
                cache_path=Path(tmp) / "cache.json",
                now=1_800_000_000,
            )
            self.assertEqual(res["verdict"], "false_positive")
            self.assertEqual(res["reason"], "async_closure_completed")


if __name__ == "__main__":
    unittest.main()
