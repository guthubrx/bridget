#!/usr/bin/env python3
"""Tests unitaires pour scripts/post-delivery.py (Git conservateur, rotation DB, notifications)."""
import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest import mock


SCRIPT_PATH = Path(__file__).resolve().parent.parent / "post-delivery.py"
SPEC = importlib.util.spec_from_file_location("post_delivery", SCRIPT_PATH)
assert SPEC and SPEC.loader
post_delivery = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(post_delivery)


def _git(cwd: Path, *args: str) -> str:
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "Test",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "Test",
        "GIT_COMMITTER_EMAIL": "test@example.com",
    }
    res = subprocess.run(["git", *args], cwd=str(cwd), capture_output=True, text=True, env=env)
    assert res.returncode == 0, f"git {args}: {res.stderr}"
    return res.stdout.strip()


class PostDeliveryTests(unittest.TestCase):
    def test_git_cleanup_removes_only_merged_branches_and_preserves_unmerged_and_untracked(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir()
            _git(repo, "init", "-b", "main")
            (repo / "a.txt").write_text("base\n", encoding="utf-8")
            _git(repo, "add", "a.txt")
            _git(repo, "commit", "-m", "base")

            # Branche fusionnée dans main -> doit être retirée.
            _git(repo, "checkout", "-b", "feat-merged")
            (repo / "m.txt").write_text("merged\n", encoding="utf-8")
            _git(repo, "add", "m.txt")
            _git(repo, "commit", "-m", "merged work")
            _git(repo, "checkout", "main")
            _git(repo, "merge", "--ff-only", "feat-merged")

            # Branche non fusionnée -> doit être préservée.
            _git(repo, "checkout", "-b", "feat-wip")
            (repo / "wip.txt").write_text("wip\n", encoding="utf-8")
            _git(repo, "add", "wip.txt")
            _git(repo, "commit", "-m", "wip work")
            _git(repo, "checkout", "main")

            # Fichier non suivi -> doit être préservé et signalé.
            untracked = repo / "notes-local.txt"
            untracked.write_text("garder\n", encoding="utf-8")

            report = post_delivery.check_and_clean_local_git(repo, prune_remotes=False)
            self.assertEqual(report["removed_branches"], ["feat-merged"])
            self.assertEqual(
                report["preserved_branches"],
                [{"branch": "feat-wip", "reason": "non_fusionnee"}],
            )
            self.assertTrue(untracked.exists())
            self.assertTrue(any("notes-local.txt" in x for x in report["untracked_or_dirty_preserved"]))

    def test_worktree_cleanup_removes_clean_merged_and_preserves_dirty_or_unmerged(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            repo = base / "repo"
            repo.mkdir()
            _git(repo, "init", "-b", "main")
            (repo / "a.txt").write_text("base\n", encoding="utf-8")
            _git(repo, "add", "a.txt")
            _git(repo, "commit", "-m", "base")

            wt_clean = base / "wt-clean"
            _git(repo, "worktree", "add", "-b", "br-clean", str(wt_clean), "main")

            wt_dirty = base / "wt-dirty"
            _git(repo, "worktree", "add", "-b", "br-dirty", str(wt_dirty), "main")
            (wt_dirty / "untracked.txt").write_text("ne pas supprimer\n", encoding="utf-8")

            report = post_delivery.check_and_clean_local_git(repo, prune_remotes=False)
            self.assertFalse(wt_clean.exists())
            self.assertTrue(wt_dirty.exists())
            self.assertIn(str(wt_clean.resolve()), [str(Path(p).resolve()) for p in report["removed_worktrees"]])
            self.assertIn("br-clean", report["removed_branches"])
            self.assertTrue(any(item["reason"] == "modifications_ou_non_suivis" for item in report["preserved_worktrees"]))

    def test_rotate_db_backups_keeps_three_newest_and_reports_freed_bytes(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp)
            live_db = cache / "bridget.db"
            live_db.write_bytes(b"LIVE" * 100)
            for idx in range(5):
                bak = cache / f"bridget.db.before-{396 + idx}-test.bak"
                bak.write_bytes(b"X" * 1000)
                os.utime(bak, (1000 + idx, 1000 + idx))

            res = post_delivery.rotate_db_backups_in_dir(cache, keep=3)
            self.assertEqual(
                res["kept"],
                [
                    "bridget.db.before-400-test.bak",
                    "bridget.db.before-399-test.bak",
                    "bridget.db.before-398-test.bak",
                ],
            )
            self.assertEqual(len(res["removed"]), 2)
            self.assertEqual(res["freed_bytes"], 2000)
            self.assertTrue(live_db.exists())

    def test_notifications_use_queue_for_waiting_and_information_for_passive(self):
        calls: list[list[str]] = []

        def fake_run(argv, **kwargs):
            calls.append(argv)
            return subprocess.CompletedProcess(argv, 0, stdout='{"status":"ok"}', stderr="")

        with mock.patch.object(post_delivery, "run_cmd", side_effect=fake_run):
            out = post_delivery.send_notifications(
                waiting_agents=["agent-waiting-1"],
                info_agents=["agent-info-1"],
                message="Correctif 400 activé.",
                reason="Retour mainteneur Bridget",
            )
        self.assertIsNone(out["reminder"])
        self.assertEqual(len(calls), 2)
        self.assertIn("queue", calls[0])
        self.assertIn("agent-waiting-1", calls[0])
        self.assertIn("information", calls[1])
        self.assertIn("agent-info-1", calls[1])

        empty = post_delivery.send_notifications(
            waiting_agents=[],
            info_agents=[],
            message=None,
            reason=None,
        )
        self.assertIsNotNone(empty["reminder"])


if __name__ == "__main__":
    unittest.main()
