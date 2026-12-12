"""Contrats locaux, aucune admission sur la flotte."""

from pathlib import Path
from tempfile import TemporaryDirectory
import hashlib
import unittest
import sys
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "skills/bridget/scripts"))
from kairn import Cycle, rank, digest, save


def board(name, priority=3, minimum=0):
    return {
        "project": name,
        "reglages": {"priorite": priority, "minimum": minimum, "places": 2},
        "prises": [],
        "propositions": [
            {"id": "lot", "priorite": "P2", "attente": "", "niveau": "standard"}
        ],
    }


class Coordination(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.native = Mock()
        self.cycle = Cycle({"a": self.root}, "chef", self.root, self.native)
        self.cycle.write = Mock()
        self.b = board("a")
        self.p = {
            "acteur": "chef",
            "niveau": "leger",
            "id": "lot",
            "cle": "kairn-" + "a" * 32,
            "demande": "f" * 64,
            "etat": "envoi",
            "aReprendre": True,
            "presence": False,
        }

    def test_origins_are_limited_to_the_subprocess(self):
        from unittest.mock import patch
        import os, json

        before = os.environ.get("ROADMAP_ORIGIN")
        with patch(
            "kairn.subprocess.run",
            return_value=Mock(returncode=0, stdout=json.dumps(self.b)),
        ) as call:
            self.cycle.probe()
            self.assertEqual(call.call_count, 2)
            for record in call.call_args_list:
                self.assertEqual(record.kwargs["env"]["ROADMAP_ORIGIN"], "probe")
                self.assertEqual(record.kwargs["env"]["ROADMAP_ACTOR"], "chef")
            self.b["propositions"] = []
            call.return_value.stdout = json.dumps(self.b)
            for apply, collect, source in [
                (False, False, "simulation"),
                (True, False, "coordinator"),
                (False, True, "collect"),
            ]:
                self.cycle.run(2, False, apply, False, collect)
                self.assertEqual(call.call_args.kwargs["env"]["ROADMAP_ORIGIN"], source)
        self.assertEqual(os.environ.get("ROADMAP_ORIGIN"), before)

    def test_capacity_and_quota(self):
        a, b = self.b, board("b", 5)
        self.assertEqual(rank([a, b], 1)[0], b)
        a["reglages"]["minimum"] = 1
        self.assertEqual(rank([a, b], 1)[0], a)
        self.assertIsNone(rank([a, b], 1, True))
        b["propositions"][0]["priorite"] = "P0"
        self.assertEqual(rank([a, b], 1, True)[0], b)
        b["prises"] = [self.p]
        self.assertIsNone(rank([a, b], 1))

    def test_unknown_does_not_dispatch_twice(self):
        self.assertIn("incertaine", self.cycle.reconcile(self.b, self.p)["etat"])
        self.native.request.assert_not_called()
        self.cycle.write.assert_not_called()

    def test_stored_receipt_avoids_dispatch(self):
        save(
            self.root / (self.p["cle"] + ".receipt.json"),
            {"detail": {"execution": {"task_id": "one"}}},
        )
        self.cycle.write.return_value = {
            "prise": dict(self.p, etat="en_cours", mission="one")
        }
        self.native.request.return_value = {"task_id": "one", "work_state": "working"}
        self.assertEqual(self.cycle.reconcile(self.b, self.p)["etat"], "working")
        self.native.request.assert_called_once_with(
            "bridget_task_status", {"task_id": "one"}
        )

    def test_probe_is_stable_until_change(self):
        self.b["prises"] = [dict(self.p, etat="en_cours", mission="one")]
        self.cycle.cli = Mock(
            side_effect=lambda pid, cmd, *args: self.b if cmd == "auto" else "base"
        )
        self.native.request.return_value = {"task_id": "one", "work_state": "working"}
        first = self.cycle.probe()
        self.assertEqual(first, self.cycle.probe())
        self.native.request.return_value.update(work_state="result_available")
        self.assertNotEqual(first, self.cycle.probe())
        self.cycle.write.assert_not_called()

    def test_no_foreign_results(self):
        p = dict(self.p, mission="one")
        with self.assertRaises(ValueError):
            self.cycle.finish(
                self.b,
                p,
                {
                    "task_id": "one",
                    "roadmap_ref": {"project_id": "b", "item_id": "lot"},
                },
            )
        with self.assertRaises(ValueError):
            self.cycle.admission(
                self.b, p, {"request_id": "mismatch", "task_id": "other"}, digest({})
            )
        self.cycle.write.assert_not_called()

    def test_local_report_does_not_certify_the_business_result(self):
        from unittest.mock import patch

        p = dict(self.p, mission="local", niveau="programme")
        self.cycle.write.return_value = {"prise": dict(p, etat="a_verifier")}
        with patch("kairn.git", side_effect=["base", "M rapport"]):
            self.cycle.local(
                self.b, p, {"cwd": str(self.root), "base": "base", "operation": "git"}
            )
        self.cycle.write.assert_called_once()
        self.assertEqual(self.cycle.write.call_args.args[1], "result")
        self.assertEqual(self.cycle.write.call_args.args[2]["jetons"], 0)

    def test_collect_never_starts_another_job(self):
        self.cycle.cli = Mock(return_value=self.b)
        self.cycle.perform = Mock()
        self.assertFalse(self.cycle.run(2, False, False, False, collect=True)["choix"])
        self.cycle.perform.assert_not_called()

    def test_summary_is_bound_to_source(self):
        file = self.root / "notes"
        file.write_text("base")
        row = {
            "source": "notes",
            "empreinte": hashlib.sha256(file.read_bytes()).hexdigest(),
        }
        self.assertEqual(self.cycle.source("a", row), row)
        file.write_text("changement")
        with self.assertRaises(ValueError):
            self.cycle.source("a", row)


if __name__ == "__main__":
    unittest.main()
