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


def create_fixture_db(db_path: Path | str) -> sqlite3.Connection:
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
    def test_managed_362_old_is_not_orphan_without_exact_closed_mission(self):
        con = create_fixture_db(":memory:")
        con.row_factory = sqlite3.Row
        self.addCleanup(con.close)
        con.executescript("""
            CREATE TABLE supervisor_identity (singleton INTEGER PRIMARY KEY, issuer_scope TEXT UNIQUE);
            INSERT INTO supervisor_identity VALUES (1,'scope');
            CREATE TABLE spawn_commands (issuer_scope TEXT,operation_kind TEXT,command_id TEXT,
                name TEXT,instance_id TEXT,generation INTEGER,state TEXT,issue_kind TEXT,deadline_at INTEGER);
            INSERT INTO spawn_commands VALUES ('scope','spawn','cmd','child','instance',7,'connected','connected',350);
            CREATE TABLE agent_links (parent_instance_id TEXT,child_instance_id TEXT,role TEXT,
                delegation_id TEXT,state TEXT,closed_at INTEGER);
            INSERT INTO agent_links VALUES ('parent','instance','native_delegate','task','closed',2000);
        """)
        ownership = dict(parent_instance_id="parent", delegation_id="task", role="native_delegate")
        order = dict(command_id="cmd", ownership=ownership, requested_name="child", issued_at=50, deadline_at=350)
        con.execute("INSERT INTO idempotency_records VALUES ('scope','spawn','cmd',?,'terminal','accepted',NULL,NULL,50,40000)",
                    (json.dumps(order).encode(),))
        task = dict(task_id="task", owner="owner", owner_instance="parent", origin_owner_instance="parent", child="child",
                    child_instance="instance", state="failed", cleanup_done=True, completed_at=1900,
                    mission_deadline_at=1800, started_at=200, round=1, result="contenu privé")
        con.execute("INSERT INTO native_delegations VALUES ('task','parent','key',x'00',?,'')",
                    (json.dumps(task),))
        marker = dict(command_id="cmd", instance_id="instance", generation=7, pgid=128,
                      birth=4700, age_secs=29900, observed_at=30000)
        con.execute("PRAGMA query_only=ON")
        with mock.patch("os.kill", side_effect=AssertionError), mock.patch("subprocess.run", side_effect=AssertionError):
            def check(*items, machine=None):
                return sentinel.closed_command_reports(con, items, 30000, machine)
            self.assertEqual(len(check(marker, marker)), 1)
            for conflict in (dict(pgid=129), dict(birth=4701), dict(generation=8), dict(instance_id="other")):
                with self.subTest(conflict=conflict):
                    other = dict(marker, **conflict)
                    self.assertEqual(check(marker, other, marker), [])
                    self.assertEqual(check(other, marker), [])
            self.assertNotIn("privé", json.dumps(check(marker), ensure_ascii=False))
            self.assertEqual(check(marker, machine="ailleurs"), [])
            for fields in (dict(generation=8), dict(instance_id="other"), dict(age_secs=21600),
                           dict(observed_at=29900), dict(observed_at=30001), dict(pgid=1),
                           dict(command_id="autre"), dict(generation=True), dict(age_secs=29990), dict(age_secs=29000)):
                with self.subTest(fields=fields):
                    self.assertEqual(check(dict(marker, **fields)), [])
            con.execute("PRAGMA query_only=OFF")
            for patch in (dict(cleanup_done=False), dict(state="running"), dict(child="autre"),
                          dict(owner_instance="new"), dict(idle_deadline_at=40000),
                          dict(mission_deadline_at=40000), dict(mission_deadline_at=None), dict(completed_at=None), dict(completed_at=True),
                          dict(idle_deadline_at=False), dict(started_at=2300), dict(owner=" "),
                          dict(started_at=0), dict(mission_deadline_at=-1), dict(origin_owner_instance="wrong")):
                con.execute("UPDATE native_delegations SET payload=?", (json.dumps(dict(task, **patch)),))
                with self.subTest(patch=patch):
                    self.assertEqual(check(marker), [], patch)
            task["remote_placement"] = {"machine_id":"site", "worker_id":"worker", "project_id":"parix",
                                        "mapping_revision":1, "provisioning_revision":2}
            con.execute("UPDATE native_delegations SET payload=?", (json.dumps(task),))
            self.assertEqual(check(marker), [])
            self.assertEqual(check(marker, machine="autre"), [])
            self.assertEqual(check(marker, machine="site"), [])
            order["remote_placement"] = task["remote_placement"]
            for altered in (dict(order, command_id="another"), dict(order, ownership=None),
                            dict(order, requested_name="other"), dict(order, issued_at=51), dict(order, deadline_at=351),
                            dict(order, remote_placement=dict(task["remote_placement"], mapping_revision=True)),
                            dict(order, ownership=dict(ownership, role="service")),
                            dict(order, remote_placement=dict(task["remote_placement"], worker_id="other")),
                            dict(order, remote_placement=dict(task["remote_placement"], mapping_revision=2))):
                con.execute("UPDATE idempotency_records SET canonical_bytes=?", (json.dumps(altered).encode(),))
                with self.subTest(altered=altered):
                    self.assertEqual(check(marker, machine="site"), [], altered)
            con.execute("UPDATE idempotency_records SET canonical_bytes=?", (json.dumps(order).encode(),))
            self.assertEqual(len(check(marker, machine="site")), 1)
            for sql in ("UPDATE spawn_commands SET issue_kind='failed'", "UPDATE spawn_commands SET deadline_at=51",
                        "UPDATE idempotency_records SET issued_at=49",
                        "UPDATE idempotency_records SET canonical_bytes=x'ff'", "DELETE FROM idempotency_records",
                        "UPDATE idempotency_records SET state='dispatching'", "UPDATE agent_links SET closed_at=1",
                        "UPDATE agent_links SET parent_instance_id=NULL", "UPDATE agent_links SET state='open'", "UPDATE agent_links SET role='service'",
                        "UPDATE agent_links SET parent_instance_id='other'", "DELETE FROM spawn_commands",
                        "INSERT INTO spawn_commands SELECT * FROM spawn_commands"):
                con.execute("SAVEPOINT partial")
                con.execute(sql)
                with self.subTest(sql=sql):
                    self.assertEqual(check(marker, machine="site"), [], sql)
                con.execute("ROLLBACK TO partial")
                con.execute("RELEASE partial")

    def test_managed_362_probe_uses_private_marker_and_live_birth_only(self):
        import os
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            marker = dict(command_id="cmd", instance_id="instance", generation=7, pgid=128, birth=4700)
            path = root / "child.json"
            path.write_text(json.dumps(marker))
            path.chmod(0o600)
            (root / "alias.json").symlink_to(path)
            (root / "other.json").write_text("illisible")
            os.mkfifo(root / "pipe.json")
            with mock.patch.object(sentinel, "_managed_age", return_value=29900) as read:
                self.assertEqual(sentinel.managed_observations(root, 30000),
                                 [dict(marker, age_secs=29900, observed_at=30000)])
                read.assert_called_once_with(128, 4700)
                path.chmod(0o644)
                self.assertEqual(sentinel.managed_observations(root, 30000), [])
                path.chmod(0o600)
                read.return_value = None
                self.assertEqual(sentinel.managed_observations(root, 30000), [])

    def test_managed_362_linux_age_rejects_recycled_group_zombie_and_other_users(self):
        import os
        with (mock.patch.object(sentinel.sys, "platform", "linux"),
              mock.patch.object(sentinel.time, "CLOCK_BOOTTIME", 7, create=True),
              mock.patch.object(sentinel.time, "clock_gettime", return_value=30000),
              mock.patch.object(sentinel.os, "sysconf", return_value=100),
              mock.patch.object(Path, "stat") as info,
              mock.patch.object(Path, "read_bytes", autospec=True) as stat):
            info.return_value.st_uid = os.getuid()
            stat.return_value = b"128 (nom ) avec espaces) S 1 128 " + b"0 " * 16 + b"10000"
            self.assertEqual(sentinel._managed_age(128, 10000), 29900)
            stat.assert_called_once_with(Path("/proc/128/stat"))
            self.assertIsNone(sentinel._managed_age(128, 10001))
            self.assertIsNone(sentinel._managed_age(129, 10000))
            stat.return_value = stat.return_value.replace(b") S ", b") Z ")
            self.assertIsNone(sentinel._managed_age(128, 10000))
            info.return_value.st_uid += 1
            stat.reset_mock()
            self.assertIsNone(sentinel._managed_age(128, 10000))
            stat.assert_not_called()

    def test_managed_362_macos_identity_group_and_birth_are_required(self):
        import os
        import struct
        uid = os.getuid()
        fields = {1: 2, 3: 128, 5: uid, 7: uid, 13: 128, 18: 100, 19: 456789}

        def sample(changes):
            values = dict(fields)
            values.update(changes)
            return struct.pack("=12I48x6I2Q", *(values.get(i, 0) for i in range(20)))

        with mock.patch.object(sentinel.sys, "platform", "darwin"), mock.patch.object(
                sentinel, "_mac_process_info") as info, mock.patch.object(
                sentinel.time, "time_ns", return_value=30000_000_000_000):
            info.return_value = sample({})
            self.assertEqual(sentinel._managed_age(128, 100456789), 29899)
            self.assertIsNone(sentinel._managed_age(128, 100456788))
            for change in ({1: 1}, {1: 5}, {3: 129}, {5: uid+1}, {7: uid+1}, {13: 129}, {18: 99}, {19: 456788}):
                info.return_value = sample(change)
                self.assertIsNone(sentinel._managed_age(128, 100456789), change)
            for raw in (None, b"", sample({})[:-1], sample({})+b"x"):
                info.return_value = raw
                self.assertIsNone(sentinel._managed_age(128, 100456789))

    def test_managed_362_kernel_reads_own_test_process(self):
        import os
        import struct
        if sentinel.sys.platform == "linux":
            fields = Path("/proc/self/stat").read_bytes().rsplit(b")", 1)[-1].split()
            self.assertEqual(int(fields[2]), os.getpgrp())
            self.assertIsNone(sentinel._managed_age(os.getpid(), int(fields[19])+1))
            return
        self.assertEqual(sentinel.sys.platform, "darwin")
        info = sentinel._mac_process_info(os.getpid())
        self.assertEqual(len(info), 136)
        self.assertEqual(struct.unpack_from("=I", info, 12)[0], os.getpid())
        self.assertEqual(struct.unpack_from("=I", info, 100)[0], os.getpgrp())
        self.assertEqual(struct.unpack_from("=I", info, 20)[0], os.geteuid())

    def test_managed_362_worker_mode_never_writes_or_sends(self):
        import io
        with tempfile.TemporaryDirectory() as folder:
            db = Path(folder) / "db"
            create_fixture_db(db).close()
            with mock.patch.object(sentinel, "closed_command_reports") as review:
                def read_only(con, entries, now, machine):
                    self.assertEqual(machine, "site")
                    self.assertEqual(con.execute("PRAGMA query_only").fetchone()[0], 1)
                    self.assertEqual(entries, [])
                    return []
                review.side_effect = read_only
                self.assertEqual(sentinel.worker_command_review(db, "site", io.BytesIO(b"[]"), 100), [])
                for invalid in (b"{}", b"[" + b" " * (1024*1024) + b"]", b"null"):
                    with self.assertRaises(ValueError):
                        sentinel.worker_command_review(db, "site", io.BytesIO(invalid), 100)
                review.assert_called_once()
            for mode in ("--observe-worker-markers", "--check-worker"):
                with mock.patch.object(sentinel.sys, "argv", ["test", mode, "site", "--send"]):
                    with self.assertRaises(SystemExit):
                        sentinel.main()

    def test_disk_tiers_use_only_space_available_to_the_service(self):
        root = Path("/")
        for used, free, tier in (
            (840, 160, None),  # Sans réserve, le seuil reste à 85 %.
            (850, 150, 85),
            (933, 17, 95),     # 50 blocs réservés, occupation utile de 98,2 %.
            (950, 0, 100),
            (0, 0, 100),       # Aucun bloc accessible au service.
            (950, -1, 100),
        ):
            with self.subTest(used=used, free=free), mock.patch.object(
                sentinel.shutil, "disk_usage", return_value=mock.Mock(total=1000, used=used, free=free)
            ):
                alerts = sentinel.detect_disk_pressure([root, root])
                self.assertEqual([a["key"] for a in alerts], [] if tier is None else [f"disk:/:{tier}"])
                if tier == 95:
                    self.assertIn("98.2%", alerts[0]["summary"])
                    self.assertEqual(alerts[0]["severity"], "urgent")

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

    def test_incident_missed_while_maintainer_was_offline_is_delivered_once_on_return(self) -> None:
        now = 1_798_061_549
        with tempfile.TemporaryDirectory() as tmp:
            db, inc_db = Path(tmp) / "bridget.db", Path(tmp) / "incidents.db"
            create_fixture_db(db).close()
            reg = sentinel._load_registry_module()
            con = reg.connect_db(inc_db)
            missed = reg.report_incident(
                con, signature="stuck_dispatching:agent-1", build_id="build-1", title="Livraison bloquee",
                summary="1 message", severity="blocking", reporter="incident-sentinel", now=now,
            )["incident"]["incident_id"]
            con.close()

            def passage(at: int, state: str) -> dict:
                with (
                    mock.patch.object(
                        sentinel, "find_bridget_maintainer", return_value={"status": "ok", "agent_id": "maint"}
                    ),
                    mock.patch("subprocess.run", return_value=mock.Mock(returncode=0, stdout="ok", stderr="")),
                ):
                    return sentinel.run_sentinel(
                        db_path=db, incidents_db_path=inc_db, bridget_bin="/fake/bridget", now=at,
                        disk_paths=[], send=True, live_agents={"maint": {"state": state}},
                    )

            self.assertEqual(passage(now + 300, "offline")["wake_count"], 0)
            back = passage(now + 36_000, "connected")
            self.assertEqual([x["incident"]["incident_id"] for x in back["to_wake"]], [missed])
            self.assertEqual(back["wake_result"]["mode"], "direct_queue")
            self.assertEqual(passage(now + 36_300, "connected")["wake_count"], 0)

    def test_inc921785c1_confirmation_after_busy_turn_needs_every_exact_ack(self):
        now = 1_798_434_410
        con = create_fixture_db(":memory:")
        self.addCleanup(con.close)
        con.row_factory = sqlite3.Row
        live = {"agent": {"state": "connected"}}
        for rank in range(1, 6):
            key = f"msg-{rank}"
            con.execute(
                "INSERT INTO idempotency_records VALUES ('sc','send',?,?,'dispatching',NULL,NULL,NULL,?,?)",
                (key, b"x", now - 1114, now + 3600),
            )
            con.execute(
                "INSERT INTO send_deliveries VALUES (?,?,'sc','send',?,'inst',1,'dispatching',?,?,'agent',0,NULL)",
                (rank, key, key, now + 3600, b'{"_delivery_mode":"queued_peer_busy"}'),
            )
        con.commit()

        def run():
            return sentinel.detect_stuck_dispatching(con, now, live_agents=live, confirm_queued=True)

        def finish(_seconds):
            con.execute("UPDATE send_deliveries SET phase='acked',acked_at=?", (now + 4,))

        with mock.patch.object(sentinel.time, "time", return_value=now + 5):
            with mock.patch.object(sentinel.time, "sleep", side_effect=finish) as delay:
                self.assertEqual(len(sentinel.detect_stuck_dispatching(con, now, live_agents=live)), 1)
                delay.assert_not_called()
                self.assertEqual(run(), [])
                delay.assert_called_once_with(5)
                con.rollback()

            # La cinquième remise n'est pas dans les trois exemples de l'alerte.
            for change in (
                {"phase": "dispatching"}, {"phase": "indeterminate"}, {"ack": None},
                {"ack": 1}, {"ack": now + 90}, {"instance": "other"},
                {"generation": 2}, {"gate": 1}, {"agent": "other"},
            ):
                def incomplete(seconds, change=change):
                    finish(seconds)
                    con.execute(
                        "UPDATE send_deliveries SET phase=:phase, acked_at=:ack, recipient_instance_id=:instance, "
                        "delivery_generation=:generation, turn_gate=:gate, recipient_agent=:agent WHERE queue_rank=5",
                        {"phase": "acked", "ack": now + 4, "instance": "inst", "generation": 1,
                         "gate": 0, "agent": "agent", **change},
                    )

                with self.subTest(change=change), mock.patch.object(sentinel.time, "sleep", side_effect=incomplete):
                    self.assertEqual(run()[0]["key"], "stuck_dispatching:agent")
                    con.rollback()

            for payload in (None, b'{}', b'bad json', b'[]'):
                with self.subTest(payload=payload), mock.patch.object(sentinel.time, "sleep") as delay:
                    con.execute("UPDATE send_deliveries SET message_bytes=? WHERE queue_rank=5", (payload,))
                    con.commit()
                    self.assertEqual(len(run()), 1)
                    delay.assert_not_called()

    def test_inc446dfa5f_old_queue_advances_only_on_ordered_receipts(self):
        now = 1_798_390_776
        con = create_fixture_db(":memory:")
        self.addCleanup(con.close)
        con.row_factory = sqlite3.Row
        live = {"agent": {"state": "connected"}}
        con.execute(
            "INSERT INTO idempotency_records VALUES ('sc','send','pending',?,'dispatching',NULL,NULL,NULL,?,?)",
            (b"x", now - 508 * 60, now + 3600),
        )
        con.executemany(
            "INSERT INTO send_deliveries VALUES (?,?,'sc','send',?,'instance',1,?,?,NULL,'agent',0,?)",
            [(1, "done", "done", "acked", now + 3600, now - 8),
             (2, "pending", "pending", "dispatching", now + 3600, None)],
        )
        def detect():
            return sentinel.detect_stuck_dispatching(con, now=now, live_agents=live)

        self.assertEqual(detect(), [])
        progress = []
        sentinel.detect_stuck_dispatching(con, now=now, live_agents=live, progressing=progress)
        self.assertEqual(progress, [{"recipient": "agent", "waiting": 1, "max_age_minutes": 508,
                                     "last_ack_at": now - 8}])
        receipt = {"agent": "agent", "instance": "instance", "gate": 0,
                   "phase": "acked", "ack": now - 8, "rank": 1}
        for change in (
            {"agent": "other"}, {"instance": "other"}, {"gate": 1},
            {"phase": "indeterminate"}, {"ack": None}, {"ack": now - 900},
            {"ack": now + 1}, {"rank": 3},
        ):
            with self.subTest(change=change):
                con.execute("SAVEPOINT example")
                con.execute(
                    "UPDATE send_deliveries SET recipient_agent=:agent, recipient_instance_id=:instance, "
                    "turn_gate=:gate, phase=:phase, acked_at=:ack, queue_rank=:rank WHERE delivery_id='done'",
                    {**receipt, **change},
                )
                self.assertEqual(detect()[0]["references"], ["pending"])
                con.execute("ROLLBACK TO example")
                con.execute("RELEASE example")

        # Une autre instance bloquée du même destinataire reste visible.
        con.execute("SAVEPOINT old_instance")
        con.execute("INSERT INTO idempotency_records VALUES ('sc','send','other',?,'dispatching',NULL,NULL,NULL,?,?)",
                    (b"x", now - 1200, now + 3600))
        con.execute("INSERT INTO send_deliveries VALUES (3,'other','sc','send','other','old',1,"
                    "'dispatching',?,NULL,'agent',0,NULL)", (now + 3600,))
        self.assertIn("other", detect()[0]["references"])
        con.execute("ROLLBACK TO old_instance")
        con.execute("RELEASE old_instance")

        # Une remise plus récente passée devant ne prouve rien pour la tête.
        con.execute("INSERT INTO send_deliveries VALUES (3,'later','sc','send','later','instance',1,"
                    "'acked',?,NULL,'agent',0,?)", (now + 3600, now - 2))
        self.assertEqual(detect()[0]["severity"], "blocking")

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

    def test_native_graph_notice_and_continuation_round_use_real_enqueue_time(self) -> None:
        now = 1_796_530_890
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "bridget.db"
            con = create_fixture_db(db)
            con.row_factory = sqlite3.Row
            con.executescript(
                """
                CREATE TABLE native_delegation_graphs (
                    graph_id TEXT PRIMARY KEY,
                    owner TEXT NOT NULL,
                    owner_instance TEXT NOT NULL,
                    request_id TEXT NOT NULL,
                    state TEXT NOT NULL,
                    canonical BLOB NOT NULL,
                    payload TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                CREATE TABLE ledger (
                    id TEXT NOT NULL,
                    ts INTEGER NOT NULL,
                    sender TEXT NOT NULL,
                    target TEXT NOT NULL,
                    body TEXT NOT NULL,
                    conversation_key TEXT NOT NULL
                );
                """
            )
            con.execute(
                "INSERT INTO agent_tracking VALUES ('agent-parix', ?)",
                (json.dumps({"display_name": "Parix", "state": "connected"}),),
            )
            # 1) Graphe cree il y a 5 h 17 (inc-20261206-11ca02f3), termine il y a 34 s : PAS bloque
            con.execute(
                "INSERT INTO native_delegation_graphs VALUES (?, 'agent-parix', 'inst-1', 'req-g', 'partial_failure', ?, ?, ?, ?)",
                (
                    "graph-e6184c75",
                    b"{}",
                    json.dumps({"state": "partial_failure", "created_at": now - 19079, "updated_at": now - 34}),
                    now - 19079,
                    now - 34,
                ),
            )
            con.execute(
                "INSERT INTO idempotency_records VALUES ('sc', 'send', ?, ?, 'dispatching', NULL, NULL, NULL, ?, ?)",
                ("native-graph-failure-graph-e6184c75", b"x", now - 19079, now + 600000),
            )
            con.execute(
                "INSERT INTO send_deliveries (delivery_id, issuer_scope, operation_kind, idempotency_key, "
                "recipient_instance_id, delivery_generation, phase, expires_at, message_bytes, recipient_agent) "
                "VALUES ('del-graph-fresh', 'sc', 'send', ?, 'ri1', 1, 'dispatching', ?, ?, 'agent-parix')",
                ("native-graph-failure-graph-e6184c75", now + 600000, b"{}"),
            )
            con.execute(
                "INSERT INTO ledger VALUES (?, ?, 'agent-parix', 'agent-parix', 'fin graphe', 'k')",
                ("native-graph-failure-graph-e6184c75", now - 34),
            )
            # 2) Ronde de continuation -r2 d'une tache creee il y a 2 h, terminee il y a 20 s : PAS bloquee
            con.execute(
                "INSERT INTO native_delegations VALUES (?, 'inst-1', 'req-r2', ?, ?, '3c153a5846da')",
                (
                    "537a9ae1-766a-445e-b7b4-4921abb7bd0d",
                    b"{}",
                    json.dumps({"state": "result_available", "created_at": now - 7200, "completed_at": now - 20, "updated_at": now - 20}),
                ),
            )
            con.execute(
                "INSERT INTO idempotency_records VALUES ('sc', 'send', ?, ?, 'dispatching', NULL, NULL, NULL, ?, ?)",
                ("native-result-537a9ae1-766a-445e-b7b4-4921abb7bd0d-r2", b"x", now - 7200, now + 600000),
            )
            con.execute(
                "INSERT INTO send_deliveries (delivery_id, issuer_scope, operation_kind, idempotency_key, "
                "recipient_instance_id, delivery_generation, phase, expires_at, message_bytes, recipient_agent) "
                "VALUES ('del-r2-fresh', 'sc', 'send', ?, 'ri1', 1, 'dispatching', ?, ?, 'agent-parix')",
                ("native-result-537a9ae1-766a-445e-b7b4-4921abb7bd0d-r2", now + 600000, b"{}"),
            )
            con.commit()

            # A now : aucun faux positif
            self.assertEqual(sentinel.detect_stuck_dispatching(con, now=now), [])

            # 16 min apres leur vraie mise en file : bien detectes avec l'age reel (~16 min, pas 317 min)
            anomalies = sentinel.detect_stuck_dispatching(con, now=now + 960)
            self.assertEqual(len(anomalies), 1)
            self.assertIn("age max 16 min", anomalies[0]["summary"])
            con.close()

    def test_long_running_graph_over_24h_still_detected_if_truly_stuck(self) -> None:
        now = 1_796_530_890
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "bridget.db"
            con = create_fixture_db(db)
            con.row_factory = sqlite3.Row
            con.executescript(
                """
                CREATE TABLE native_delegation_graphs (
                    graph_id TEXT PRIMARY KEY,
                    owner TEXT NOT NULL,
                    owner_instance TEXT NOT NULL,
                    request_id TEXT NOT NULL,
                    state TEXT NOT NULL,
                    canonical BLOB NOT NULL,
                    payload TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                """
            )
            con.execute(
                "INSERT INTO agent_tracking VALUES ('agent-long', ?)",
                (json.dumps({"display_name": "LongGraph", "state": "connected"}),),
            )
            # Graphe cree il y a 30 h (> 24 h), termine il y a 20 min et vraiment bloque en dispatching
            con.execute(
                "INSERT INTO native_delegation_graphs VALUES (?, 'agent-long', 'inst-1', 'req-lg', 'completed', ?, ?, ?, ?)",
                (
                    "graph-long-30h",
                    b"{}",
                    json.dumps({"state": "completed", "created_at": now - 30 * 3600, "updated_at": now - 1200}),
                    now - 30 * 3600,
                    now - 1200,
                ),
            )
            con.execute(
                "INSERT INTO idempotency_records VALUES ('sc', 'send', ?, ?, 'dispatching', NULL, NULL, NULL, ?, ?)",
                ("native-graph-result-graph-long-30h", b"x", now - 30 * 3600, now + 600000),
            )
            con.execute(
                "INSERT INTO send_deliveries (delivery_id, issuer_scope, operation_kind, idempotency_key, "
                "recipient_instance_id, delivery_generation, phase, expires_at, message_bytes, recipient_agent) "
                "VALUES ('del-graph-stuck', 'sc', 'send', ?, 'ri1', 1, 'dispatching', ?, ?, 'agent-long')",
                ("native-graph-result-graph-long-30h", now + 600000, b"{}"),
            )
            con.commit()

            anomalies = sentinel.detect_stuck_dispatching(con, now=now)
            self.assertEqual(len(anomalies), 1)
            self.assertIn("age max 20 min", anomalies[0]["summary"])
            con.close()

    def test_silent_report_not_reopened_as_regression_on_new_build_and_skipped_after_reply(self):
        now = 1_796_543_350
        reg_path = Path(__file__).resolve().parent.parent / "incident-registry.py"
        reg_spec = importlib.util.spec_from_file_location("incident_registry_test", reg_path)
        assert reg_spec and reg_spec.loader
        reg_mod = importlib.util.module_from_spec(reg_spec)
        reg_spec.loader.exec_module(reg_mod)
        with tempfile.TemporaryDirectory() as tmp:
            reg_db = Path(tmp) / "incidents.db"
            reg = reg_mod.connect_db(reg_db)
            first = reg_mod.report_incident(
                reg,
                signature="silent_report:mcp-7442-6b151087-1",
                build_id="build-old",
                title="Signalement silencieux",
                summary="Signalement Parix",
                severity="blocking",
                reporter="incident-sentinel",
                references=["mcp-7442-6b151087-1"],
                now=now - 600,
            )
            self.assertTrue(first["should_wake"])
            reg_mod.resolve_incident(
                reg,
                first["incident"]["incident_id"],
                resolved_build_id="build-new",
                note="corrige",
                now=now - 10,
            )
            # Sur le nouveau build, le meme msg_id historique ne doit jamais rouvrir de [REGRESSION].
            dup = reg_mod.report_incident(
                reg,
                signature="silent_report:mcp-7442-6b151087-1",
                build_id="build-new",
                title="Signalement silencieux",
                summary="Signalement Parix",
                severity="blocking",
                reporter="incident-sentinel",
                references=["mcp-7442-6b151087-1"],
                now=now,
            )
            self.assertFalse(dup["should_wake"])
            self.assertEqual(dup["action"], "suppressed_historical_event")
            reg.close()

            # Et dans detect_silent_maintainer_reports, un signalement suivi d'une reponse est ignore,
            # tandis qu'un nouveau signalement posterieur du meme emetteur est bien detecte.
            db = Path(tmp) / "bridget.db"
            con = create_fixture_db(db)
            con.row_factory = sqlite3.Row
            con.execute(
                "CREATE TABLE IF NOT EXISTS ledger (id TEXT, ts INTEGER, sender TEXT, target TEXT, body TEXT)"
            )
            con.execute(
                "INSERT INTO ledger (id, ts, sender, target, body) VALUES (?, ?, ?, ?, ?)",
                ("mcp-old", now - 300, "parix", "maint", "Signalement ancien"),
            )
            con.execute(
                "INSERT INTO ledger (id, ts, sender, target, body) VALUES (?, ?, ?, ?, ?)",
                ("mcp-reply", now - 100, "maint", "parix", "Retour correctif"),
            )
            con.commit()
            self.assertEqual(
                sentinel.detect_silent_maintainer_reports(con, "maint", now=now),
                [],
            )
            con.execute(
                "INSERT INTO ledger (id, ts, sender, target, body) VALUES (?, ?, ?, ?, ?)",
                ("mcp-new", now - 10, "parix", "maint", "Nouveau signalement"),
            )
            con.commit()
            anomalies = sentinel.detect_silent_maintainer_reports(con, "maint", now=now)
            self.assertEqual(len(anomalies), 1)
            self.assertEqual(anomalies[0]["key"], "silent_report:mcp-new")
            con.close()

    def test_live_agent_state_overrides_stale_tracking_snapshot_in_both_directions(self) -> None:
        """Non-regression inc-20261206-8e029b25 : l'etat live du daemon fait autorite."""
        now = 1_796_599_200
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "bridget.db"
            con = create_fixture_db(db)
            con.row_factory = sqlite3.Row
            # 1) Snapshot fige a 'connected' mais agent reellement 'busy' en memoire -> PAS d'alerte
            con.execute(
                "INSERT INTO agent_tracking VALUES ('agent-really-busy', ?)",
                (json.dumps({"display_name": "Parix MEP", "state": "connected"}),),
            )
            con.execute(
                "INSERT INTO idempotency_records VALUES ('sc1', 'send', 'k-1', ?, 'dispatching', NULL, NULL, NULL, ?, ?)",
                (b"x", now - 1200, now + 3600),
            )
            con.execute(
                "INSERT INTO send_deliveries (delivery_id, issuer_scope, operation_kind, idempotency_key, "
                "recipient_instance_id, delivery_generation, phase, expires_at, message_bytes, recipient_agent) "
                "VALUES ('del-1', 'sc1', 'send', 'k-1', 'ri1', 1, 'dispatching', ?, ?, 'agent-really-busy')",
                (now + 3600, b"{}"),
            )
            # 2) Snapshot fige a 'busy' mais agent reellement 'connected' en memoire -> ALERTE bien emise
            con.execute(
                "INSERT INTO agent_tracking VALUES ('agent-really-idle', ?)",
                (json.dumps({"display_name": "Agent StaleBusy", "state": "busy"}),),
            )
            con.execute(
                "INSERT INTO idempotency_records VALUES ('sc2', 'send', 'k-2', ?, 'dispatching', NULL, NULL, NULL, ?, ?)",
                (b"x", now - 1200, now + 3600),
            )
            con.execute(
                "INSERT INTO send_deliveries (delivery_id, issuer_scope, operation_kind, idempotency_key, "
                "recipient_instance_id, delivery_generation, phase, expires_at, message_bytes, recipient_agent) "
                "VALUES ('del-2', 'sc2', 'send', 'k-2', 'ri2', 1, 'dispatching', ?, ?, 'agent-really-idle')",
                (now + 3600, b"{}"),
            )
            # 3) Snapshot fige a 'connected' mais agent hors ligne ('unobserved') -> PAS d'alerte
            con.execute(
                "INSERT INTO agent_tracking VALUES ('agent-offline', ?)",
                (json.dumps({"display_name": "Agent Offline", "state": "connected"}),),
            )
            con.execute(
                "INSERT INTO idempotency_records VALUES ('sc3', 'send', 'k-3', ?, 'dispatching', NULL, NULL, NULL, ?, ?)",
                (b"x", now - 1200, now + 3600),
            )
            con.execute(
                "INSERT INTO send_deliveries (delivery_id, issuer_scope, operation_kind, idempotency_key, "
                "recipient_instance_id, delivery_generation, phase, expires_at, message_bytes, recipient_agent) "
                "VALUES ('del-3', 'sc3', 'send', 'k-3', 'ri3', 1, 'dispatching', ?, ?, 'agent-offline')",
                (now + 3600, b"{}"),
            )
            con.commit()

            live = {
                "agent-really-busy": {"state": "busy", "display_name": "Parix MEP"},
                "agent-really-idle": {"state": "connected", "display_name": "Agent StaleBusy Live"},
                "agent-offline": {"state": "unobserved", "display_name": "Agent Offline"},
            }
            anomalies = sentinel.detect_stuck_dispatching(con, now=now, live_agents=live)
            self.assertEqual(len(anomalies), 1)
            self.assertEqual(anomalies[0]["key"], "stuck_dispatching:agent-really-idle")
            self.assertIn("Agent StaleBusy Live", anomalies[0]["summary"])

            # Si le daemon est injoignable en prod (require_live=True, live_agents=None) : zero faux positif
            self.assertEqual(
                sentinel.detect_stuck_dispatching(con, now=now, live_agents=None, require_live=True),
                [],
            )
            con.close()

    def test_prepare_failures_ignores_legitimate_caller_symlink_refusals_unless_stuck_queued(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "bridget.db"
            con = sqlite3.connect(str(db))
            con.row_factory = sqlite3.Row
            con.execute(
                "CREATE TABLE native_delegations (task_id TEXT, request_id TEXT, payload TEXT)"
            )
            now = 1_796_628_000
            # Refus de securite normal (depot appelant avec lien symbolique externe) -> ignore si cancelled/failed
            con.execute(
                "INSERT INTO native_delegations VALUES (?, ?, ?)",
                (
                    "t-link-cancelled",
                    "req-link-1",
                    json.dumps(
                        {
                            "state": "cancelled",
                            "updated_at": now - 60,
                            "error": "remote_start_failed:remote_commit_view_prepare:workspace_prepare_failed:cause=link_outside_view",
                        }
                    ),
                ),
            )
            # Meme cause mais tache restee bloquee en queued -> reste remontee en urgent
            con.execute(
                "INSERT INTO native_delegations VALUES (?, ?, ?)",
                (
                    "t-link-queued",
                    "req-link-2",
                    json.dumps(
                        {
                            "state": "queued",
                            "updated_at": now - 30,
                            "error": "remote_start_failed:remote_commit_view_prepare:workspace_prepare_failed:cause=link_outside_view",
                        }
                    ),
                ),
            )
            con.commit()
            anomalies = sentinel.detect_prepare_failures(con, now=now)
            self.assertEqual(len(anomalies), 1)
            self.assertEqual(anomalies[0]["severity"], "urgent")
            self.assertEqual(anomalies[0]["references"], ["t-link-queued"])
            con.close()

    def test_grouped_progress_needs_every_receipt_for_the_same_parent(self):
        con = create_fixture_db(":memory:")
        self.addCleanup(con.close)
        con.row_factory = sqlite3.Row
        con.execute("CREATE TABLE ledger (id TEXT, ts INTEGER, sender TEXT, target TEXT, body TEXT)")
        parent = "aaaaaaaa-1111-2222-3333-444444444444"
        ids = ["mcp-123-12345678-1", "mcp-123-12345679-2"]
        body = (
            f"Projet, le 16/12. Les messages d’avancement {ids[0]} et {ids[1]} vers le parent "
            f"{parent} apparaissent toujours en_vol dans le journal après rejeu strict. "
            "Le parent est connecté. Retard d’accusé constaté, perte non établie."
        )
        con.execute("INSERT INTO ledger VALUES ('report', 229, 'src', 'maint', ?)", (body,))
        con.execute("INSERT INTO ledger VALUES ('question', 99, 'maint', 'src', '')")
        for mid, sent in zip(ids, [100, 123]):
            msg = json.dumps({"id": mid, "from": "src", "to": parent, "reply": False})
            con.execute("INSERT INTO ledger VALUES (?, ?, 'src', ?, '')", (mid, sent, parent))
            con.execute(
                """INSERT INTO send_deliveries
                   (delivery_id, issuer_scope, operation_kind, idempotency_key, recipient_instance_id,
                    delivery_generation, phase, expires_at, message_bytes, recipient_agent, acked_at)
                   VALUES (?, 'scope', 'send', ?, 'inst', 1, 'acked', 5000, ?, ?, 237)""",
                ("d-" + mid, mid, msg, parent),
            )
            con.execute(
                """INSERT INTO idempotency_records
                   VALUES ('scope','send',?,X'','terminal','accepted',NULL,NULL,?,5000)""",
                (mid, sent),
            )

        def alerts(now=446):
            return [a["key"] for a in sentinel.detect_silent_maintainer_reports(con, "maint", now)]

        self.assertEqual(alerts(236), ["silent_report:report"])
        self.assertEqual(alerts(), [])
        for code in ("in_flight", "dispatching", "en vol"):
            con.execute("UPDATE ledger SET body=? WHERE id='report'", (body.replace("en_vol", code),))
            self.assertEqual(alerts(), [])
        for changed in (
            body.replace(ids[1], ids[0]), body.replace(ids[1], ids[1] + "9"),
            body.replace(parent, "b" + parent[1:]), body + " Un avis a disparu.",
            body.replace("Le parent", "Autre erreur. Le parent"),
            body.replace("Le parent", "Un envoi est indéterminé. Le parent"),
            body.replace("perte non établie", "perte avérée"),
        ):
            with self.subTest(changed=changed):
                con.execute("UPDATE ledger SET body=? WHERE id='report'", (changed,))
                self.assertEqual(alerts(), ["silent_report:report"])
        con.execute("UPDATE ledger SET body=? WHERE id='report'", (body,))
        for change, value in (
            ("UPDATE send_deliveries SET phase=? WHERE idempotency_key=?", "dispatching"),
            ("UPDATE send_deliveries SET phase=? WHERE idempotency_key=?", "indeterminate"),
            ("UPDATE send_deliveries SET phase=? WHERE idempotency_key=?", "orphaned"),
            ("UPDATE send_deliveries SET acked_at=? WHERE idempotency_key=?", None),
            ("UPDATE send_deliveries SET recipient_agent=? WHERE idempotency_key=?", "other"),
            ("UPDATE send_deliveries SET message_bytes=? WHERE idempotency_key=?", "{}"),
        ):
            with self.subTest(change=change, value=value):
                con.execute("SAVEPOINT change")
                con.execute(change, (value, ids[1]))
                self.assertEqual(alerts(), ["silent_report:report"])
                con.execute("ROLLBACK TO change")
                con.execute("RELEASE change")
        # La même clé dans un autre périmètre rend la preuve ambiguë.
        con.execute(
            """INSERT INTO send_deliveries
               (delivery_id, issuer_scope, operation_kind, idempotency_key, recipient_instance_id,
                delivery_generation, phase, expires_at, recipient_agent)
               VALUES ('other', 'scope2', 'send', ?, 'inst', 1, 'dispatching', 5000, ?)""",
            (ids[0], parent),
        )
        self.assertEqual(alerts(), ["silent_report:report"])

    def test_wait_with_only_delivery_ids_requires_live_busy_or_exact_receipts(self):
        con = create_fixture_db(":memory:")
        self.addCleanup(con.close)
        con.row_factory = sqlite3.Row
        con.execute("CREATE TABLE ledger (id TEXT, ts INTEGER, sender TEXT, target TEXT, body TEXT)")
        ids = ["aaaaaaaa-1111-2222-3333-444444444444", "bbbbbbbb-1111-2222-3333-444444444444"]
        body = (
            "Deux envois bridget_send sans réponse attendue vers le coordinateur occupé, "
            f"remises {ids[0]} à 10 h 36 min 50 s UTC et {ids[1]} à 10 h 37 min 12 s. "
            "Les relectures strictement identiques conseillées par l’outil renvoient toujours "
            "in_flight à 10 h 38 min 56 s. Aucun refus ni perte avérée. "
            "Signalement du délai de confirmation uniquement."
        )
        con.execute("INSERT INTO ledger VALUES ('report', 261, 'src', 'maint', ?)", (body,))
        for n, did in enumerate(ids):
            mid = f"mcp-123-12345678-{n}"
            sent = 100 + 22 * n
            msg = json.dumps({"id": mid, "reply": False, "to": "coord", "from": "src"})
            con.execute("INSERT INTO ledger VALUES (?, ?, 'src', 'coord', '')", (mid, sent))
            con.execute(
                """INSERT INTO send_deliveries
                   (delivery_id,issuer_scope,operation_kind,idempotency_key,recipient_instance_id,
                    delivery_generation,phase,expires_at,message_bytes,recipient_agent)
                   VALUES (?, 'scope', 'send', ?, 'inst', 1, 'dispatching', 5000, ?, 'coord')""",
                (did, mid, msg),
            )
            con.execute(
                """INSERT INTO idempotency_records
                   VALUES ('scope','send',?,X'','dispatching',NULL,NULL,NULL,?,5000)""", (mid, sent),
            )

        def alerts(state="busy", now=440):
            return sentinel.detect_silent_maintainer_reports(
                con, "maint", now, live_agents={"coord": {"state": state}} if state else None,
            )

        # Une clé de message identique à une référence de remise ne doit pas
        # ajouter de ligne quand le signalement ne cite que des remises.
        con.execute(
            """INSERT INTO send_deliveries
               (delivery_id,issuer_scope,operation_kind,idempotency_key,recipient_instance_id,
                delivery_generation,phase,expires_at,recipient_agent)
               VALUES ('unrelated', 'scope2', 'send', ?, 'inst', 1, 'dispatching', 5000, 'other')""",
            (ids[0],),
        )
        self.assertEqual(alerts(), [])
        for state in (None, "connected", "unreachable"):
            self.assertEqual(len(alerts(state)), 1)
        self.assertEqual(len(alerts(now=1000)), 1)
        for changed in (
            body.replace(ids[0], ids[1]), body.replace(ids[1], "c" + ids[1][1:]),
            body.replace(ids[1], "inconnu"), body + " Un avis a disparu.",
            body.replace(" et " + ids[1] + " à 10 h 37 min 12 s", ""),
            body.replace("Deux", "Blocage urgent. Deux"), body + " Autre erreur.",
            body.replace("Aucun refus ni perte avérée", "Perte avérée"),
        ):
            con.execute("UPDATE ledger SET body=? WHERE id='report'", (changed,))
            self.assertEqual(len(alerts()), 1, changed)
        con.execute("UPDATE ledger SET body=? WHERE id='report'", (body,))
        for change in (
            "UPDATE ledger SET sender='other' WHERE id='report'",
            "UPDATE send_deliveries SET phase='cancelled' WHERE queue_rank=2",
            "UPDATE send_deliveries SET recipient_agent='other' WHERE queue_rank=2",
            "UPDATE send_deliveries SET expires_at=420 WHERE queue_rank=2",
            "UPDATE idempotency_records SET state='terminal'",
            "UPDATE send_deliveries SET message_bytes='{}' WHERE queue_rank=1",
        ):
            con.execute("SAVEPOINT change")
            con.execute(change)
            self.assertEqual(len(alerts()), 1, change)
            con.execute("ROLLBACK TO change")
            con.execute("RELEASE change")
        for n, did in enumerate(ids):
            con.execute("UPDATE send_deliveries SET phase='acked',acked_at=400 WHERE delivery_id=?", (did,))
            con.execute("UPDATE idempotency_records SET state='terminal',public_result_kind='accepted' "
                        "WHERE idempotency_key=?", (f"mcp-123-12345678-{n}",))
            self.assertEqual(alerts(), [])
            self.assertEqual(len(alerts(None)), 1 - n)

    def progress_fixture(self):
        con = create_fixture_db(":memory:")
        self.addCleanup(con.close)
        con.row_factory = sqlite3.Row
        sender, parent, did, other = [c * 8 + "-1111-2222-3333-444444444444" for c in "abcd"]
        mid = "mcp-123-12345678-1"
        body = (
            f"Le message d’avancement {mid} déposé par {sender} au parent {parent} "
            "reste in_flight après plus de 145 secondes, y compris au rejeu identique. "
            f"Le journal indique en_vol. Livraison {did}. Parent occupé. Aucune perte établie."
        )
        con.execute("CREATE TABLE ledger (id TEXT, ts INTEGER, sender TEXT, target TEXT, body TEXT)")
        con.execute("INSERT INTO ledger VALUES (?, 100, ?, ?, '')", (mid, sender, parent))
        con.execute("INSERT INTO ledger VALUES ('report', 262, ?, 'maint', '')", (sender,))
        msg = json.dumps({"id": mid, "from": sender, "to": parent, "reply": False})
        con.execute(
            """INSERT INTO send_deliveries
               (delivery_id,issuer_scope,operation_kind,idempotency_key,recipient_instance_id,
                delivery_generation,phase,expires_at,message_bytes,recipient_agent)
               VALUES (?, 'scope', 'send', ?, 'inst', 1, 'dispatching', 5000, ?, ?)""",
            (did, mid, msg, parent),
        )
        con.execute("INSERT INTO idempotency_records VALUES "
                    "('scope','send',?,X'','dispatching',NULL,NULL,NULL,100,5000)", (mid,))

        def alerts(note=body, now=560, state="busy"):
            con.execute("UPDATE ledger SET body=? WHERE id='report'", (note,))
            return sentinel.detect_silent_maintainer_reports(
                con, "maint", now, live_agents={parent: {"state": state}},
            )

        return con, alerts, body, sender, parent, did, other, mid

    def test_progress_with_issued_at_requires_the_actual_send_time(self):
        con, alerts, _, sender, parent, did, other, mid = self.progress_fixture()
        note = (
            f"L’avancement {mid} de {sender} vers le coordinateur {parent} reste en_vol dans le journal. "
            f"Rejeu strict de bridget_send avec le même identifiant et issued_at 100 toujours in_flight, "
            f"delivery_id {did}. Le destinataire apparaît connecté et occupé. "
            "Aucune perte établie, délai d’accusé supérieur à deux minutes."
        )
        for duration in ("deux minutes", "120 secondes", "2 min", "une minute"):
            self.assertFalse(alerts(note.replace("deux minutes", duration)))
        self.assertTrue(alerts(note, now=1000))
        self.assertTrue(alerts(note, state="idle"))
        for changed in (
            note.replace("100", "101"), note.replace("100", "100.5"),
            note.replace("100", "inconnu"), note.replace("100", "100, issued_at 101"),
            note.replace(sender, other), note.replace(parent, other), note.replace(did, other),
            note.replace("dans le journal", "pour un autre message"),
            note.replace("occupé", "occupé après la fin du tour"),
            note.replace("connecté et occupé", "connecté mais pas occupé"),
            note.replace("Le destinataire", "Le demandeur"),
            note.replace("Rejeu", "Réponse attendue. Rejeu"),
            note.replace("deux minutes", "deux minutes, réponse attendue"),
            note + " Le travail est arrêté.",
        ):
            self.assertTrue(alerts(changed), changed)
        # Le journal peut être écrit après la création du reçu.
        con.execute("UPDATE ledger SET ts=101 WHERE id=?", (mid,))
        self.assertFalse(alerts(note))
        self.assertTrue(alerts(note.replace("100", "101")))

    def test_progress_echo_checks_each_identity_and_rechecks_after_timer_jitter(self):
        con, alerts, body, sender, parent, did, other, mid = self.progress_fixture()
        self.assertFalse(alerts())
        self.assertFalse(alerts(body.replace("Livraison", "delivery_id")))
        self.assertTrue(alerts(state="idle"))
        for ref in (sender, parent, did):
            self.assertTrue(alerts(body.replace(ref, other)))
        self.assertTrue(alerts(body.replace(sender, parent).replace("au parent " + parent, "au parent " + sender)))
        self.assertTrue(alerts(body.replace("Livraison", "Autre avis")))
        self.assertTrue(alerts(body.replace("Parent occupé", "Tour terminé")))
        # Le journal et la relecture portent le même état, quel que soit leur ordre.
        journal = "le journal indique encore en_vol"
        receipt = "la relecture identique renvoie in_flight"
        progress = (
            f"Message de progression, reply=false. Identifiant {mid}, livraison {did}. "
            f"Plus de deux minutes après, {journal} et {receipt}. "
            "Destinataire occupé. Délai observé, sans preuve de perte ni de panne."
        )
        for first, last in ((journal, receipt), (receipt, journal)):
            for modifier in ("encore ", "toujours ", ""):
                note = progress.replace(f"{journal} et {receipt}", f"{first} et {last}")
                note = note.replace("encore ", modifier)
                self.assertFalse(alerts(note), note)
                self.assertTrue(alerts(note, now=1000))
                self.assertTrue(alerts(note, state="idle"))
        for changed in (
            progress.replace("en_vol", "in_flight"),
            progress.replace("la relecture", "un second message en relecture"),
            progress.replace("reply=false", "reply=true"),
            progress.replace(did, other),
            progress.replace("sans preuve de perte ni de panne", "panne confirmée"),
            progress.replace("Délai observé", "Panne du service"),
            progress + " Un avis est perdu.",
        ):
            self.assertTrue(alerts(changed), changed)
        self.assertFalse(alerts(now=999))
        self.assertTrue(alerts(now=1000))
        # Le passage suivant peut tomber après la fenêtre du signalement (262 + 900).
        self.assertTrue(alerts(now=1200))
        self.assertFalse(alerts("Autre incident ancien.", now=1200))
        con.execute("UPDATE send_deliveries SET phase='acked',acked_at=600")
        con.execute("UPDATE idempotency_records SET state='terminal',public_result_kind='accepted'")
        self.assertFalse(alerts(now=1200, state="idle"))

    def test_send_receipt_362_only_closed_with_independent_evidence(self):
        con = create_fixture_db(":memory:")
        self.addCleanup(con.close)
        con.row_factory = sqlite3.Row
        con.executescript("""
            CREATE TABLE ledger (id TEXT, ts INTEGER, sender TEXT, target TEXT, body TEXT);
            INSERT INTO ledger VALUES ('report',2100,'src','maint','');
        """)
        first, second = "mcp-1-abcdef-1", "mcp-1-abcdef-2"
        note = (
            f"Exemple, 10/03. Contrôle du reçu {first} : -32602 lors d'un appel sans corps de ma part, "
            f"puis accepted avec le corps exact. Pour {second} le fragment du journal contient le préfixe "
            "de décision. Sa réutilisation comme corps avec urgent renvoie envelope_mismatch. "
            "Rejeu du corps original sans préfixe : accepted. Aucun défaut de livraison établi."
        )

        def alerts(body=note):
            con.execute("UPDATE ledger SET body=? WHERE id='report'", (body,))
            return [r["key"] for r in sentinel.detect_silent_maintainer_reports(con, "maint", 2110)]

        alert = ["silent_report:report"]
        for n, key in enumerate((first, second), 1):
            self.assertEqual(alerts(), alert)
            text = "texte" if n == 1 else "[DÉCISION : arbitrage nécessaire]\n\ntexte"
            con.execute("INSERT INTO ledger VALUES (?,100,'src','dst',?)", (key, text))
            con.execute("""INSERT INTO idempotency_records VALUES
                        ('scope','send',?,x'00','terminal','accepted',NULL,NULL,100,9999)""", (key,))
            msg = {"id": key, "from": "src", "to": "dst", "body": text, "reply": n == 1}
            if n == 2:
                msg["references"] = ["urgent:decision"]
            con.execute("""INSERT INTO send_deliveries VALUES
                        (?,?,'scope','send',?,'inst',1,'acked',9999,?,'dst',0,101)""",
                        (n, str(n), key, json.dumps(msg).encode()))
        self.assertEqual(alerts(), [])
        for extra in (" Que faire ?", " Toujours bloqué.", " Autre envoi refusé."):
            self.assertEqual(alerts(note + extra), alert)
        self.assertEqual(alerts(note.replace(second, first)), alert)
        self.assertEqual(alerts(note.replace("décision", "blocage")), alert)
        for sql in (
            "UPDATE ledger SET sender='other' WHERE id='report'",
            "UPDATE ledger SET target='other' WHERE id=?",
            "UPDATE ledger SET body='autre' WHERE id=?",
            "INSERT INTO ledger SELECT * FROM ledger WHERE id=?",
            "UPDATE send_deliveries SET phase='dispatching' WHERE idempotency_key=?",
            "UPDATE send_deliveries SET acked_at=2101 WHERE idempotency_key=?",
            "UPDATE send_deliveries SET message_bytes=x'ff' WHERE idempotency_key=?",
            "UPDATE idempotency_records SET public_result_kind='rejected' WHERE idempotency_key=?",
        ):
            with self.subTest(sql=sql):
                con.execute("SAVEPOINT incomplete")
                con.execute(sql, (second,) if "?" in sql else ())
                self.assertEqual(alerts(), alert)
                con.execute("ROLLBACK TO incomplete")
                con.execute("RELEASE incomplete")

    def test_expired_before_start_362_needs_exact_evidence_and_resolved_report(self):
        con = create_fixture_db(":memory:")
        self.addCleanup(con.close)
        con.row_factory = sqlite3.Row
        key = "mcp-123-12345678-1"
        note = (
            f"Exemple, notification ae123. La demande {key} à Équipe a expiré en file avant injection, "
            "délai de réponse de 1800 s, horodatage initial 100. Relecture complète réussie dans le journal. "
            "Le circuit et le créneau de capture ont été confirmés par des échanges ultérieurs. "
            "Pas de doublon envoyé ni de blocage en cours. Signalement factuel, sans panne établie."
        )
        con.executescript("""
            CREATE TABLE ledger (id TEXT, ts INTEGER, sender TEXT, target TEXT, body TEXT);
            CREATE TABLE tracked_requests (id TEXT PRIMARY KEY, sender TEXT, target TEXT, state TEXT,
                created_at INTEGER, deadline_at INTEGER, completed_at INTEGER);
            INSERT INTO ledger VALUES ('report',2100,'src','maint','');
        """)
        con.execute("INSERT INTO ledger VALUES (?,100,'src','dst','texte')", (key,))
        con.execute("INSERT INTO tracked_requests VALUES (?,'src','dst','timed_out',100,1900,1900)", (key,))
        con.execute("""INSERT INTO idempotency_records VALUES
                    ('scope','send',?,x'00','terminal','rejected','expired_before_start',NULL,100,9999)""", (key,))
        msg = dict(id=key, to="dst", body="texte", reply=True, reply_timeout=1800, _delivery_mode="queued_peer_busy")
        msg["from"] = "src"
        con.execute("""INSERT INTO send_deliveries VALUES
                    (1,'d','scope','send',?,'inst',1,'cancelled',9999,?,'dst',0,NULL)""", (key, json.dumps(msg).encode()))

        def alerts(body=note):
            con.execute("UPDATE ledger SET body=? WHERE id='report'", (body,))
            return [r["key"] for r in sentinel.detect_silent_maintainer_reports(con, "maint", 2110)]

        alert = ["silent_report:report"]
        self.assertEqual(alerts(), alert)
        con.execute("INSERT INTO ledger VALUES ('other',1950,'dst','src','suite')")
        self.assertEqual(alerts(), [])
        for change in (note + " Encore bloqué.", note.replace("1800", "1801"), note.replace("100.", "101."),
                       note.replace("Pas de doublon", "Risque de doublon"), note.replace("confirmés", "refusés"),
                       note.replace("Le circuit", "Le blocage persiste et le circuit"),
                       note.replace("Le circuit", "Un incident et le circuit")):
            self.assertEqual(alerts(change), alert)
        for sql in (
            "UPDATE ledger SET sender='other' WHERE id='report'",
            "UPDATE ledger SET ts=1880 WHERE id='other'",
            "UPDATE send_deliveries SET message_bytes=replace(cast(message_bytes as text),'queued_peer_busy','other')",
            "UPDATE tracked_requests SET state='completed'",
            "UPDATE tracked_requests SET target='other'",
            "UPDATE tracked_requests SET completed_at=1899",
            "UPDATE idempotency_records SET public_result_category='unknown'",
            "UPDATE send_deliveries SET phase='acked'",
            "UPDATE send_deliveries SET acked_at=500",
            "UPDATE send_deliveries SET message_bytes=x'00'",
            "INSERT INTO send_deliveries SELECT 2,'dup','scope2',operation_kind,idempotency_key,'i',1,"
            "'cancelled',9999,message_bytes,'dst',0,NULL FROM send_deliveries",
            "DROP TABLE tracked_requests",
        ):
            with self.subTest(sql=sql):
                con.execute("SAVEPOINT change")
                con.execute(sql)
                self.assertEqual(alerts(), alert)
                con.execute("ROLLBACK TO change")
                con.execute("RELEASE change")

    def test_silent_interproject_recovery_needs_both_receipts_and_no_other_request(self):
        con = create_fixture_db(":memory:")
        self.addCleanup(con.close)
        con.row_factory = sqlite3.Row
        con.execute("CREATE TABLE ledger (id TEXT, ts INTEGER, sender TEXT, target TEXT, body TEXT)")
        old, new = "mcp-123-12345678-1", "mcp-123-12345680-3"
        reports = [
            f"Envoi {old} au pilote X refusé avec cross_project_reason_required (a vers b). "
            f"Nouvel envoi motivé {new} admis. Résolu, aucune intervention demandée.",
            f"Mission af12bc34. Refus déterministe cross_project_reason_required pour {old} "
            "du projet a vers le pilote X du projet b. Nouvelle demande avec motif admise en file. "
            "Aucun blocage restant.",
        ]
        con.execute("INSERT INTO ledger VALUES ('report', 150, 'src', 'maint', '')")
        con.execute("INSERT INTO ledger VALUES (?, 110, 'src', 'dst', 'texte')", (new,))

        def alerts(body=reports[0], now=200, state="busy"):
            con.execute("UPDATE ledger SET body=? WHERE id='report'", (body,))
            live = {"dst": {"state": state}}
            return [r["key"] for r in sentinel.detect_silent_maintainer_reports(
                con, "maint", now, window_secs=100, stuck_secs=120, live_agents=live)]

        def field(value):
            return len(value).to_bytes(8, "big") + value

        def envelope(key, ts):
            return (b"bridget/client-send/v1\0" + field(b"scope") + field(key.encode()) +
                    field(b"dst") + field(b"texte") + b"controls" + field(ts.to_bytes(8, "big")))

        alert = ["silent_report:report"]
        self.assertEqual(alerts(), alert)
        con.execute("""INSERT INTO idempotency_records VALUES
                    ('scope','send',?,?,'terminal','rejected','cross_project_reason_required',NULL,100,999),
                    ('scope','send',?,?,'dispatching',NULL,NULL,NULL,110,999)""",
                    (old, envelope(old, 100), new, envelope(new, 110) + b"bridget/cross-project/v1\0" + field(b"motif")))
        self.assertEqual(alerts(), alert)
        msg = {"id": new, "from": "src", "to": "dst", "body": "texte", "reply": False,
               "cross_project_reason": "motif", "_delivery_mode": "queued_peer_busy"}
        con.execute("""INSERT INTO send_deliveries VALUES
                    (1,'d','scope','send',?,'inst',1,'dispatching',999,?,'dst',0,NULL)""",
                    (new, json.dumps(msg)))
        for report in reports:
            self.assertEqual(alerts(report), [])
            self.assertEqual(alerts(report, state="idle"), alert)
            self.assertEqual(alerts(report, now=251), alert)
            self.assertEqual(alerts(report + " Mais un envoi est bloqué."), alert)
        self.assertEqual(alerts(reports[0].replace(new, old)), alert)
        con.execute("UPDATE send_deliveries SET phase='acked',acked_at=160")
        self.assertEqual(alerts(), alert)
        con.execute("UPDATE idempotency_records SET state='terminal',public_result_kind='accepted' "
                    "WHERE idempotency_key=?", (new,))
        self.assertEqual(alerts(state="idle"), [])
        for change in (
            "UPDATE ledger SET sender='other' WHERE id='report'",
            "UPDATE ledger SET body='autre' WHERE target='dst'",
            "UPDATE send_deliveries SET phase='indeterminate'",
            "UPDATE send_deliveries SET message_bytes='{}'",
            "UPDATE idempotency_records SET public_result_category='autre'",
            "UPDATE idempotency_records SET canonical_bytes=X'00' WHERE issued_at=100",
            "UPDATE idempotency_records SET issuer_scope='other' WHERE issued_at=100",
            "INSERT INTO ledger SELECT * FROM ledger WHERE target='dst'",
            "DROP TABLE idempotency_records",
        ):
            with self.subTest(change=change):
                con.execute("SAVEPOINT change")
                con.execute(change)
                self.assertEqual(alerts(), alert)
                con.execute("ROLLBACK TO change")
                con.execute("RELEASE change")

    def test_silent_read_recovery_requires_matching_member_and_no_other_problem(self):
        con = create_fixture_db(":memory:")
        self.addCleanup(con.close)
        con.row_factory = sqlite3.Row
        con.execute("CREATE TABLE ledger (id TEXT, ts INTEGER, sender TEXT, target TEXT, body TEXT)")
        con.execute("INSERT INTO ledger VALUES ('reply', 190, 'src', 'maint', '')")
        con.execute("INSERT INTO ledger VALUES ('contact', 100, 'maint', 'src', '')")
        thread = "aaaaaaaa-1111-2222-3333-444444444444"
        body = (
            "inc-20261226-00000000 : merci pour l'autopsie, erreur de recopie des deux derniers "
            f"groupes du receipt notee. Reprise deja effectuee et verifiee sur {thread} avec "
            "le receipt exact en entier : acked_seq atteint = 8406 (status=acknowledged). Clos cote Relief."
        )

        def alerts(text=body):
            con.execute("UPDATE ledger SET body=? WHERE id='reply'", (text,))
            return [r["key"] for r in sentinel.detect_silent_maintainer_reports(con, "maint", 200)]

        alert = ["silent_report:reply"]
        self.assertEqual(alerts(), alert)
        con.execute("CREATE TABLE discussion_members (thread_id, agent_id, acked_seq, last_ack_through_seq)")
        con.execute("INSERT INTO discussion_members VALUES (?, 'src', 8342, 8342)", (thread,))
        con.execute("INSERT INTO discussion_members VALUES (?, 'other', 8406, 8406)", (thread,))
        self.assertEqual(alerts(), alert)
        con.execute("UPDATE discussion_members SET acked_seq=8406 WHERE agent_id='src'")
        self.assertEqual(alerts(), alert)
        con.execute("UPDATE discussion_members SET last_ack_through_seq=8406 WHERE agent_id='src'")
        self.assertEqual(alerts(), [])
        self.assertEqual(alerts(body.replace("deja effectuee et verifiee", "déjà effectuée et vérifiée")), [])
        for text in (
            body + " Un envoi reste bloqué.", body + " Peux-tu vérifier ?",
            body.replace(thread, "b" + thread[1:]), body.replace("8406", "8407"),
            body.replace("Clos", "Pas clos"), body.replace("acknowledged", "pending"),
            body.replace("merci", "autre panne, merci"),
        ):
            self.assertEqual(alerts(text), alert, text)
        con.execute("DELETE FROM ledger WHERE id='contact'")
        self.assertEqual(alerts(), alert)

    def test_silent_wait_needs_the_exact_ack_and_no_other_problem(self):
        now = 1_797_409_540
        sent = now - 265
        mid = "mcp-123-12345678-1"
        did = "aaaaaaaa-1111-2222-3333-444444444444"
        body = (
            "Observation. Un bridget_send intermédiaire sans réponse attendue reste in_flight. "
            f"Identifiant {mid}, delivery_id {did}. Le destinataire est occupé. "
            "Aucune perte établie, délai d’accusé supérieur à 96 secondes."
        )
        msg = {"id": mid, "from": "source", "to": "coord", "reply": False}
        con = create_fixture_db(":memory:")
        self.addCleanup(con.close)
        con.row_factory = sqlite3.Row
        con.execute("CREATE TABLE ledger (id TEXT, ts INTEGER, sender TEXT, target TEXT, body TEXT)")
        con.execute("INSERT INTO ledger VALUES (?, ?, 'source', 'coord', '')", (mid, sent))
        con.execute("INSERT INTO ledger VALUES ('report', ?, 'source', 'maint', ?)", (sent + 110, body))
        con.execute(
            """INSERT INTO send_deliveries
               (delivery_id, issuer_scope, operation_kind, idempotency_key, recipient_instance_id,
                delivery_generation, phase, expires_at, message_bytes, recipient_agent, acked_at)
               VALUES (?, 'scope', 'send', ?, 'inst', 1, 'acked', ?, ?, 'coord', ?)""",
            (did, mid, now + 3600, json.dumps(msg).encode(), sent + 98),
        )
        con.execute(
            """INSERT INTO idempotency_records
               VALUES ('scope','send',?,X'','terminal','accepted',NULL,NULL,?,?)""",
            (mid, sent, now + 3600),
        )

        def alerts(**options):
            return [a["key"] for a in sentinel.detect_silent_maintainer_reports(con, "maint", now, **options)]

        self.assertEqual(alerts(), [])
        self.assertEqual(alerts(stuck_secs=98), ["silent_report:report"])
        # Un avis relu dans le journal porte deux libellés, mais un seul reçu.
        progress = (
            f"Message de progression {mid} vers le coordinateur. "
            f"Rejeu strictement identique renvoie in_flight, delivery_id {did}. "
            "Le bridget_ledger récent indique toujours en_vol. Destinataire occupé. "
            "Délai de plus de deux minutes pour un avis demandé immédiatement, "
            "sans refus explicite ni preuve de perte."
        )
        con.execute("SAVEPOINT progress")
        con.execute("UPDATE ledger SET body=? WHERE id='report'", (progress,))
        self.assertEqual(alerts(), [])
        con.execute("UPDATE send_deliveries SET phase='dispatching', acked_at=NULL")
        con.execute("UPDATE idempotency_records SET state='dispatching',public_result_kind=NULL")
        live = {"coord": {"state": "busy"}}
        self.assertEqual(alerts(live_agents=live), [])
        self.assertEqual(alerts(), ["silent_report:report"])
        self.assertEqual(alerts(live_agents=live, stuck_secs=now - sent), ["silent_report:report"])
        for changed in (
            progress.replace(did, "b" + did[1:]), progress.replace(mid, mid + "0"),
            progress.replace("bridget_ledger", "autre envoi"),
            progress.replace("Le bridget_ledger", "Pour un autre avis le bridget_ledger"),
            progress.replace("toujours en_vol", "toujours in_flight"),
            progress.replace("occupé", "occupé après la fin du tour"),
            progress + " Une erreur bloque la suite.", progress + " Autre envoi en_vol.",
        ):
            con.execute("UPDATE ledger SET body=? WHERE id='report'", (changed,))
            self.assertEqual(alerts(live_agents=live), ["silent_report:report"], changed)
        con.execute("ROLLBACK TO progress")
        con.execute("RELEASE progress")
        # Un contact récent avec le mainteneur ne prouve pas une remise au coordinateur.
        con.execute("INSERT INTO ledger VALUES ('question', ?, 'maint', 'source', '')", (sent - 1,))
        self.assertEqual(alerts(), [])
        for change, value in [
            ("ledger SET sender=? WHERE id='report'", "other"),
            ("ledger SET target=? WHERE id!='report'", "other"),
            ("send_deliveries SET phase=?", "dispatching"),
            ("send_deliveries SET acked_at=?", None),
            ("send_deliveries SET acked_at=?", now + 1),
            ("send_deliveries SET acked_at=?", sent - 1),
            ("send_deliveries SET message_bytes=?", b"{"),
            ("send_deliveries SET message_bytes=?", json.dumps(dict(msg, reply=True))),
            ("send_deliveries SET message_bytes=?", json.dumps(dict(msg, to="other"))),
            ("idempotency_records SET public_result_kind=?", "rejected"),
        ]:
            with self.subTest(change=change, value=value):
                con.execute("SAVEPOINT change")
                con.execute("UPDATE " + change, (value,))
                self.assertEqual(alerts(), ["silent_report:report"])
                con.execute("ROLLBACK TO change")
                con.execute("RELEASE change")
        for altered in [
            body.replace(mid, mid + "0"), body.replace(did, "b" + did[1:]),
            body.replace("occupé", "disponible"), body + " Autre envoi mcp-123-ab-2.",
            body + " Perte confirmée.", body + " Blocage en cours.", body + " outcome_unknown",
            body + " Autre erreur.", body + " Message non reçu.", body + " Délai dépassé.",
            body + " Le second avis a disparu.", body.replace("reste", "échoue puis reste"),
        ]:
            with self.subTest(altered=altered):
                con.execute("UPDATE ledger SET body=? WHERE id='report'", (altered,))
                self.assertEqual(alerts(), ["silent_report:report"])
        con.execute("UPDATE ledger SET body=? WHERE id='report'", (body,))
        con.execute("DROP TABLE idempotency_records")
        self.assertEqual(alerts(), ["silent_report:report"])

    def test_silent_reports_ignores_t3_relayed_replies_and_benign_info_while_keeping_real_incidents(self) -> None:
        """Non-regression inc-20261207-5117b2e9 et inc-20261206-a3632e65."""
        now = 1_796_669_300
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "bridget.db"
            con = create_fixture_db(db)
            con.row_factory = sqlite3.Row
            con.execute(
                "CREATE TABLE ledger (id TEXT, ts INTEGER, sender TEXT, target TEXT, body TEXT)"
            )
            # Question du mainteneur a Publishr 60 s avant la reponse relais T3
            con.execute(
                "INSERT INTO ledger VALUES (?, ?, ?, ?, ?)",
                ("mcp-q1", now - 60, "maint", "publishr", "Ou se trouve le module grammaire-kit ?"),
            )
            # 1) Reponse relais T3 V1 (deja livree avec reveil direct, sans send_deliveries) -> ignoree
            con.execute(
                "INSERT INTO ledger VALUES (?, ?, ?, ?, ?)",
                (
                    "t3-b2c0c87b-5cbc-4d3a-aec9-6a87762599f0",
                    now - 10,
                    "publishr",
                    "maint",
                    "↪ Réponse à maint (relayée par Bridget) :\n\nVoici les emplacements exacts et la version 0.1.1.",
                ),
            )
            # 2) Avis informatif inter-projets (Info Kairn) sans marqueur d'erreur -> ignore
            con.execute(
                "INSERT INTO ledger VALUES (?, ?, ?, ?, ?)",
                (
                    "mcp-info-kairn",
                    now - 20,
                    "kairn",
                    "maint",
                    "Info Kairn (lot RM-30, commit 64378da) : le cote Kairn est deploye et actif en production.",
                ),
            )
            # 3) Reponse informative en intent=information apres contact recent du mainteneur -> ignoree
            con.execute(
                "INSERT INTO ledger VALUES (?, ?, ?, ?, ?)",
                ("mcp- normal-ans", now - 5, "publishr", "maint", "Les artefacts sont prets dans packages/grammaire-kit."),
            )
            # 4) Vrai signalement d'incident envoye par ce meme agent Publishr malgre l'echange recent -> DETECTE
            con.execute(
                "INSERT INTO ledger VALUES (?, ?, ?, ?, ?)",
                (
                    "mcp-real-inc-after-chat",
                    now - 4,
                    "publishr",
                    "maint",
                    "Signalement incident Bridget (projet 78.publishr) : mission deleguee en timeout.",
                ),
            )
            # 5) Vrai signalement spontane sans le mot 'Signalement' -> DETECTE
            con.execute(
                "INSERT INTO ledger VALUES (?, ?, ?, ?, ?)",
                (
                    "mcp-spontaneous-bug",
                    now - 3,
                    "fresh-agent",
                    "maint",
                    "Installation Linux x86_64 : clients check cherche Codex a /opt/homebrew/bin/codex et le declare absent.",
                ),
            )
            con.commit()

            anomalies = sentinel.detect_silent_maintainer_reports(con, "maint", now=now)
            keys = [a["key"] for a in anomalies]
            self.assertEqual(
                keys,
                [
                    "silent_report:mcp-real-inc-after-chat",
                    "silent_report:mcp-spontaneous-bug",
                ],
            )
            self.assertEqual({a["severity"] for a in anomalies}, {"blocking"})
            # 6) Signalement factuel où l'agent dit lui-même que rien n'est bloqué
            #    (inc-20261210-c48bd2cc) -> détecté, mais en gravité info.
            con.execute(
                "INSERT INTO ledger VALUES (?, ?, ?, ?, ?)",
                (
                    "mcp-factuel",
                    now - 2,
                    "fresh-agent-2",
                    "maint",
                    "Refus observé de bridget_delegate_graph, corrigé une fois ; graphe admis. Pas de panne suspectée.",
                ),
            )
            con.commit()
            anomalies = sentinel.detect_silent_maintainer_reports(con, "maint", now=now)
            factual = [a for a in anomalies if a["key"] == "silent_report:mcp-factuel"]
            self.assertEqual(len(factual), 1)
            self.assertEqual(factual[0]["severity"], "info")
            con.close()

    def test_silent_reports_ignores_automated_human_link_notices_only(self) -> None:
        """Non-regression inc-20270102-1d9ff7cb et inc-20270102-ab68a5c9."""
        now = 1_798_870_000
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "bridget.db"
            con = create_fixture_db(db)
            con.row_factory = sqlite3.Row
            con.execute(
                "CREATE TABLE ledger (id TEXT, ts INTEGER, sender TEXT, target TEXT, body TEXT)"
            )
            con.execute(
                "INSERT INTO ledger VALUES (?, ?, ?, ?, ?)",
                (
                    "ab18757f37cc4",
                    now - 20,
                    "human",
                    "maint",
                    "Bridget va actualiser sa liaison. Le tour en cours peut continuer. "
                    "Ne renvoie aucune demande pendant la reconnexion.",
                ),
            )
            con.execute(
                "INSERT INTO ledger VALUES (?, ?, ?, ?, ?)",
                (
                    "30e4764465444",
                    now - 10,
                    "human",
                    "maint",
                    "Liaison Bridget rétablie sur le Mac. Tu peux reprendre le travail restant. "
                    "Conserve le même fil et vérifie le reçu de ta mission avant tout renvoi.",
                ),
            )
            # Un vrai message humain ou d'un agent portant une panne reste détecté.
            con.execute(
                "INSERT INTO ledger VALUES (?, ?, ?, ?, ?)",
                (
                    "real-human-msg",
                    now - 5,
                    "human",
                    "maint",
                    "Erreur de connexion persistante sur le worker Mac.",
                ),
            )
            con.commit()
            anomalies = sentinel.detect_silent_maintainer_reports(con, "maint", now=now)
            self.assertEqual([a["key"] for a in anomalies], ["silent_report:real-human-msg"])
            con.close()

    def test_self_fixed_report_after_recent_contact_does_not_wake(self) -> None:
        """inc-20261222-8df4cdc2 : « refusé » dans un compte rendu de correction n'est pas un incident."""
        fixed = (
            "Vérification réelle sur le site : une demande ciblée pouvait revenir sur /bureau/. "
            "J’ai corrigé la reprise du lien, activée sur Cartae. Le compte fictif est refusé sans "
            "appel à prepare-fleet. L’entrée ordinaire demande toujours l’association. Desktop reste actif."
        )
        now = 1_797_939_250
        for body, contact, expected in (
            (fixed, True, 0),
            (fixed, False, 1),
            (fixed + " Le second lien reste bloqué.", True, 1),
            (fixed + " Pouvez-vous corriger le daemon ?", True, 1),
            ("J'ai corrigé le lien mais le daemon renvoie une erreur.", True, 1),
            ("Lot livré et activé en Bureau 1.4.14. JSON status ok/unavailable, 233 tests verts.", True, 0),
            ("Une fois livré et activé, le daemon renvoie une erreur.", True, 1),
            ("Lot livré et activé, oxlint 0 erreur, status unavailable géré.", True, 0),
            ("Lot livré et activé, mais la commande reste indisponible.", True, 1),
            ("Lot livré et activé : status unavailable.", False, 1),
            ("Le lien est refusé par le daemon.", True, 1),
            ("[Pilote DOT] Merci pour le signalement disque Cartae : ce dossier est à conserver.", True, 0),
            ("[Pilote DOT] Merci pour le signalement disque Cartae : ce dossier est à conserver.", False, 1),
            ("Merci pour le signalement. La livraison est en échec depuis.", True, 1),
            ("Signalement : le lien ne revient pas.", True, 1),
        ):
            con = sqlite3.connect(":memory:")
            con.row_factory = sqlite3.Row
            con.executescript(
                "CREATE TABLE ledger (id TEXT, ts INTEGER, sender TEXT, target TEXT, body TEXT);"
                "CREATE TABLE send_deliveries (recipient_agent TEXT, idempotency_key TEXT);"
            )
            if contact:
                con.execute("INSERT INTO ledger VALUES ('q', ?, 'maint', 'agent', 'Console active.')", (now - 600,))
            con.execute("INSERT INTO ledger VALUES ('r', ?, 'agent', 'maint', ?)", (now - 60, body))
            with self.subTest(body=body[-50:], contact=contact):
                self.assertEqual(len(sentinel.detect_silent_maintainer_reports(con, "maint", now=now)), expected)
            con.close()


if __name__ == "__main__":
    unittest.main()
