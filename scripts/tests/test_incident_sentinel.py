#!/usr/bin/env python3
"""Tests unitaires pour scripts/incident-sentinel.py avec registre partage incidents.db."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest import mock

SCRIPT_PATH = Path(__file__).resolve().parent.parent / "incident-sentinel.py"
SPEC = importlib.util.spec_from_file_location("incident_sentinel", SCRIPT_PATH)
assert SPEC and SPEC.loader
sentinel = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(sentinel)


def create_fixture_db(db_path: Path) -> sqlite3.Connection:
    con = sqlite3.connect(db_path)
    con.executescript(
        """
        CREATE TABLE specialists (
            agent_id TEXT PRIMARY KEY,
            record_json TEXT NOT NULL,
            revision INTEGER NOT NULL
        );
        CREATE TABLE native_delegation_refusals (
            owner TEXT NOT NULL,
            request_id TEXT NOT NULL,
            canonical BLOB NOT NULL,
            code TEXT NOT NULL,
            refused_at INTEGER NOT NULL,
            PRIMARY KEY (owner, request_id)
        );
        CREATE TABLE native_delegations (
            task_id TEXT PRIMARY KEY,
            owner_instance TEXT NOT NULL,
            request_id TEXT NOT NULL,
            canonical BLOB NOT NULL,
            payload TEXT NOT NULL,
            bridget_build_id TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE idempotency_records (
            issuer_scope TEXT NOT NULL,
            operation_kind TEXT NOT NULL,
            idempotency_key TEXT NOT NULL,
            canonical_bytes BLOB NOT NULL,
            state TEXT NOT NULL,
            public_result_kind TEXT,
            public_result_category TEXT,
            public_result_reason TEXT,
            issued_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            PRIMARY KEY (issuer_scope, operation_kind, idempotency_key)
        );
        CREATE TABLE send_deliveries (
            queue_rank INTEGER PRIMARY KEY AUTOINCREMENT,
            delivery_id TEXT NOT NULL UNIQUE,
            issuer_scope TEXT NOT NULL,
            operation_kind TEXT NOT NULL,
            idempotency_key TEXT NOT NULL,
            recipient_instance_id TEXT NOT NULL,
            delivery_generation INTEGER NOT NULL,
            phase TEXT NOT NULL,
            expires_at INTEGER NOT NULL,
            message_bytes BLOB,
            recipient_agent TEXT NOT NULL,
            turn_gate INTEGER NOT NULL DEFAULT 0,
            acked_at INTEGER
        );
        CREATE TABLE agent_tracking (
            agent_id TEXT PRIMARY KEY,
            snapshot TEXT NOT NULL
        );
        """
    )
    return con


class IncidentSentinelTests(unittest.TestCase):
    def test_resolve_unique_maintainer_and_reject_ambiguity(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "bridget.db"
            con = create_fixture_db(db)
            con.execute(
                "INSERT INTO specialists VALUES (?, ?, 1)",
                (
                    "uuid-maint-1",
                    json.dumps(
                        {
                            "enabled": True,
                            "scope": {"projects": ["bridget"], "transversal": True},
                            "mandate": "Maintenance de Bridget pour tous les projets.",
                        }
                    ),
                ),
            )
            con.commit()
            con.close()

            ro = sentinel.connect_readonly(db)
            try:
                res = sentinel.find_bridget_maintainer(ro)
            finally:
                ro.close()
            self.assertEqual(res["status"], "ok")
            self.assertEqual(res["agent_id"], "uuid-maint-1")

            rw = sqlite3.connect(db)
            rw.execute(
                "INSERT INTO specialists VALUES (?, ?, 1)",
                (
                    "uuid-maint-2",
                    json.dumps(
                        {
                            "enabled": True,
                            "scope": {"projects": ["bridget"], "transversal": True},
                            "mandate": "Maintenance Bridget bis.",
                        }
                    ),
                ),
            )
            rw.commit()
            rw.close()

            ro2 = sentinel.connect_readonly(db)
            try:
                res2 = sentinel.find_bridget_maintainer(ro2)
            finally:
                ro2.close()
            self.assertEqual(res2["status"], "ambiguous")
            self.assertIsNone(res2["agent_id"])

    def test_detects_anomalies_wakes_once_via_queue_and_suppresses_duplicates(self):
        now = 1_800_000_000
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "bridget.db"
            inc_db = Path(tmp) / "incidents.db"
            con = create_fixture_db(db)
            con.execute(
                "INSERT INTO specialists VALUES (?, ?, 1)",
                (
                    "uuid-maint-1",
                    json.dumps(
                        {
                            "enabled": True,
                            "scope": {"projects": ["bridget"], "transversal": True},
                            "mandate": "Maintenance de Bridget pour tous les projets.",
                        }
                    ),
                ),
            )
            con.execute(
                "INSERT INTO agent_tracking VALUES ('uuid-maint-1', ?)",
                (json.dumps({"display_name": "Mainteneur", "state": "connected"}),),
            )
            for idx in (1, 2):
                con.execute(
                    "INSERT INTO native_delegation_refusals VALUES (?, ?, ?, ?, ?)",
                    (f"owner-{idx}", f"req-{idx}", b"{}", "project_mapping_unknown", now - 60 * idx),
                )
            con.execute(
                "INSERT INTO native_delegations VALUES (?, ?, ?, ?, ?, ?)",
                (
                    "task-prep-1",
                    "inst-1",
                    "req-prep-1",
                    b"{}",
                    json.dumps(
                        {
                            "state": "failed",
                            "error": "remote_start_failed:remote_commit_view_prepare:workspace_prepare_failed:cause=integrity_failed",
                            "updated_at": now - 120,
                        }
                    ),
                    "5e570b60127b",
                ),
            )
            # Agent busy : ignore
            con.execute(
                "INSERT INTO idempotency_records VALUES ('sc1', 'send', 'k-busy', ?, 'dispatching', NULL, NULL, NULL, ?, ?)",
                (b"x", now - 1800, now + 3600),
            )
            con.execute(
                "INSERT INTO send_deliveries (delivery_id, issuer_scope, operation_kind, idempotency_key, "
                "recipient_instance_id, delivery_generation, phase, expires_at, message_bytes, recipient_agent) "
                "VALUES ('del-busy', 'sc1', 'send', 'k-busy', 'ri1', 1, 'dispatching', ?, ?, 'agent-busy')",
                (now + 3600, b"{}"),
            )
            con.execute(
                "INSERT INTO agent_tracking VALUES ('agent-busy', ?)",
                (json.dumps({"display_name": "GTK", "state": "busy"}),),
            )
            # Agent connecte inactif : detecte
            con.execute(
                "INSERT INTO idempotency_records VALUES ('sc2', 'send', 'k-stuck', ?, 'dispatching', NULL, NULL, NULL, ?, ?)",
                (b"x", now - 1500, now + 3600),
            )
            con.execute(
                "INSERT INTO send_deliveries (delivery_id, issuer_scope, operation_kind, idempotency_key, "
                "recipient_instance_id, delivery_generation, phase, expires_at, message_bytes, recipient_agent) "
                "VALUES ('del-stuck', 'sc2', 'send', 'k-stuck', 'ri2', 1, 'dispatching', ?, ?, 'agent-idle')",
                (now + 3600, b"{}"),
            )
            con.execute(
                "INSERT INTO agent_tracking VALUES ('agent-idle', ?)",
                (json.dumps({"display_name": "AgentIdle", "state": "connected"}),),
            )
            # Reliquat ancien > 24 h : ignore
            con.execute(
                "INSERT INTO idempotency_records VALUES ('sc3', 'send', 'k-old-dead', ?, 'dispatching', NULL, NULL, NULL, ?, ?)",
                (b"x", now - 5 * 86400, now + 3600),
            )
            con.execute(
                "INSERT INTO send_deliveries (delivery_id, issuer_scope, operation_kind, idempotency_key, "
                "recipient_instance_id, delivery_generation, phase, expires_at, message_bytes, recipient_agent) "
                "VALUES ('del-old', 'sc3', 'send', 'k-old-dead', 'ri3', 1, 'dispatching', ?, ?, 'agent-gone')",
                (now + 3600, b"{}"),
            )
            con.commit()
            con.close()

            with mock.patch("subprocess.run") as mocked_run:
                mocked_run.return_value = mock.Mock(returncode=0, stdout="ok", stderr="")
                rep1 = sentinel.run_sentinel(
                    db_path=db,
                    incidents_db_path=inc_db,
                    bridget_bin="/fake/bridget",
                    now=now,
                    disk_paths=[],
                    send=True,
                )
            self.assertEqual(rep1["wake_count"], 3)
            self.assertEqual(rep1["wake_result"]["mode"], "direct_queue")
            self.assertTrue(rep1["wake_result"]["ok"])

            # Second passage immediat : 0 nouveau reveil (deja marques woken)
            rep2 = sentinel.run_sentinel(
                db_path=db,
                incidents_db_path=inc_db,
                bridget_bin="/fake/bridget",
                now=now + 300,
                disk_paths=[],
                send=True,
            )
            self.assertEqual(rep2["wake_count"], 0)
            self.assertEqual(rep2["suppressed_count"], 3)

    def test_native_result_uses_completed_at_not_task_created_at(self) -> None:
        now = 1_796_397_100
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "bridget.db"
            con = create_fixture_db(db)
            con.row_factory = sqlite3.Row
            # Tache longue creee il y a 18 min, terminee il y a 27 s : PAS bloquee
            con.execute(
                "INSERT INTO native_delegations VALUES (?, ?, ?, ?, ?, ?)",
                (
                    "1d95ac8d-2839-4254-ba7f-d746cc161bf2",
                    "inst-1",
                    "req-long",
                    b"{}",
                    json.dumps(
                        {
                            "state": "result_available",
                            "created_at": now - 1126,
                            "completed_at": now - 27,
                            "updated_at": now - 27,
                        }
                    ),
                    "c46498a6cdcc",
                ),
            )
            con.execute(
                "INSERT INTO idempotency_records VALUES ('sc', 'send', ?, ?, 'dispatching', NULL, NULL, NULL, ?, ?)",
                ("native-result-1d95ac8d-2839-4254-ba7f-d746cc161bf2", b"x", now - 1126, now + 3600),
            )
            con.execute(
                "INSERT INTO send_deliveries (delivery_id, issuer_scope, operation_kind, idempotency_key, "
                "recipient_instance_id, delivery_generation, phase, expires_at, message_bytes, recipient_agent) "
                "VALUES ('del-fresh-result', 'sc', 'send', ?, 'ri1', 1, 'dispatching', ?, ?, 'agent-idle')",
                ("native-result-1d95ac8d-2839-4254-ba7f-d746cc161bf2", now + 3600, b"{}"),
            )
            con.execute(
                "INSERT INTO agent_tracking VALUES ('agent-idle', ?)",
                (json.dumps({"display_name": "Sentinelles 3D", "state": "connected"}),),
            )
            con.commit()
            self.assertEqual(sentinel.detect_stuck_dispatching(con, now=now), [])

            # Meme tache si toujours en dispatching 16 min APRES completed_at : bien detectee
            anomalies = sentinel.detect_stuck_dispatching(con, now=now + 950)
            self.assertEqual(len(anomalies), 1)
            self.assertEqual(anomalies[0]["key"], "stuck_dispatching:agent-idle")
            con.close()


if __name__ == "__main__":
    unittest.main()
