#!/usr/bin/env python3
"""Tests unitaires pour scripts/post-delivery.py (Git conservateur, rotation DB, notifications)."""
import fcntl
import hashlib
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
    def test_delivery362_no_confirmation_or_cleanup_after_sync_failure(self):
        for state in ("error", "preserved_dirty"):
            with self.subTest(state=state), tempfile.TemporaryDirectory() as tmp, \
                 mock.patch.object(post_delivery, "check_and_clean_local_git", return_value={}), \
                 mock.patch.object(post_delivery, "sync_master_repo", return_value={"status": state}), \
                 mock.patch.object(post_delivery, "clean_local_reproducible_caches", side_effect=AssertionError), \
                 mock.patch.object(post_delivery, "send_notifications", side_effect=AssertionError):
                result = post_delivery.run_post_delivery(repo_root=Path(tmp), waiting_agents=["a"],
                                                         notify_message="Disponible")
                self.assertEqual(result["notifications"]["sent"], [])
                self.assertEqual(result["git_master"]["status"], state)
                self.assertEqual(result["total_freed_bytes"], 0)

    def test_pression362_ne_purge_pas_target_si_observation_incomplete(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            profile = root / "target/debug"
            (profile / "deps").mkdir(parents=True)
            (profile / ".cargo-lock").touch()
            proof = profile / "deps/avant"
            proof.write_bytes(b"preuve")
            with mock.patch.object(tempfile, "gettempdir", return_value=str(root)), \
                 mock.patch.object(post_delivery, "run_cmd", return_value=subprocess.CompletedProcess([], 1, "", "erreur")), \
                 mock.patch.object(post_delivery.build_cache, "busy_paths", return_value=None):
                result = post_delivery.clean_local_reproducible_caches(root, clean_target=True)
            self.assertTrue(proof.is_file())
            self.assertEqual(result["freed_bytes"], 0)
            self.assertTrue(result["preserved"])

    def test_pression362_preserve_autre_livraison_et_preuves(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            foreign = root / "bridget-linux-autre"
            foreign.write_bytes(b"autre livraison")
            link = root / "bridget-macos-indirect"
            link.symlink_to(foreign)
            note = root / "scripts/__pycache__/resultat"
            note.parent.mkdir(parents=True)
            note.write_bytes(b"preuve")
            with mock.patch.object(tempfile, "gettempdir", return_value=str(root)):
                result = post_delivery.clean_local_reproducible_caches(root, temp_bin_paths=[link])
            self.assertTrue(foreign.is_file())
            self.assertTrue(note.is_file())
            self.assertEqual(result["freed_bytes"], 0)

    def test_pression362_simulation_verrou_et_intermediaires_seuls(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            profile = root / "target/debug"
            (profile / "deps").mkdir(parents=True)
            lock = profile / ".cargo-lock"
            lock.touch()
            executable = profile / "bridget"
            executable.write_bytes(b"binaire")
            intermediate = profile / "deps/test"
            intermediate.write_bytes(b"cache")
            other = root / "target/resultat"
            other.write_bytes(b"preuve")
            staging = root / "bridget-macos-exemple"
            staging.write_bytes(b"actif")
            with mock.patch.object(tempfile, "gettempdir", return_value=str(root)), \
                 mock.patch.object(post_delivery.build_cache, "busy_paths", return_value=[staging]):
                def clean(dry=False):
                    return post_delivery.clean_local_reproducible_caches(
                        root, clean_target=True, dry_run=dry, temp_bin_paths=[staging])
                simulated = clean(True)
                self.assertEqual(simulated["eligible_bytes"], 5)
                self.assertEqual(simulated["freed_bytes"], 0)
                self.assertTrue(intermediate.exists())
                with lock.open("r+") as token:
                    fcntl.flock(token, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    self.assertEqual(clean()["freed_bytes"], 0)
                    self.assertTrue(intermediate.exists())
                self.assertEqual(clean()["freed_bytes"], 5)
                self.assertFalse(intermediate.exists())
                self.assertTrue(all(x.is_file() for x in (lock, executable, other, staging)))
                self.assertEqual(clean()["freed_bytes"], 0)

    def test_prune_only_expired_orphan_markers(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            _git(repo, "init", "-b", "main")
            _git(repo, "commit", "--allow-empty", "-m", "base")
            directory = repo / ".git" / "bridget-resume"
            directory.mkdir()
            existing = directory / hashlib.sha256(b"main").hexdigest()
            expired = directory / ("a" * 64)
            recent = directory / ("b" * 64)
            link = directory / ("c" * 64)
            invalid = directory / ("z" * 64)
            for marker in (existing, expired, recent, invalid):
                marker.write_text("86400", encoding="ascii")
                if marker != recent:
                    os.utime(marker, (1, 1))
            link.symlink_to(existing)
            post_delivery.check_and_clean_local_git(repo, prune_remotes=False, dry_run=True)
            self.assertTrue(expired.exists())
            post_delivery.check_and_clean_local_git(repo, prune_remotes=False)
            self.assertEqual(set(directory.iterdir()), {existing, recent, link, invalid})

    def test_retained_conversation_branch_survives_checkout_removal(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            _git(repo, "init", "-b", "main")
            _git(repo, "commit", "--allow-empty", "-m", "base")
            branch = "bridget/abcd1234"
            _git(repo, "branch", branch)
            marker = repo / ".git" / "bridget-resume" / hashlib.sha256(branch.encode()).hexdigest()
            marker.parent.mkdir()
            marker.write_text(str(30 * 86400), encoding="ascii")
            report = post_delivery.check_and_clean_local_git(repo, prune_remotes=False)
            self.assertEqual(report["removed_branches"], [])
            self.assertEqual(report["preserved_branches"][0]["reason"], "reprise_conversation")
            os.utime(marker, (1, 1))
            report = post_delivery.check_and_clean_local_git(repo, prune_remotes=False)
            self.assertEqual(report["removed_branches"], [branch])
            self.assertFalse(marker.exists())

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

            wt_fresh = base / "wt-fresh"
            _git(repo, "worktree", "add", "-b", "br-fresh", str(wt_fresh), "main")
            os.utime(wt_clean / ".git", (1, 1))

            report = post_delivery.check_and_clean_local_git(repo, prune_remotes=False)
            # Lot pris à l'instant, encore sans commit : ni dossier ni branche retirés.
            self.assertTrue(wt_fresh.exists())
            self.assertNotIn("br-fresh", report["removed_branches"])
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

    def test_compact_project_packs_repacks_when_threshold_reached_losslessly(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            src = base / "source"
            src.mkdir()
            _git(src, "init", "-b", "main")
            (src / "blob.bin").write_bytes(b"ABCD" * 4096)
            _git(src, "add", "blob.bin")
            _git(src, "commit", "-m", "initial")

            projects_dir = base / "bridget-projects"
            repo = projects_dir / "auto-demo" / "repository"
            repo.parent.mkdir(parents=True)
            _git(projects_dir / "auto-demo", "clone", str(src), str(repo))

            detached_sha = None
            for idx in range(4):
                (src / "step.txt").write_text(f"step-{idx}\n", encoding="utf-8")
                _git(src, "add", "step.txt")
                _git(src, "commit", "-m", f"step {idx}")
                bundle = base / f"step-{idx}.bundle"
                _git(src, "bundle", "create", str(bundle), "HEAD")
                _git(
                    repo,
                    "-c",
                    "gc.auto=0",
                    "-c",
                    "maintenance.auto=false",
                    "fetch",
                    "--no-tags",
                    "--no-write-fetch-head",
                    str(bundle),
                    "HEAD",
                )
                if idx == 1:
                    detached_sha = _git(src, "rev-parse", "HEAD")

            pack_dir = repo / ".git" / "objects" / "pack"
            packs_before = list(pack_dir.glob("*.pack"))
            self.assertGreaterEqual(len(packs_before), 4)

            dry = post_delivery.compact_project_packs_in_dir(projects_dir, threshold=4, dry_run=True)
            self.assertEqual(len(dry["compacted"]), 1)
            self.assertEqual(dry["compacted"][0]["status"], "dry_run")
            self.assertEqual(len(list(pack_dir.glob("*.pack"))), len(packs_before))

            res = post_delivery.compact_project_packs_in_dir(projects_dir, threshold=4, dry_run=False)
            self.assertEqual(len(res["compacted"]), 1)
            self.assertEqual(res["compacted"][0]["status"], "compacted")
            self.assertLessEqual(res["compacted"][0]["packs_after"], 1)
            # Commit non reference toujours intact (repack -A -d sans perte).
            assert detached_sha is not None
            self.assertEqual(_git(repo, "cat-file", "-t", detached_sha), "commit")


if __name__ == "__main__":
    unittest.main()
