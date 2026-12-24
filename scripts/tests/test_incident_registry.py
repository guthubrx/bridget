#!/usr/bin/env python3
"""Tests unitaires pour scripts/incident-registry.py (machine a etats, bail, coupe-circuits, session_host)."""

from __future__ import annotations

import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

SCRIPT_PATH = Path(__file__).resolve().parent.parent / "incident-registry.py"
SPEC = importlib.util.spec_from_file_location("incident_registry", SCRIPT_PATH)
assert SPEC and SPEC.loader
reg = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(reg)


class IncidentRegistryTests(unittest.TestCase):
    def test_five_reports_trigger_single_wake_and_claim_blocks_spam(self):
        now = 1_800_000_000
        with tempfile.TemporaryDirectory() as tmp:
            con = reg.connect_db(Path(tmp) / "incidents.db")
            try:
                r1 = reg.report_incident(
                    con,
                    signature="refusal:project_mapping_unknown",
                    build_id="build-a",
                    title="Mapping inconnu",
                    summary="Premier signalement",
                    severity="blocking",
                    reporter="agent-1",
                    references=["req-1"],
                    now=now,
                )
                self.assertTrue(r1["should_wake"])
                inc_id = r1["incident"]["incident_id"]
                reg.mark_woken(con, inc_id, now=now)

                # 4 autres signalements sur le meme (signature, build_id) -> 0 reveil supplementaire
                for idx in range(2, 6):
                    rx = reg.report_incident(
                        con,
                        signature="refusal:project_mapping_unknown",
                        build_id="build-a",
                        title="Mapping inconnu",
                        summary=f"Signalement {idx}",
                        reporter=f"agent-{idx}",
                        references=[f"req-{idx}"],
                        now=now + idx * 10,
                    )
                    self.assertFalse(rx["should_wake"])
                    self.assertEqual(rx["incident"]["occurrences"], idx)

                # Le mainteneur prend l'incident en charge (bail 2 h)
                claimed = reg.claim_incident(con, inc_id, "mainteneur-bridget", lease_secs=7200, now=now + 60)
                self.assertEqual(claimed["status"], "in_progress")

                # Pendant le bail : zero reveil
                r_mid = reg.report_incident(
                    con,
                    signature="refusal:project_mapping_unknown",
                    build_id="build-a",
                    title="Mapping inconnu",
                    summary="Pendant intervention",
                    reporter="agent-6",
                    now=now + 3600,
                )
                self.assertFalse(r_mid["should_wake"])
                self.assertEqual(r_mid["reason"], "already_in_progress")

                # Apres expiration du bail -> 1 seule relance autorisee
                r_exp1 = reg.report_incident(
                    con,
                    signature="refusal:project_mapping_unknown",
                    build_id="build-a",
                    title="Mapping inconnu",
                    summary="Apres expiration bail 1",
                    now=now + 7300,
                )
                self.assertTrue(r_exp1["should_wake"])
                self.assertEqual(r_exp1["action"], "lease_expired_reopened")

                # Seconde prise en charge + seconde expiration -> coupe-circuit + escalade humaine
                reg.claim_incident(con, inc_id, "mainteneur-bridget", lease_secs=7200, now=now + 7310)
                r_exp2 = reg.report_incident(
                    con,
                    signature="refusal:project_mapping_unknown",
                    build_id="build-a",
                    title="Mapping inconnu",
                    summary="Apres expiration bail 2",
                    now=now + 14600,
                )
                self.assertFalse(r_exp2["should_wake"])
                self.assertEqual(r_exp2["action"], "escalated_human")
                self.assertTrue(r_exp2["incident"]["escalated_human"])
            finally:
                con.close()

    def test_fixed_on_main_resolve_deployed_and_regression_detection(self):
        now = 1_800_000_000
        with tempfile.TemporaryDirectory() as tmp:
            con = reg.connect_db(Path(tmp) / "incidents.db")
            try:
                r1 = reg.report_incident(
                    con,
                    signature="prepare:exfat_exec",
                    build_id="build-1",
                    title="ExFAT",
                    summary="Echec bit exec",
                    reporter="agent-revue",
                    now=now,
                )
                inc_id = r1["incident"]["incident_id"]
                reg.mark_fixed_on_main(con, inc_id, "c0def528", note="fix sur main", now=now + 100)

                # Sur l'ancien build-1 : silence total
                r_old = reg.report_incident(
                    con,
                    signature="prepare:exfat_exec",
                    build_id="build-1",
                    title="ExFAT",
                    summary="Encore vu avant deploiement",
                    reporter="agent-2",
                    now=now + 200,
                )
                self.assertFalse(r_old["should_wake"])
                self.assertEqual(r_old["reason"], "already_fixed_on_main")

                # La fumée de l'ancienne version ne suffit pas à clore l'incident.
                with patch.object(reg, "build_contains_fix", return_value=False) as proof:
                    old_deployment = reg.resolve_deployed(con, "build-1", now=now + 250)
                proof.assert_called_once_with("build-1", "c0def528")
                self.assertEqual(old_deployment["resolved_count"], 0)
                self.assertEqual(old_deployment["reporters_to_notify"], [])
                self.assertEqual(reg.get_snapshot(con)["incidents"][0]["status"], "fixed_on_main")

                with patch.object(reg, "build_contains_fix", return_value=True) as proof:
                    deployed = reg.resolve_deployed(con, "build-2", now=now + 300)
                proof.assert_called_once_with("build-2", "c0def528")
                self.assertEqual(deployed["resolved_count"], 1)
                self.assertEqual(deployed["reporters_to_notify"], ["agent-revue", "agent-2"])

                # Si la meme signature reapparait sur build-2 -> regression + reveil !
                r_reg = reg.report_incident(
                    con,
                    signature="prepare:exfat_exec",
                    build_id="build-2",
                    title="ExFAT",
                    summary="Reapparu sur build-2",
                    reporter="agent-3",
                    now=now + 400,
                )
                self.assertTrue(r_reg["should_wake"])
                self.assertTrue(r_reg["incident"]["is_regression"])
                self.assertEqual(r_reg["reason"], "regression_opened")
            finally:
                con.close()

    def test_autostart_budget_pause_self_recursion_and_session_host_lifecycle(self):
        now = 1_800_000_000
        with tempfile.TemporaryDirectory() as tmp:
            con = reg.connect_db(Path(tmp) / "incidents.db")
            try:
                # Anti-recursion
                self.assertFalse(reg.can_autostart(con, signature="maintainer_autostart_failed", now=now)["allowed"])
                # Budget horaire : 2 autorises, le 3e bloque
                self.assertTrue(reg.can_autostart(con, now=now)["allowed"])
                reg.record_autostart(con, mode="session_host", now=now + 10)
                reg.record_autostart(con, mode="headless", now=now + 20)
                g3 = reg.can_autostart(con, now=now + 30)
                self.assertFalse(g3["allowed"])
                self.assertEqual(g3["reason"], "hourly_budget_exceeded")
                # Apres 1 h : de nouveau autorise, sauf si mis en pause
                self.assertTrue(reg.can_autostart(con, now=now + 3700)["allowed"])
                reg.set_paused(con, True, reason="maintenance", now=now + 3705)
                self.assertFalse(reg.can_autostart(con, now=now + 3710)["allowed"])

                # Contrat session_host generique (heartbeat + TTL + open request)
                reg.host_heartbeat(
                    con,
                    host_id="ui-mac",
                    kind="interactive_ui",
                    machine_id="monordinateur",
                    projects=["bridget"],
                    ttl_secs=45,
                    now=now,
                )
                self.assertEqual(len(reg.list_live_hosts(con, project_id="bridget", now=now + 20)), 1)
                self.assertEqual(len(reg.list_live_hosts(con, project_id="bridget", now=now + 60)), 0)

                req = reg.create_open_request(
                    con,
                    host_id="ui-mac",
                    project_id="bridget",
                    cwd="/repo/bridget",
                    title="Incident test",
                    initial_prompt="Corriger",
                    ttl_secs=20,
                    now=now,
                )
                polled = reg.poll_open_requests(con, "ui-mac", now=now + 2)
                self.assertEqual(len(polled), 1)
                done = reg.complete_open_request(con, req["request_id"], accepted=True, session_ref="thread-42", now=now + 3)
                self.assertEqual(done["status"], "accepted")
                self.assertEqual(done["session_ref"], "thread-42")
            finally:
                con.close()

    def test_active_in_progress_lease_suppresses_duplicate_on_new_build(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "incidents.db"
            con = reg.connect_db(db)
            try:
                now = 1_796_627_000
                r1 = reg.report_incident(
                    con,
                    signature="disk:/:85",
                    build_id="68314eec8dae",
                    title="Pression disque / (85.0%)",
                    summary="85.0% utilise",
                    severity="blocking",
                    reporter="incident-sentinel",
                    now=now,
                )
                self.assertTrue(r1["should_wake"])
                inc_id = r1["incident"]["incident_id"]
                reg.claim_incident(con, inc_id, owner_agent="mainteneur-bridget", now=now + 60)

                # Deploiement d'un nouveau build pendant que le bail est encore actif : pas de doublon.
                r2 = reg.report_incident(
                    con,
                    signature="disk:/:85",
                    build_id="0d70cf326d24",
                    title="Pression disque / (86.1%)",
                    summary="86.1% utilise",
                    severity="blocking",
                    reporter="incident-sentinel",
                    now=now + 600,
                )
                self.assertFalse(r2["should_wake"])
                self.assertEqual(r2["action"], "suppressed_active_lease_prior_build")
                self.assertEqual(r2["incident"]["incident_id"], inc_id)
                self.assertEqual(r2["incident"]["occurrences"], 2)
                self.assertEqual(con.execute("SELECT COUNT(*) FROM incidents").fetchone()[0], 1)
            finally:
                con.close()

    def test_followed_disk_tier_stays_silent_a_week_across_builds_but_higher_tier_wakes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            con = reg.connect_db(Path(tmp) / "incidents.db")
            try:
                now = 1_797_979_700

                def report(signature: str, build: str, at: int) -> dict:
                    return reg.report_incident(
                        con, signature=signature, build_id=build, title="Pression", summary="86 %",
                        severity="blocking", reporter="incident-sentinel", now=at,
                    )

                for signature in ("disk:/:85", "refusal:autre"):
                    first = report(signature, "build-1", now)["incident"]["incident_id"]
                    reg.claim_incident(con, first, owner_agent="mainteneur-bridget", now=now)
                day = 24 * 3600
                self.assertFalse(report("disk:/:85", "build-2", now + 2 * day)["should_wake"])
                self.assertTrue(report("disk:/:90", "build-2", now + 2 * day)["should_wake"])
                # Les autres incidents gardent la règle du bail de deux heures.
                self.assertTrue(report("refusal:autre", "build-2", now + 2 * day)["should_wake"])
                self.assertTrue(report("disk:/:85", "build-3", now + 8 * day)["should_wake"])
            finally:
                con.close()

    def test_resolved_disk_tier_suppresses_false_regression_within_24h_but_wakes_on_higher_tier(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "incidents.db"
            con = reg.connect_db(db)
            try:
                now = 1_796_640_000
                r1 = reg.report_incident(
                    con,
                    signature="disk:/:90",
                    build_id="b70093ca3590",
                    title="Pression disque / (92.1%)",
                    summary="92.1% utilise",
                    severity="urgent",
                    reporter="incident-sentinel",
                    now=now,
                )
                self.assertTrue(r1["should_wake"])
                inc_id = r1["incident"]["incident_id"]
                reg.resolve_incident(
                    con,
                    inc_id,
                    resolved_build_id="457-fix",
                    note="Caches Bridget purges; 538 Gio occupes par parix-* signales a Francois",
                    now=now + 120,
                )

                # Nouveau build deploye 1 h plus tard avec le meme palier disk:/:90 : zero spam.
                r2 = reg.report_incident(
                    con,
                    signature="disk:/:90",
                    build_id="457-fix",
                    title="Pression disque / (91.6%)",
                    summary="91.6% utilise",
                    severity="urgent",
                    reporter="incident-sentinel",
                    now=now + 3600,
                )
                self.assertFalse(r2["should_wake"])
                self.assertEqual(r2["action"], "suppressed_host_disk_cooldown")

                # En revanche, si le disque franchit le palier 95 % (disk:/:95), reveil immediat !
                r3 = reg.report_incident(
                    con,
                    signature="disk:/:95",
                    build_id="457-fix",
                    title="Pression disque / (95.2%)",
                    summary="95.2% utilise",
                    severity="urgent",
                    reporter="incident-sentinel",
                    now=now + 3700,
                )
                self.assertTrue(r3["should_wake"])
                self.assertEqual(r3["action"], "opened")

                # Et apres 24 h sur disk:/:90, un rappel quotidien unique est de nouveau autorise.
                r4 = reg.report_incident(
                    con,
                    signature="disk:/:90",
                    build_id="458-next",
                    title="Pression disque / (91.8%)",
                    summary="91.8% utilise",
                    severity="urgent",
                    reporter="incident-sentinel",
                    now=now + 25 * 3600,
                )
                self.assertTrue(r4["should_wake"])
            finally:
                con.close()


if __name__ == "__main__":
    unittest.main()
