#!/usr/bin/env python3
"""Tests unitaires pour scripts/maintainer-wake.py (direct_queue, session_host, headless, coupe-circuit)."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest import mock

REG_PATH = Path(__file__).resolve().parent.parent / "incident-registry.py"
WAKE_PATH = Path(__file__).resolve().parent.parent / "maintainer-wake.py"

spec_r = importlib.util.spec_from_file_location("incident_registry_t", REG_PATH)
assert spec_r and spec_r.loader
reg = importlib.util.module_from_spec(spec_r)
spec_r.loader.exec_module(reg)

spec_w = importlib.util.spec_from_file_location("maintainer_wake_t", WAKE_PATH)
assert spec_w and spec_w.loader
wake = importlib.util.module_from_spec(spec_w)
spec_w.loader.exec_module(wake)


def make_bridget_db(path: Path, maintainer_state: str | None) -> sqlite3.Connection:
    con = sqlite3.connect(path)
    con.row_factory = sqlite3.Row
    con.execute("CREATE TABLE agent_tracking (agent_id TEXT PRIMARY KEY, snapshot TEXT NOT NULL)")
    if maintainer_state is not None:
        con.execute(
            "INSERT INTO agent_tracking VALUES ('maint-1', ?)",
            (json.dumps({"state": maintainer_state, "display_name": "Mainteneur"}),),
        )
    con.commit()
    return con


class MaintainerWakeTests(unittest.TestCase):
    def test_online_maintainer_receives_direct_queue_wake(self):
        now = 1_800_000_000
        with tempfile.TemporaryDirectory() as tmp:
            reg_con = reg.connect_db(Path(tmp) / "incidents.db")
            b_con = make_bridget_db(Path(tmp) / "bridget.db", "connected")
            try:
                inc = reg.report_incident(
                    reg_con, signature="refusal:test", build_id="b1", title="T", summary="S", now=now
                )["incident"]
                with mock.patch.object(
                    wake, "send_queue_wake", return_value={"ok": True, "intent": "queue"}
                ) as mocked:
                    res = wake.wake_or_autostart(
                        reg_con=reg_con,
                        bridget_con=b_con,
                        bridget_bin="/bin/true",
                        maintainer_id="maint-1",
                        incident_records=[inc],
                        message="Alerte",
                        build_id="b1",
                        project_root=Path(tmp),
                        now=now,
                    )
                self.assertTrue(res["ok"])
                self.assertEqual(res["mode"], "direct_queue")
                self.assertEqual(mocked.call_count, 1)
            finally:
                reg_con.close()
                b_con.close()

    def test_offline_maintainer_uses_interactive_session_host_first(self):
        now = 1_800_000_000
        with tempfile.TemporaryDirectory() as tmp:
            reg_con = reg.connect_db(Path(tmp) / "incidents.db")
            b_con = make_bridget_db(Path(tmp) / "bridget.db", None)
            try:
                inc = reg.report_incident(
                    reg_con, signature="refusal:test", build_id="b1", title="T", summary="S", now=now
                )["incident"]
                reg.host_heartbeat(
                    reg_con,
                    host_id="ui-host-1",
                    kind="interactive_ui",
                    machine_id="monordinateur",
                    projects=["bridget"],
                    ttl_secs=60,
                    now=now,
                )
                real_get = reg.get_open_request

                def accept_on_first_poll(con, req_id, now=None):
                    reg.complete_open_request(con, req_id, accepted=True, session_ref="thread-99", now=now)
                    return real_get(con, req_id, now=now)

                with mock.patch.object(wake, "_load_registry_module") as loader:
                    wrapped = reg
                    with mock.patch.object(wrapped, "get_open_request", side_effect=accept_on_first_poll):
                        loader.return_value = wrapped
                        res = wake.wake_or_autostart(
                            reg_con=reg_con,
                            bridget_con=b_con,
                            bridget_bin="/bin/true",
                            maintainer_id="maint-1",
                            incident_records=[inc],
                            message="Alerte",
                            build_id="b1",
                            project_root=Path(tmp),
                            host_wait_secs=1,
                            poll_interval_secs=0.05,
                            now=now,
                        )
                self.assertTrue(res["ok"])
                self.assertEqual(res["mode"], "session_host")
                self.assertEqual(res["session_ref"], "thread-99")
            finally:
                reg_con.close()
                b_con.close()

    def test_offline_maintainer_falls_back_to_headless_when_no_host_live(self):
        now = 1_800_000_000
        with tempfile.TemporaryDirectory() as tmp:
            reg_con = reg.connect_db(Path(tmp) / "incidents.db")
            b_con = make_bridget_db(Path(tmp) / "bridget.db", None)
            try:
                inc = reg.report_incident(
                    reg_con, signature="refusal:test", build_id="b1", title="T", summary="S", now=now
                )["incident"]
                with mock.patch.object(
                    wake, "launch_headless_maintainer", return_value={"ok": True, "session_ref": "headless-1"}
                ) as mocked:
                    res = wake.wake_or_autostart(
                        reg_con=reg_con,
                        bridget_con=b_con,
                        bridget_bin="/bin/true",
                        maintainer_id="maint-1",
                        incident_records=[inc],
                        message="Alerte",
                        build_id="b1",
                        project_root=Path(tmp),
                        now=now,
                    )
                self.assertTrue(res["ok"])
                self.assertEqual(res["mode"], "headless")
                self.assertEqual(mocked.call_count, 1)
            finally:
                reg_con.close()
                b_con.close()

    def test_stale_connected_snapshot_overridden_by_live_unobserved_triggers_autostart(self):
        """Si la fiche SQLite dit connected mais le daemon live dit unobserved, le mainteneur est bien relance."""
        now = 1_800_000_000
        with tempfile.TemporaryDirectory() as tmp:
            reg_con = reg.connect_db(Path(tmp) / "incidents.db")
            b_con = make_bridget_db(Path(tmp) / "bridget.db", "connected")
            try:
                inc = reg.report_incident(
                    reg_con, signature="refusal:test", build_id="b1", title="T", summary="S", now=now
                )["incident"]
                with mock.patch.object(
                    wake, "launch_headless_maintainer", return_value={"ok": True, "session_ref": "headless-live"}
                ) as mocked:
                    res = wake.wake_or_autostart(
                        reg_con=reg_con,
                        bridget_con=b_con,
                        bridget_bin="/bin/true",
                        maintainer_id="maint-1",
                        incident_records=[inc],
                        message="Alerte",
                        build_id="b1",
                        project_root=Path(tmp),
                        now=now,
                        live_agents={"maint-1": {"state": "unobserved", "display_name": "Mainteneur"}},
                    )
                self.assertTrue(res["ok"])
                self.assertEqual(res["mode"], "headless")
                self.assertEqual(mocked.call_count, 1)
            finally:
                reg_con.close()
                b_con.close()


if __name__ == "__main__":
    unittest.main()
