#!/usr/bin/env python3
"""Non-regression: compactage sans perte des packfiles accumules par prepare-project.py."""
import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "prepare-project.py"
SPEC = importlib.util.spec_from_file_location("prepare_project_pack", SCRIPT)
assert SPEC and SPEC.loader
prep = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(prep)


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


class PrepareProjectPackCompactionTests(unittest.TestCase):
    def test_compact_packfiles_merges_duplicate_bundle_packs_without_losing_detached_commits(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            src = base / "source"
            src.mkdir()
            _git(src, "init", "-b", "main")
            (src / "payload.bin").write_bytes(b"0123456789abcdef" * 4096)
            _git(src, "add", "payload.bin")
            _git(src, "commit", "-m", "base")

            repo = base / "repository"
            _git(base, "clone", str(src), str(repo))

            detached_commits: list[str] = []
            for idx in range(5):
                (src / "tick.txt").write_text(f"tick-{idx}\n", encoding="utf-8")
                _git(src, "add", "tick.txt")
                _git(src, "commit", "-m", f"tick {idx}")
                sha = _git(src, "rev-parse", "HEAD")
                detached_commits.append(sha)
                bundle = base / f"b-{idx}.bundle"
                _git(src, "bundle", "create", str(bundle), "HEAD")
                prep.git(
                    repo,
                    "fetch",
                    "--no-tags",
                    "--no-write-fetch-head",
                    "--no-recurse-submodules",
                    str(bundle),
                    "HEAD",
                    phase="bundle_import",
                )

            pack_dir = repo / ".git" / "objects" / "pack"
            self.assertGreaterEqual(len(list(pack_dir.glob("*.pack"))), 5)

            # Sous le seuil : aucun repack inutile.
            self.assertFalse(prep.compact_packfiles_if_needed(repo, threshold=10))
            self.assertGreaterEqual(len(list(pack_dir.glob("*.pack"))), 5)

            # Au seuil : compactage sans perte en 1 pack, tous les commits detaches preserves.
            self.assertTrue(prep.compact_packfiles_if_needed(repo, threshold=5))
            self.assertLessEqual(len(list(pack_dir.glob("*.pack"))), 1)
            for sha in detached_commits:
                self.assertEqual(_git(repo, "cat-file", "-t", sha), "commit")

    def test_compact_packfiles_is_best_effort_on_non_git_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertFalse(prep.compact_packfiles_if_needed(Path(tmp), threshold=2))


if __name__ == "__main__":
    unittest.main()
