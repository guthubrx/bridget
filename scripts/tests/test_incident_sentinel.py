#!/usr/bin/env python3
"""Tests unitaires pour scripts/incident-sentinel.py (base SQLite isolee)."""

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
            con.execute(
                "INSERT INTO specialists VALUES (?, ?, 1)",
                (
                    "uuid-disabled",
                    json.dumps(
                        {
                            "enabled": False,
                            "scope": {"projects": ["bridget"], "transversal": True},
                            "mandate": "Maintenance de Bridget.",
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

            # Ajout d'un second mainteneur actif : doit refuser par ambiguite.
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

    def test_detects_refusals_prepare_and_ignores_busy_recipient_dispatching(self):
        now = 1_800_000_000
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "bridget.db"
            state = Path(tmp) / "state.json"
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
            # 2 refus repetes dans la fenetre
            for idx in (1, 2):
                con.execute(
                    "INSERT INTO native_delegation_refusals VALUES (?, ?, ?, ?, ?)",
                    (f"owner-{idx}", f"req-{idx}", b"{}", "project_mapping_unknown", now - 60 * idx),
                )
            # 1 echec de preparation avant demarrage en etat failed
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
            # 1 livraison en dispatching > 20 min vers un agent BUSY (ne doit PAS alerter)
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
            # 1 livraison en dispatching > 20 min vers un agent CONNECTED (DOIT alerter)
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
            # 1 livraison ancienne (> 24 h) vers un agent inconnu/arrete (ne doit PAS alerter)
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

            with mock.patch.object(
                sentinel,
                "send_alert",
                return_value={"ok": True, "returncode": 0, "intent": "information"},
            ) as mocked_send:
                rep1 = sentinel.run_sentinel(
                    db_path=db,
                    state_path=state,
                    bridget_bin="/nonexistent/bridget",
                    now=now,
                    disk_paths=[],
                    send=True,
                )
            kinds = sorted(item["kind"] for item in rep1["fresh"])
            self.assertEqual(
                kinds,
                ["repeated_admission_refusal", "stuck_dispatching", "workspace_prepare_failed"],
            )
            stuck = [i for i in rep1["fresh"] if i["kind"] == "stuck_dispatching"][0]
            self.assertEqual(stuck["recipient_agent"], "agent-idle")
            self.assertEqual(rep1["planned_intent"], "information")
            self.assertEqual(mocked_send.call_count, 1)

            # Second passage dans la fenetre de cooldown : 0 nouvel envoi !
            with mock.patch.object(sentinel, "send_alert") as mocked_send2:
                rep2 = sentinel.run_sentinel(
                    db_path=db,
                    state_path=state,
                    bridget_bin="/nonexistent/bridget",
                    now=now + 300,
                    disk_paths=[],
                    send=True,
                )
            self.assertEqual(rep2["fresh_count"], 0)
            self.assertEqual(rep2["suppressed_count"], 3)
            self.assertEqual(mocked_send2.call_count, 0)

    def test_stuck_queued_prepare_failure_escalates_to_queue_intent(self):
        now = 1_800_000_000
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "bridget.db"
            state = Path(tmp) / "state.json"
            con = create_fixture_db(db)
            con.execute(
                "INSERT INTO native_delegations VALUES (?, ?, ?, ?, ?, ?)",
                (
                    "task-queued-bad",
                    "inst-1",
                    "req-queued-bad",
                    b"{}",
                    json.dumps(
                        {
                            "state": "queued",
                            "error": "remote_start_failed:remote_commit_view_prepare:workspace_prepare_failed:cause=link_outside_view",
                            "updated_at": now - 60,
                        }
                    ),
                    "5e570b60127b",
                ),
            )
            con.commit()
            con.close()

            rep = sentinel.run_sentinel(
                db_path=db,
                state_path=state,
                bridget_bin="/nonexistent/bridget",
                now=now,
                disk_paths=[],
                send=False,
            )
            self.assertEqual(rep["fresh_count"], 1)
            self.assertEqual(rep["fresh"][0]["severity"], "urgent")
            self.assertEqual(rep["planned_intent"], "queue")


if __name__ == "__main__":
    unittest.main()
