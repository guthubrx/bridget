"""Tests Python 3.9+ pour la spécification 312 (Lot 1a — travaux lourds hors poste)."""
import contextlib
import fcntl
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "build.py"
spec = importlib.util.spec_from_file_location("bridget_build_312", SCRIPT)
build = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build)


class HeavyWork312Tests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="bridget-hw312-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()

    def test_reserved_host_refuses_before_work_and_releases_lease(self):
        stop = self.root / "dot-calcul.stop"
        stop.touch()
        with patch.object(Path, "home", return_value=self.root), \
             patch.object(build, "maintain_build_caches") as clean, \
             patch.object(build, "_release_lease_safely") as release, \
             patch.object(build.subprocess, "run") as run:
            code = build.run_local_cargo(self.root, ["test"], lease_id="bail")
        self.assertEqual(code, 2)
        clean.assert_not_called()
        run.assert_not_called()
        release.assert_called_once_with("bail")
        self.assertTrue(stop.is_file())

    def test_berges_respects_common_lock_and_rechecks_after_maintenance(self):
        lock = self.root / "dss-tour.verrou"
        lock.write_text("conserver")
        stop = self.root / "dot-calcul.stop"
        with patch.object(Path, "home", return_value=self.root), \
             patch.object(build.platform, "node", return_value="Berges.local"), \
             patch.object(build, "configure_build_target", return_value=None), \
             patch.object(build, "maintain_build_caches", return_value=[]) as clean, \
             patch.object(build.subprocess, "run") as run, lock.open() as peer:
            fcntl.flock(peer, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(build.run_local_cargo(self.root, ["build"]), 2)
            fcntl.flock(peer, fcntl.LOCK_UN)
            clean.side_effect = lambda *_: stop.touch() or []
            self.assertEqual(build.run_local_cargo(self.root, ["build"]), 2)
            run.assert_not_called()
            stop.unlink()
            clean.side_effect = None

            def check_lock(*args, **kwargs):
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(peer, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return subprocess.CompletedProcess(args, 17)

            run.side_effect = check_lock
            self.assertEqual(build.run_local_cargo(self.root, ["build"]), 17)
            fcntl.flock(peer, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.assertEqual(lock.read_text(), "conserver")

    def test_local_m1_uses_fleet_name_and_refuses_exclusion_even_for_tests(self):
        config = self.root / ".cache/bridget-core/update-host.json"
        config.parent.mkdir(parents=True)
        config.write_text('{"host":"macbook-m1"}')
        status = {"configured": True, "machines": [{"machine_id": "macbook-m1", "role": "exclue"}]}
        with patch.object(Path, "home", return_value=self.root), \
             patch.object(sys, "platform", "darwin"), \
             patch.object(build.platform, "node", return_value="macbook-pro-de-moi.home"), \
             patch.object(build, "call_bridget_heavy_work", return_value=(True, status)), \
             patch.object(build, "configure_build_target", return_value=None), \
             patch.object(build, "maintain_build_caches", return_value=[]), \
             patch.object(build.subprocess, "run") as run:
            self.assertEqual(build.run_local_cargo(self.root, ["test"]), 2)
            run.assert_not_called()
            status["machines"][0]["role"] = "ouverte"
            run.return_value.returncode = 0
            self.assertEqual(build.run_local_cargo(self.root, ["check", "-j8"]), 0)
            cmd = run.call_args.args[0]
            self.assertEqual(cmd[:3], ["/usr/bin/nice", "-n", "19"])
            self.assertEqual(cmd[-1], "-j4")

    def test_shared_mac_bounds_jobs_and_keeps_stricter_limits(self):
        for args, limit, expected in (
            (["-j", "9"], "10", ["-j", "4"]),
            (["--jobs=8"], "2", ["--jobs=2"]),
            (["--jobs", "1"], "6", ["--jobs", "1"]),
            (["-j=10"], "4", ["-j=4"]),
            (["-j2", "--", "-j9"], "4", ["-j2", "--", "-j9"]),
        ):
            with self.subTest(args=args):
                env = {"CARGO_BUILD_JOBS": limit}
                cmd = build.shared_mac_command(["cargo", "test", *args], env)
                self.assertEqual(cmd[3:], ["cargo", "test", *expected])
                self.assertLessEqual(int(env["CARGO_BUILD_JOBS"]), min(int(limit), 4))

    def test_guardian_limits_mac_child_without_building(self):
        guardian = self.root / "guardian.py"
        guardian.write_text(build.REMOTE_GUARDIAN_SCRIPT)
        cfg = self.root / "cfg.json"
        cfg.write_text(json.dumps({
            "work_dir": str(self.root), "archive_path": "unused",
            "cache_dir": str(self.root / "cache"), "archive_sha256": "0" * 64,
            "owner_sha": "a" * 40, "build_id": "1234567890ab", "target": "macos-arm64",
            "cargo_args": ["build"], "custom_command": [sys.executable, "-c",
                "import os; print(os.getpriority(os.PRIO_PROCESS, 0), os.getenv('CARGO_BUILD_JOBS'), "
                "file=open('observed', 'w'))"],
        }))
        env = {**os.environ, "HOME": str(self.root), "CARGO_BUILD_JOBS": "12"}
        with subprocess.Popen([sys.executable, str(guardian), str(cfg)], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, text=True, env=env) as proc:
            proc.wait(timeout=5)
            self.assertEqual(proc.returncode, 0, proc.stdout.read())
        self.assertEqual((self.root / "observed").read_text().strip(), "19 4")

    def test_guardian_checks_m1_exclusion_after_acquiring_lock(self):
        guardian = self.root / "guardian.py"
        guardian.write_text(build.REMOTE_GUARDIAN_SCRIPT)
        cfg = self.root / "cfg.json"
        marker = self.root / "started"
        cfg.write_text(json.dumps({
            "work_dir": str(self.root), "archive_path": "unused",
            "cache_dir": str(self.root / "cache"), "archive_sha256": "0" * 64,
            "owner_sha": "a" * 40, "build_id": "1234567890ab", "target": "macos-arm64",
            "machine_id": "macbook-m1", "cargo_args": ["build"],
            "custom_command": ["touch", str(marker)],
        }))
        cli = self.root / "bridget"
        cli.write_text("#!/bin/sh\necho '{\"configured\":true,\"machines\":["
                       "{\"machine_id\":\"macbook-m1\",\"role\":\"exclue\"}]}'\n")
        cli.chmod(0o700)
        env = {**os.environ, "HOME": str(self.root), "BRIDGET_BIN": str(cli)}
        with subprocess.Popen([sys.executable, str(guardian), str(cfg)], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, text=True, env=env) as proc:
            proc.wait(timeout=5)
            self.assertIn("macbook-m1 exclu", proc.stdout.read())
        self.assertFalse(marker.exists())

    def test_remote_guardian_respects_stop_file(self):
        (self.root / "dot-calcul.stop").touch()
        guardian = self.root / "guardian.py"
        guardian.write_text(build.REMOTE_GUARDIAN_SCRIPT)
        cfg = self.root / "cfg.json"
        marker = self.root / "started"
        cfg.write_text(json.dumps({
            "work_dir": str(self.root), "archive_path": "unused",
            "cache_dir": str(self.root / "cache"), "archive_sha256": "0" * 64,
            "owner_sha": "a" * 40, "build_id": "1234567890ab", "target": "macos-arm64",
            "cargo_args": ["build"], "custom_command": ["touch", str(marker)],
        }))
        with subprocess.Popen([sys.executable, str(guardian), str(cfg)], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, text=True, env={**os.environ, "HOME": str(self.root)}) as proc:
            proc.wait(timeout=5)
            self.assertIn("dot-calcul.stop", proc.stdout.read())
        self.assertFalse(marker.exists())

    def _init_git_repo_with_remote(self):
        bare = self.root / "remote.git"
        subprocess.run(["git", "init", "--bare", "-b", "main", str(bare)], check=True, capture_output=True)
        repo = self.root / "repo"
        repo.mkdir()
        env = {
            **os.environ,
            "GIT_AUTHOR_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "test@example.com",
            "GIT_COMMITTER_NAME": "Test",
            "GIT_COMMITTER_EMAIL": "test@example.com",
        }
        subprocess.run(["git", "-C", str(repo), "init", "-b", "main"], check=True, capture_output=True, env=env)
        subprocess.run(["git", "-C", str(repo), "remote", "add", "origin", str(bare)], check=True, capture_output=True, env=env)
        (repo / "README.md").write_text("hello\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "README.md"], check=True, capture_output=True, env=env)
        subprocess.run(["git", "-C", str(repo), "commit", "-m", "root"], check=True, capture_output=True, env=env)
        subprocess.run(["git", "-C", str(repo), "push", "-u", "origin", "main"], check=True, capture_output=True, env=env)
        return repo, bare, env

    def test_rmtree_no_follow_removes_tree_and_refuses_symlink(self):
        parent = self.root / "parent"
        parent.mkdir()
        victim = self.root / "outside"
        victim.mkdir()
        (victim / "keep.txt").write_text("precious", encoding="utf-8")

        target = parent / "deps"
        (target / "nested").mkdir(parents=True)
        (target / "nested" / "file.o").write_bytes(b"abc")
        (target / "link_to_victim").symlink_to(victim, target_is_directory=True)

        pfd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            build.rmtree_no_follow(pfd, "deps")
        finally:
            os.close(pfd)

        self.assertFalse(target.exists())
        self.assertEqual((victim / "keep.txt").read_text(encoding="utf-8"), "precious")

        # Un dossier racine qui est un lien symbolique est refusé par O_NOFOLLOW.
        (parent / "sym_dir").symlink_to(victim, target_is_directory=True)
        pfd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            with self.assertRaises(OSError):
                build.rmtree_no_follow(pfd, "sym_dir")
        finally:
            os.close(pfd)
        self.assertEqual((victim / "keep.txt").read_text(encoding="utf-8"), "precious")

    def test_block_digest_matches_sha256(self):
        sample = self.root / "blob.bin"
        payload = b"0123456789abcdef" * 10000
        sample.write_bytes(payload)
        self.assertEqual(build.digest(sample), hashlib.sha256(payload).digest())

    def test_canonical_owner_and_legacy_dual_recognition_in_owned_staging(self):
        repo, _bare, _env = self._init_git_repo_with_remote()
        cache = self.root / "cache"
        cache.mkdir(mode=0o700)
        root_sha = build.canonical_owner_id(repo)
        self.assertIsNotNone(root_sha)
        self.assertEqual(len(root_sha), 40)
        legacy = build.owner_id(repo)
        self.assertNotEqual(root_sha, legacy)

        stage_canon = cache / "bridget-build-canon"
        stage_canon.mkdir(mode=0o700)
        (stage_canon / build.OWNER).write_text(json.dumps({"version": 1, "repo": root_sha}), encoding="utf-8")

        stage_legacy = cache / "bridget-build-legacy"
        stage_legacy.mkdir(mode=0o700)
        (stage_legacy / build.OWNER).write_text(json.dumps({"version": 1, "repo": legacy}), encoding="utf-8")

        stage_other = cache / "bridget-build-other"
        stage_other.mkdir(mode=0o700)
        (stage_other / build.OWNER).write_text(json.dumps({"version": 1, "repo": "f" * 40}), encoding="utf-8")

        with patch.object(build, "BUILD_SETTINGS", self.root / "absent.json"), \
             patch.object(build, "staging_parent", return_value=cache):
            found = set(build.owned_staging(repo))
            self.assertEqual(found, {stage_canon, stage_legacy})
            # remote_cache_root sans build.json -> staging_parent()
            self.assertEqual(build.remote_cache_root(), cache)

        # Avec BRIDGET_BUILD_OWNER sur un dossier sans .git
        no_git = self.root / "extracted"
        no_git.mkdir()
        with patch.dict(os.environ, {"BRIDGET_BUILD_OWNER": root_sha}):
            self.assertEqual(build.canonical_owner_id(no_git), root_sha)

        # Avec build.json invalide -> refus sans repli
        bad_settings = self.root / "bad-build.json"
        bad_settings.write_text("{invalid", encoding="utf-8")
        bad_settings.chmod(0o600)
        with patch.object(build, "BUILD_SETTINGS", bad_settings):
            with self.assertRaises(ValueError):
                build.remote_cache_root()

    def test_local_target_guard_and_foreign_output_path(self):
        ok_mac, _ = build.check_local_target_compatible("macos-arm64", host_platform="darwin", host_machine="arm64")
        self.assertTrue(ok_mac)

        ok_linux_on_mac, msg = build.check_local_target_compatible(
            "linux-x86_64-glibc2.36", host_platform="darwin", host_machine="arm64"
        )
        self.assertFalse(ok_linux_on_mac)
        self.assertIn("--host", msg)

        ok_old_glibc, _ = build.check_local_target_compatible(
            "linux-x86_64-glibc2.36", host_platform="linux", host_machine="x86_64", host_glibc=(2, 36)
        )
        self.assertTrue(ok_old_glibc)

        ok_new_glibc, msg_glibc = build.check_local_target_compatible(
            "linux-x86_64-glibc2.36", host_platform="linux", host_machine="x86_64", host_glibc=(2, 39)
        )
        self.assertFalse(ok_new_glibc)
        self.assertIn("2.39 > 2.36", msg_glibc)

        # Chemin binaire natif vs cible étrangère (§7.12)
        target_dir = self.root / "target"
        with patch.dict(os.environ, {"CARGO_TARGET_DIR": str(target_dir)}):
            native_path, is_native = build.resolve_local_output_binary_path(
                self.root, ["build", "--release"], "macos-arm64", "macos-arm64"
            )
            foreign_path, is_foreign_native = build.resolve_local_output_binary_path(
                self.root, ["build", "--release"], "linux-x86_64-glibc2.36", "macos-arm64"
            )
        self.assertTrue(is_native)
        self.assertEqual(native_path, target_dir / "release/bridget")
        self.assertFalse(is_foreign_native)
        self.assertEqual(foreign_path, target_dir / "linux-x86_64-glibc2.36/release/bridget")

    def test_git_source_validation_clean_pushed_dirty_unpushed_and_untracked(self):
        repo, _bare, env = self._init_git_repo_with_remote()
        info = build.validate_git_source_for_offload(repo)
        self.assertEqual(len(info["sha12"]), 12)
        self.assertEqual(info["untracked"], [])

        # Fichier non suivi : autorisé mais signalé (et absent de l'archive).
        (repo / "scratch.txt").write_text("temp\n", encoding="utf-8")
        info_u = build.validate_git_source_for_offload(repo)
        self.assertEqual(info_u["untracked"], ["scratch.txt"])
        tar_path = self.root / "out.tar"
        build.create_git_archive(repo, info_u["head_sha"], tar_path)
        tar_list = subprocess.run(["tar", "-tf", str(tar_path)], capture_output=True, text=True, check=True).stdout
        self.assertIn("README.md", tar_list)
        self.assertNotIn("scratch.txt", tar_list)
        (repo / "scratch.txt").unlink()

        # Fichier suivi modifié : refusé.
        (repo / "README.md").write_text("dirty\n", encoding="utf-8")
        with self.assertRaises(ValueError) as ctx_dirty:
            build.validate_git_source_for_offload(repo)
        self.assertIn("--local", str(ctx_dirty.exception))

        # Commit non poussé : refusé.
        subprocess.run(["git", "-C", str(repo), "commit", "-am", "local only"], check=True, capture_output=True, env=env)
        with self.assertRaises(ValueError) as ctx_unpushed:
            build.validate_git_source_for_offload(repo)
        self.assertIn("ancêtre", str(ctx_unpushed.exception))

    def test_ssh_relative_home_file_checks_0600_and_no_symlink(self):
        fake_home = self.root / "home"
        ssh_dir = fake_home / ".ssh"
        ssh_dir.mkdir(parents=True, mode=0o700)
        key = ssh_dir / "id_ed25519"
        key.write_text("dummy", encoding="utf-8")
        key.chmod(0o600)
        kh = ssh_dir / "known_hosts"
        kh.write_text("host ssh-ed25519 AAAA\n", encoding="utf-8")
        kh.chmod(0o600)

        cmd = build.ssh_command_prefix(
            {
                "host": "macbook-m1.local",
                "user": "moi",
                "port": 22,
                "identity_rel": ".ssh/id_ed25519",
                "known_hosts_rel": ".ssh/known_hosts",
            },
            home=fake_home,
        )
        self.assertIn("ForwardAgent=no", cmd)
        self.assertIn("BatchMode=yes", cmd)
        self.assertIn("/dev/null", cmd)

        # Droits trop larges refusés.
        key.chmod(0o644)
        with self.assertRaises(ValueError):
            build.validate_relative_home_file(".ssh/id_ed25519", home=fake_home)
        key.chmod(0o600)

        # Traversée .. refusée.
        with self.assertRaises(ValueError):
            build.validate_relative_home_file("../outside", home=fake_home)

        # Lien symbolique refusé.
        sym = ssh_dir / "sym_key"
        sym.symlink_to(key)
        with self.assertRaises(ValueError):
            build.validate_relative_home_file(".ssh/sym_key", home=fake_home)

    def _trial_guardian(self, code, **settings):
        guardian = self.root / "guardian.py"
        guardian.write_text(build.REMOTE_GUARDIAN_SCRIPT)
        cache = self.root / "cache"
        cache.mkdir(mode=0o700, exist_ok=True)
        args = {
            "work_dir": str(self.root), "archive_path": str(self.root / "unused"),
            "cache_dir": str(cache), "archive_sha256": "0"*64, "owner_sha": "a"*40,
            "build_id": "1234567890ab", "target": "linux-x86_64-glibc2.36",
            "cargo_args": ["build"], "custom_command": [sys.executable, "-c", code],
            "command_id": "c"*32, "author_instance": "agent-essai", "heartbeat_timeout_secs": 8,
            "kill_grace_secs": 1, **settings,
        }
        cfg = self.root / "test.json"
        cfg.write_text(json.dumps(args))
        with subprocess.Popen([sys.executable, str(guardian), str(cfg)], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                              env={**os.environ, "HOME": str(self.root)}) as proc:
            proc.stdin.write("ping\n")
            proc.stdin.flush()
            proc.wait(timeout=7)
            report = proc.stdout.read()
            self.assertTrue(report.startswith(build.HEAVY_WORK_RESULT_PREFIX), proc.stderr.read())
            return json.loads(report[len(build.HEAVY_WORK_RESULT_PREFIX):])

    def test_guardian362_lost_receipt_preserves_directory_and_lease(self):
        identity = "d"*32
        folder = "/tmp/bridget-heavy-work-" + identity + "-ABC123"  # noqa: S108 - chemin simulé
        def archive(repo, sha, dest):
            dest.write_bytes(b"test")
            return dest, "e"*64
        def remote(args, **kwargs):
            if "mktemp" in args[-1]:
                self.assertIn(identity, args[-1])
                return subprocess.CompletedProcess(args, 0, stdout=folder+"\n")
            self.assertNotIn("rm -rf", args[-1])
            return subprocess.CompletedProcess(args, 0)
        metadata = {"command_id": identity, "duration_secs": 60, "author_instance": "test"}
        with patch.object(build, "log") as messages, \
                patch.object(build, "ssh_command_prefix", return_value=["ssh-fictif"]), \
                patch.object(build, "create_git_archive", side_effect=archive), \
                patch.object(build, "remote_command_metadata", return_value=metadata), \
                patch.object(build, "_release_lease_safely") as release, \
                patch.object(build, "_lease_renewer_loop"), \
                patch.object(subprocess, "run", side_effect=remote), \
                patch.object(subprocess, "Popen") as start:
            start.return_value.poll.return_value = 255
            start.return_value.returncode = 255
            start.return_value.stdout = io.BytesIO()
            with self.assertRaisesRegex(RuntimeError, "Fin distante non confirmée"):
                build.execute_remote_build(self.root, ["build"], "linux", "linux", "essai", {},
                                           {"cache_dir": "/cache"}, {"head_sha": "f"*40,
                                           "root_sha": "f"*40, "sha12": "f"*12}, "test", lease_id="test")
            release.assert_not_called()
            self.assertIn("Fin incertaine", messages.call_args.args[0])
            self.assertIn(identity, messages.call_args.args[0])

    def test_guardian362_lock_wait_counts_towards_deadline(self):
        cache = self.root / "cache"
        cache.mkdir(mode=0o700)
        with (cache / ".heavy-work.lock").open("w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            report = self._trial_guardian("open('ran','w').close()", duration_secs=1)
        self.assertIn("command_deadline", report["error"])
        self.assertFalse((self.root / "ran").exists())
        self.assertTrue(report["group_closed"])

    def test_guardian362_single_receipt_for_exact_command(self):
        identity = "c"*32
        def receipt(**changes):
            row = {"command_id": identity, "group_closed": True, "ok": False, **changes}
            return (build.HEAVY_WORK_RESULT_PREFIX + json.dumps(row) + "\n").encode()
        valid = receipt()
        self.assertFalse(build.guardian_receipt(valid, 0, identity)["ok"])
        for blob, status in [(valid, 255), (b"", 0), (valid*2, 0), (b"partial", 0),
                             (receipt(command_id="b"*32), 0), (receipt(group_closed=1), 0),
                             (receipt(ok=1), 0), (receipt(group_closed=False), 0),
                             (build.HEAVY_WORK_RESULT_PREFIX.encode()+b"{}", 0)]:
            with self.subTest(blob=blob, status=status):
                self.assertIsNone(build.guardian_receipt(blob, status, identity))

    def test_guardian362_metadata_default_and_opt_in(self):
        with patch.dict(os.environ, {}, clear=True):
            first = build.remote_command_metadata()
            self.assertEqual(first["duration_secs"], 3600)
            os.environ.update(BRIDGET_BUILD_DURATION_SECS="7200", BRIDGET_AGENT_INSTANCE_ID="a1")
            second = build.remote_command_metadata()
            self.assertEqual(second["author_instance"], "a1")
            self.assertEqual(second["duration_secs"], 7200)
            self.assertNotEqual(first["command_id"], second["command_id"])
            for bad in ["0", "always", "-1", "86401", " 12", "1.5"]:
                os.environ["BRIDGET_BUILD_DURATION_SECS"] = bad
                with self.assertRaises(ValueError):
                    build.remote_command_metadata()

    def test_guardian362_deadline_even_with_open_input(self):
        result = self._trial_guardian(
            "import time,pathlib; time.sleep(2); pathlib.Path('too-late').touch()", duration_secs=1)
        self.assertFalse((self.root / "too-late").exists())
        self.assertFalse(result["ok"])
        self.assertIn("command_deadline", result["error"])
        self.assertTrue(result["group_closed"])

    def test_guardian362_explicit_owner_and_extended_budget(self):
        code = ("import os,json,pathlib; pathlib.Path('observed').write_text(json.dumps([os.getenv(k) for k in "
                "('BRIDGET_COMMAND_ID','BRIDGET_COMMAND_AUTHOR','BRIDGET_COMMAND_DEADLINE')]))")
        before = int(time.time())
        result = self._trial_guardian(code, duration_secs=14400)
        self.assertTrue(result["ok"], result)
        identity, author, deadline = json.loads((self.root / "observed").read_text())
        self.assertEqual((identity, author), ("c"*32, "agent-essai"))
        self.assertTrue(before+14400 <= int(deadline) <= int(time.time())+14400)
        self.assertEqual(result["command_id"], identity)
        self.assertTrue(result["group_closed"])

    def test_guardian362_refuses_unbounded_duration_before_start(self):
        for invalid in [True, 0, 86401, 1.5, "3600", None]:
            with self.subTest(duration=invalid):
                result = self._trial_guardian("open('forbidden','w').close()", duration_secs=invalid)
                self.assertFalse((self.root / "forbidden").exists())
                self.assertFalse(result["ok"])

    def test_guardian362_no_survivor_after_parent_exit(self):
        code = ("import subprocess,sys; subprocess.Popen([sys.executable,'-c',"
                "\"import time,pathlib; time.sleep(1); pathlib.Path('orphan').touch()\"])")
        result = self._trial_guardian(code)
        self.assertFalse((self.root / "orphan").exists())
        self.assertTrue(result["group_closed"], result)

    def test_guardian_kills_child_group_on_stdin_eof_and_serializes_with_flock(self):
        guardian = self.root / "guardian.py"
        guardian.write_text(build.REMOTE_GUARDIAN_SCRIPT, encoding="utf-8")
        guardian.chmod(0o700)
        cache_dir = self.root / "cache-guard"
        cache_dir.mkdir(mode=0o700)

        # 1. Coupure stdin -> arrêt du groupe enfant en < 3 s
        work1 = self.root / "w1"
        work1.mkdir(mode=0o700)
        pid_file = work1 / "child.pid"
        cfg1 = work1 / "cfg.json"
        cfg1.write_text(json.dumps({
            "work_dir": str(work1),
            "archive_path": str(work1 / "unused.tar"),
            "cache_dir": str(cache_dir),
            "archive_sha256": "0" * 64,
            "owner_sha": "a" * 40,
            "build_id": "1234567890ab",
            "target": "macos-arm64",
            "cargo_args": ["build", "--release"],
            "heartbeat_timeout_secs": 2.0,
            "kill_grace_secs": 1.0,
            "custom_command": [
                sys.executable, "-c",
                f"import os, time; open({str(pid_file)!r}, 'w').write(str(os.getpid())); time.sleep(30)",
            ],
        }), encoding="utf-8")

        proc = subprocess.Popen(
            [sys.executable, str(guardian), str(cfg1)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        proc.stdin.write(b"ping\n")
        proc.stdin.flush()
        deadline = time.monotonic() + 5.0
        while not pid_file.exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertTrue(pid_file.exists(), "enfant du gardien non démarré")
        child_pid = int(pid_file.read_text().strip())

        t_close = time.monotonic()
        proc.stdin.close()
        stdout = proc.stdout.read()
        proc.wait(timeout=10)
        proc.stdout.close()
        proc.stderr.close()
        elapsed = time.monotonic() - t_close
        self.assertLess(elapsed, 4.0)
        result_lines = [
            line[len(build.HEAVY_WORK_RESULT_PREFIX):]
            for line in stdout.decode().splitlines()
            if line.startswith(build.HEAVY_WORK_RESULT_PREFIX)
        ]
        self.assertEqual(len(result_lines), 1)
        parsed = json.loads(result_lines[0])
        self.assertFalse(parsed["ok"])
        self.assertIn("stdin_eof", parsed["error"])
        with self.assertRaises(ProcessLookupError):
            os.kill(child_pid, 0)

        # 2. Sérialisation fcntl.flock de deux gardiens concurrents sur le même cache
        log_file = self.root / "flock-order.log"
        procs = []
        for idx in (1, 2):
            w = self.root / f"flock-w{idx}"
            w.mkdir(mode=0o700)
            c = w / "cfg.json"
            c.write_text(json.dumps({
                "work_dir": str(w),
                "archive_path": str(w / "unused.tar"),
                "cache_dir": str(cache_dir),
                "archive_sha256": "0" * 64,
                "owner_sha": "a" * 40,
                "build_id": "1234567890ab",
                "target": "macos-arm64",
                "cargo_args": ["build", "--release"],
                "heartbeat_timeout_secs": 10.0,
                "kill_grace_secs": 1.0,
                "custom_command": [
                    sys.executable, "-c",
                    f"import time; f=open({str(log_file)!r}, 'a'); f.write('start-{idx}\\n'); f.flush(); time.sleep(0.35); f.write('end-{idx}\\n'); f.flush()",
                ],
            }), encoding="utf-8")
            p = subprocess.Popen(
                [sys.executable, str(guardian), str(c)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            p.stdin.write(b"ping\n")
            p.stdin.flush()
            procs.append(p)
        for p in procs:
            out = p.stdout.read()
            p.wait(timeout=15)
            p.stdin.close()
            p.stdout.close()
            p.stderr.close()
            lines = [
                line[len(build.HEAVY_WORK_RESULT_PREFIX):]
                for line in out.decode().splitlines()
                if line.startswith(build.HEAVY_WORK_RESULT_PREFIX)
            ]
            self.assertTrue(json.loads(lines[0])["ok"], out.decode())
        events = log_file.read_text(encoding="utf-8").splitlines()
        self.assertEqual(len(events), 4)
        # Pas d'entrelacement : start-X immédiatement suivi de end-X.
        first_id = events[0].split("-")[1]
        second_id = events[2].split("-")[1]
        self.assertEqual(events, [f"start-{first_id}", f"end-{first_id}", f"start-{second_id}", f"end-{second_id}"])

    def test_host_without_daemon_requires_explicit_ssh_and_foreign_local_refused(self):
        stderr = io.StringIO()
        parser = build.argparse.ArgumentParser()
        with contextlib.redirect_stderr(stderr), \
             patch.object(build, "call_bridget_heavy_work", return_value=(False, "daemon_unreachable")):
            code = build.run_cargo_action(self.root, ["--host", "sysle2", "build", "--release"], parser)
        self.assertEqual(code, 2)
        self.assertIn("--ssh-host", stderr.getvalue())

        # Cible étrangère --build-target linux-x86_64-glibc2.36 --local refusée sur macOS (y compris via main() Python 3.9)
        stderr2 = io.StringIO()
        with contextlib.redirect_stderr(stderr2), \
             patch.object(sys, "argv", ["build.py", "cargo", "--local", "--build-target", "linux-x86_64-glibc2.36", "build", "--release"]), \
             patch.object(build, "check_local_target_compatible", return_value=(False, "impossible en local --host")):
            code2 = build.main()
        self.assertEqual(code2, 2)
        self.assertIn("--host", stderr2.getvalue())

    def test_unreachable_machine_is_retried_during_wait(self):
        """Une machine injoignable est réessayée ; un prérequis manquant reste exclu."""
        for kind, expected_code in (("unreachable", 0), ("prerequisite_missing", 2)):
            clock = [0.0]
            hosts = []

            def rpc(action, args, clock=clock):
                if action != "acquire":
                    return True, {}
                if "--exclude" in args:
                    return True, {"decision": {"kind": "wait", "max_wait_secs": 600, "retry_after_secs": 5,
                                               "reason": "occupée", "fallback_after_wait": "refuse"}}
                host = "ancienne" if clock[0] == 0 else "nouvelle"
                return True, {"decision": {"kind": "run_remote", "lease_id": "bail", "machine_id": "m1",
                                           "ssh": {"host": host}}}

            def preflight(profile, *_args, hosts=hosts, kind=kind, **_kwargs):
                hosts.append(profile["host"])
                if profile["host"] == "nouvelle":
                    return {"ok": True}
                return {"ok": False, "failure_kind": kind, "reason": "essai"}

            def sleep(seconds, clock=clock):
                clock[0] += seconds

            with self.subTest(kind=kind), contextlib.redirect_stderr(io.StringIO()), \
                 patch.object(build, "call_bridget_heavy_work", side_effect=rpc), \
                 patch.object(build, "validate_git_source_for_offload", return_value={"untracked": []}), \
                 patch.object(build, "run_remote_preflight", side_effect=preflight), \
                 patch.object(build, "execute_remote_build", return_value=0), \
                 patch.object(build.time, "monotonic", side_effect=lambda clock=clock: clock[0]), \
                 patch.object(build.time, "sleep", side_effect=sleep):
                code = build.run_cargo_action(
                    self.root, ["--build-target", "macos-arm64", "build", "--release"], build.argparse.ArgumentParser())
                self.assertEqual(code, expected_code)
                self.assertEqual(hosts, ["ancienne", "nouvelle"] if kind == "unreachable" else ["ancienne"])


if __name__ == "__main__":
    unittest.main()
