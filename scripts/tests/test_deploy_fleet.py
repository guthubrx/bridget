#!/usr/bin/env python3
"""Tests unitaires pour scripts/deploy-fleet.py (sans SSH ni modification d'hôte)."""
import fcntl
import importlib.util
import os
import subprocess
import json
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest import mock


SCRIPT_PATH = Path(__file__).resolve().parent.parent / "deploy-fleet.py"
SPEC = importlib.util.spec_from_file_location("deploy_fleet", SCRIPT_PATH)
assert SPEC and SPEC.loader
deploy_fleet = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(deploy_fleet)


class DeployFleetTests(unittest.TestCase):
    def test_delivery362_return_requires_current_report_and_exact_binary(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            old, new = root / "ancienne version", root / "version courante"
            old.write_text("""#!/bin/sh
echo '{"reads":["original"],"nonce":"incorrect"}'
""")
            new.write_text("""#!/bin/sh
case "$2" in
  policy) echo '{"required_reads":["original"]}' ;;
  validate-report) cat >/dev/null; echo '{"valid":false}' ;;
esac
""")
            old.chmod(0o700)
            new.chmod(0o700)
            runner = mock.Mock()
            runner.run.side_effect = lambda script, timeout: subprocess.run(
                ["bash", "-c", script], capture_output=True, text=True, timeout=timeout)
            def compatible():
                return deploy_fleet.check_remote_rollback_compatible(runner, str(old), str(new))
            self.assertFalse(compatible())
            old.write_text("""#!/bin/sh
[ "$2" = report ] && [ "$3" = --nonce ] || exit 1
echo "$4"
""")
            new.write_text("""#!/bin/sh
[ "$2" = validate-report ] && [ "$3" = --nonce ] && [ "$5" = --sha256 ] || exit 1
read -r nonce
[ "$nonce" = "$4" ] && [ "${#nonce}" = 32 ] && [ "$6" = "DIGEST" ] || exit 1
echo '{"valid":true}'
""".replace("DIGEST", deploy_fleet.sha256_file(old)))
            self.assertTrue(compatible())
            old.write_text(old.read_text()+"# autre image\n")
            self.assertFalse(compatible())
            old.chmod(0o722)
            self.assertFalse(compatible())

    def test_delivery362_return_pointer_must_be_readable_and_private(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            state = root/".cache/bridget-core/update-host-state.json"
            state.parent.mkdir(parents=True)
            runner = mock.Mock()
            runner.run.side_effect = lambda script, timeout: subprocess.run(
                ["bash", "-c", script], capture_output=True, text=True, timeout=timeout,
                env=dict(os.environ, HOME=str(root)))
            old = root/".local/lib/bridget-communication/old/bin/bridget"
            old.parent.mkdir(parents=True)
            old.write_bytes(b"old")
            old.chmod(0o700)
            def check(expected):
                return deploy_fleet.read_rollback_pointer(runner, expected, preserve=False)
            with self.assertRaises(RuntimeError):
                check(None)
            for data in ("{", "{}", '{"rollback":true}', '{"rollback":""}', '{"rollback":"other"}'):
                state.write_text(data)
                state.chmod(0o600)
                with self.assertRaises(RuntimeError):
                    check(None)
            state.write_text('{"rollback":null}')
            self.assertIsNone(check(None))
            state.write_text(json.dumps({"rollback": str(old)}))
            with self.assertRaises(RuntimeError):
                check(None)
            self.assertEqual(check(str(old)), str(old))
            self.assertEqual(deploy_fleet.read_rollback_pointer(runner, None, preserve=True), str(old))
            for path in (old, state):
                before = path.stat().st_mode
                path.chmod(0o766)
                with self.assertRaises(RuntimeError):
                    check(str(old))
                path.chmod(before)
            old.unlink()
            with self.assertRaises(RuntimeError):
                check(str(old))
            old.symlink_to("/bin/sh")
            with self.assertRaises(RuntimeError):
                check(str(old))

    def test_delivery362_mac_metadata_must_match_the_loaded_signed_bundle(self):
        import plistlib
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            executable = home / "Applications/Bridget.app/Contents/MacOS/bridget"
            executable.parent.mkdir(parents=True)
            executable.write_bytes(b"signed")
            other = home / "old"
            other.write_bytes(b"old")
            source = "a" * 64
            (executable.parents[1] / "Info.plist").write_bytes(plistlib.dumps(
                {"BridgetBuildName": "v1", "BridgetSourceSha256": source}))
            tools = home / ".local/bin"
            tools.mkdir(parents=True)
            for name, body in {
                "uname": 'if [ "$1" = -s ]; then echo Darwin; else echo arm64; fi',
                "launchctl": 'printf "state = running\\npid = 1921\\n"',
                "lsof": 'printf "i%s\\nn%s\\n" "$INODE" "$PROGRAM"',
                "codesign": 'exit "$CODESIGN"',
            }.items():
                (tools / name).write_text("#!/bin/sh\n" + body + "\n")
                (tools / name).chmod(0o700)
            for program, code, ok in [(other, 0, False), (executable, 1, False), (executable, 0, True)]:
                with self.subTest(program=program.name, code=code):
                    link = tools / "bridget"
                    link.unlink(missing_ok=True)
                    link.symlink_to(program)
                    runner = mock.Mock(machine_id="atelier")
                    env = dict(os.environ, HOME=tmp, PATH=f"{tools}:{os.environ['PATH']}",
                               PROGRAM=str(program), INODE=str(program.stat().st_ino), CODESIGN=str(code))
                    runner.run.side_effect = lambda script, timeout, env=env: subprocess.run(
                        ["bash", "-c", script], capture_output=True, text=True, timeout=timeout, env=env)
                    info = deploy_fleet.probe_host(runner)
                    self.assertTrue(info["reachable"])
                    self.assertEqual(deploy_fleet.host_already_up_to_date(info, source, "v1", source), ok)

    def simulate_delivery(self, *, relay="current", loaded=True, changed=False,
                          daemon="530243748e8a", hook_status="synced", notify="sent", pointer_ok=True):
        with tempfile.TemporaryDirectory() as tmp:
            binary = Path(tmp) / "bridget"
            binary.write_bytes(b"sample")
            agents = Path(tmp) / "agents.json"
            agents.write_text(json.dumps({"machines": {"cartae": {"enabled": True}}}))
            sha = deploy_fleet.sha256_file(binary)
            observation = dict(reachable=True, os="Linux", arch="x86_64", home=tmp,
                               active_binary_sha256=sha, services_active=True)
            after = dict(observation, services_active=loaded, active_binary_sha256="b" * 64 if changed else sha)
            smoke = mock.Mock()
            smoke.run_smoke.return_value = {"ok": True, "checks": [
                {"ok": True, "name": "daemon_status", "build_id": daemon}]}
            hook = mock.Mock()
            hook.run_post_delivery.return_value = {
                "git_master": {"status": hook_status},
                "notifications": {"sent": [{"status": notify, "to": "a", "intent": "information"}]},
            }
            def fake_module(spec):
                return smoke if "smoke" in spec.name else hook

            check = mock.Mock(return_value=None) if pointer_ok else mock.Mock(side_effect=RuntimeError("retour illisible"))
            with mock.patch.object(deploy_fleet, "read_rollback_pointer", check), \
                 mock.patch.object(deploy_fleet, "probe_host", side_effect=[observation, after]), \
                 mock.patch.object(deploy_fleet, "deploy_one_host", side_effect=AssertionError), \
                 mock.patch.object(deploy_fleet, "reload_stale_relays", return_value=[
                     {"machine_id": "cartae", "state": relay, "relay": "test"}]), \
                 mock.patch("importlib.util.module_from_spec", side_effect=fake_module), \
                 mock.patch("importlib.util.spec_from_file_location", side_effect=lambda n, p: importlib.machinery.ModuleSpec(n, mock.Mock())), \
                 mock.patch.object(deploy_fleet.subprocess, "run", return_value=mock.Mock(returncode=0, stdout="{}", stderr="")) as process, \
                 mock.patch("builtins.print") as output:
                rc = deploy_fleet.main(["--build-name", "530243748e8a", "--agents-json", str(agents),
                                        "--linux-bin", str(binary), "--post-delivery", "--json",
                                        "--notify-info", "a", "--notify-message", "Disponible"])
            resolved = any("resolve-deployed" in str(c) for c in process.call_args_list)
            return rc, json.loads(output.call_args.args[0]), hook.run_post_delivery.called, resolved

    def test_delivery362_unverified_return_never_confirms_or_notifies(self):
        rc, report, notified, resolved = self.simulate_delivery(pointer_ok=False)
        self.assertEqual((rc, report["delivery_complete"], notified, resolved), (1, False, False, False))
        self.assertIn("cartae", report["remaining_machines"])
        self.assertEqual(report["versions"]["cartae"]["stage"], "loaded")

    def test_delivery362_stale_unknown_or_unloaded_never_notifies(self):
        for args in (dict(relay="stale"), dict(relay="unknown"), dict(relay="reserved"),
                     dict(loaded=False), dict(changed=True), dict(daemon="8ad062f42971"), dict(daemon="")):
            with self.subTest(**args):
                rc, report, notified, resolved = self.simulate_delivery(**args)
                self.assertEqual((rc, report["delivery_complete"], notified, resolved), (1, False, False, False))
                self.assertIn("cartae", report["remaining_machines"])

    def test_delivery362_hook_failure_keeps_incidents_open(self):
        for args in (dict(hook_status="error"), dict(notify="error")):
            with self.subTest(**args):
                rc, report, notified, resolved = self.simulate_delivery(**args)
                self.assertEqual((rc, report["delivery_complete"], notified, resolved), (1, False, True, False))

    def test_delivery362_rechecks_existing_installation_before_confirming(self):
        rc, report, notified, resolved = self.simulate_delivery()
        self.assertEqual((rc, report["delivery_complete"], notified, resolved), (0, True, True, True))
        self.assertEqual(report["versions"]["cartae"]["stage"], "verified")

    def run_inventory(self, machines, *extra):
        with tempfile.TemporaryDirectory() as tmp:
            binary = Path(tmp) / "bridget"
            binary.write_bytes(b"sample")
            agents = Path(tmp) / "agents.json"
            agents.write_text(json.dumps({"machines": {m: {"enabled": True} for m in machines}}))
            calls = {}

            def probe(runner, **kwargs):
                kind = machines[runner.machine_id]
                return {"reachable": kind != "absent", "os": kind, "arch": "x86_64", "home": tmp}

            def deploy(runner, **kwargs):
                calls[runner.machine_id] = kwargs
                return {"machine_id": runner.machine_id, "status": "activated"}

            with mock.patch.object(deploy_fleet, "probe_host", side_effect=probe), \
                 mock.patch.object(deploy_fleet, "deploy_one_host", side_effect=deploy), \
                 mock.patch("builtins.print") as output:
                rc = deploy_fleet.main(["--build-name", "test621", "--agents-json", str(agents),
                                        "--linux-bin", str(binary), "--no-smoke", "--json", *extra])
            return rc, json.loads(output.call_args.args[0]), calls

    def test_cartae_default_uses_protected_short_restart_and_backup(self):
        rc, report, calls = self.run_inventory({"cartae": "Linux", "ksstore": "Linux"})
        self.assertEqual(rc, 0)
        self.assertTrue(calls["cartae"]["allow_active_restart"])
        self.assertTrue(calls["cartae"]["backup_db"])
        self.assertFalse(report["delivery_complete"])  # contrôles de santé désactivés

    def test_only_relays_older_than_the_installed_binary_are_reloaded(self):
        for start, kick, expected in (
            ("02-03:00:00", "echo 00:01 > \"$HOME/age\"", "reloaded"),
            ("02-03:00:00", "true", "stale"),
            ("02-03:00:00", 'touch "$HOME/forbidden"', "reserved"),
            ("00:00", "echo appel-interdit > \"$HOME/age\"", "current"),
        ):
            with self.subTest(expected=expected), tempfile.TemporaryDirectory() as tmp:
                home = Path(tmp)
                (home / ".local/bin").mkdir(parents=True)
                (home / ".local/bin/bridget").write_text("programme")
                (home / "age").write_text(start)
                if expected == "reserved":
                    (home / "dot-calcul.stop").touch()
                fake = home / "outils"
                fake.mkdir()
                # Le numéro de processus change avec l'âge, comme après une vraie relance.
                tools = {
                    "ps": 'A=$(cat "$HOME/age"); P=999999001; [ "$A" = 00:01 ] && P=999999002\n'
                          'echo " $P $A /x/bridget federation relay-client --socket /s"\n'
                          'echo " 7 $A ssh h bridget federation relay-client"',
                    "launchctl": 'if [ "$1" = list ]; then printf "999999001\\t0\\tcom.bridget.federation.a\\n'
                                 '999999002\\t0\\tcom.bridget.federation.a\\n"; else sleep 2; ' + kick + "; fi",
                    "sleep": "exec /bin/sleep $1",
                }
                for name, body in tools.items():
                    (fake / name).write_text("#!/bin/bash\n" + body + "\n")
                    (fake / name).chmod(0o700)
                runner = mock.Mock(machine_id="m")
                script = deploy_fleet.RELAY_RELOAD_SCRIPT.replace("range(10)", "range(2)")
                runner.run.return_value = subprocess.run(
                    ["bash", "-c", script], capture_output=True, text=True, timeout=30,
                    env={"HOME": tmp, "PATH": f"{fake}:{os.environ['PATH']}"},
                )
                if expected == "reserved":
                    self.assertFalse((home / "forbidden").exists())
                    self.assertEqual(deploy_fleet.reload_stale_relays(runner)[0]["state"], expected)
                    continue
                self.assertEqual(
                    deploy_fleet.reload_stale_relays(runner),
                    [{"machine_id": "m", "state": expected, "relay": "com.bridget.federation.a"}],
                    runner.run.return_value.stderr,
                )

    def test_missing_machine_never_finishes_delivery(self):
        for kind in ("absent", "Darwin"):
            with self.subTest(kind=kind):
                rc, report, calls = self.run_inventory(
                    {"cartae": "Linux", "ksstore": "Linux", "portable": kind})
                self.assertEqual(rc, 1)
                self.assertIn("cartae", calls)
                self.assertEqual(report["remaining_machines"], ["portable"])
                self.assertFalse(report["delivery_complete"])

    def test_partial_run_does_not_close_delivery(self):
        rc, report, calls = self.run_inventory(
            {"cartae": "Linux", "ksstore": "Linux"}, "--only", "ksstore")
        self.assertEqual(rc, 0)
        self.assertEqual(list(calls), ["ksstore"])
        self.assertEqual(report["remaining_machines"], ["cartae"])
        self.assertFalse(report["delivery_complete"])

    def test_missing_coordinator_fails_full_run(self):
        rc, report, calls = self.run_inventory({"ksstore": "Linux"})
        self.assertEqual(rc, 1)
        self.assertFalse(calls)
        self.assertIn("cartae", report["remaining_machines"])

    def test_partial_run_cannot_close_even_with_post_delivery(self):
        rc, report, _ = self.run_inventory(
            {"cartae": "Linux", "ksstore": "Linux"}, "--only", "ksstore", "--post-delivery")
        self.assertEqual(rc, 1)
        self.assertFalse(report["delivery_complete"])
        self.assertNotIn("post_delivery", report)

    def test_discover_enabled_machines_includes_macbook_and_excludes_disabled(self):
        agents = {
            "machines": {
                "cartae": {"enabled": True},
                "sysle2": {"enabled": True},
                "ksstore": {"enabled": True},
                "monordinateur": {"enabled": True},
                "macbook-m1": {"enabled": True},
                "retired-box": {"enabled": False},
            }
        }
        discovered = deploy_fleet.discover_enabled_machines(agents)
        self.assertEqual(
            discovered,
            ["cartae", "ksstore", "macbook-m1", "monordinateur", "sysle2"],
        )

    def test_filter_safe_services_never_includes_t3(self):
        raw = [
            "t3",
            "t3.service",
            "bridget-t3",
            "bridget-t3.service",
            "com.bridget.t3",
            "com.bridget.t3.agent",
            "com.bridget.worker.monordinateur",
            "core",
        ]
        self.assertEqual(
            deploy_fleet.filter_safe_services(raw),
            ["com.bridget.worker.monordinateur", "core"],
        )
        self.assertEqual(
            deploy_fleet.map_systemd_services("cartae", ["core", "worker", "mobile", "t3", "bridget-t3.service"]),
            ["bridget-core.service", "bridget-worker-cartae.service", "bridget-mobile.service"],
        )

    def test_validate_build_name_and_service_name_block_injection(self):
        self.assertEqual(deploy_fleet.validate_build_name("508-lot1_fix.r1"), "508-lot1_fix.r1")
        for bad_build in [
            "",
            "../escape",
            "a/b",
            "508';.shell id;--",
            "508$(whoami)",
            "508;rm -rf /",
            "a" * 65,
            "-leading-dash",
        ]:
            with self.assertRaises(ValueError, msg=f"devrait rejeter {bad_build!r}"):
                deploy_fleet.validate_build_name(bad_build)
        for bad_svc in [
            "worker;id",
            "com.bridget.$(id)",
            "../evil",
            "svc with space",
        ]:
            with self.assertRaises(ValueError, msg=f"devrait rejeter service {bad_svc!r}"):
                deploy_fleet.filter_safe_services([bad_svc])

    def test_activation_script_locks_before_switch_and_supports_gate_and_rollback(self):
        script = deploy_fleet.build_activation_script(
            os_name="Linux",
            remote_bin="/home/moi/.local/lib/bridget-communication/508/bin/bridget",
            previous_bin="/home/moi/.local/lib/bridget-communication/506/bin/bridget",
            services=["bridget-core.service"],
            rollback_target="/home/moi/.local/lib/bridget-communication/506/bin/bridget",
            preserve_existing_rollback=False,
            is_master=True,
            drain_timeout_secs=10,
        )
        lock_pos = script.index("fcntl.flock(")
        switch_pos = script.index("switch_symlink(remote_bin)")
        self.assertLess(lock_pos, switch_pos, "update-host.lock doit etre pris avant la bascule du lien")
        self.assertIn('"updates", "prepare"', script)
        self.assertIn('"updates", "finish"', script)
        self.assertIn("ROLLBACK_PERFORMED:", script)
        with self.assertRaises(ValueError):
            deploy_fleet.build_activation_script(
                os_name="Darwin",
                remote_bin="/opt/bridget-test/new",
                previous_bin="/opt/bridget-test/old",
                services=["com.bridget.t3"],
                rollback_target=None,
                preserve_existing_rollback=False,
                is_master=False,
            )

    def test_timed_reservations_before_copy_and_release_without_deleting_markers(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(os.environ, HOME=tmp):
            home = Path(tmp)
            root = home / ".cache/bridget-core"
            root.mkdir(parents=True)
            marker = home / ".local/share/bridget-ops/mainteneur/berges-reservee"
            marker.parent.mkdir(parents=True)
            marker.write_text("4102444800|date|essai")
            master = mock.Mock()

            def run(script, timeout):
                return subprocess.run(["sh"], input=script, text=True, capture_output=True, timeout=timeout)

            master.run.side_effect = run
            runner = mock.Mock(machine_id="berges")
            runner.run.side_effect = run
            with self.assertRaisesRegex(RuntimeError, "activation_reserved"):
                deploy_fleet.check_reservations(runner, master)
            runner.run.assert_not_called()
            marker.write_text("1|date|terminé")
            deploy_fleet.check_reservations(runner, master)
            self.assertTrue(marker.exists())
            self.assertFalse((home / "dss-tour.verrou").exists())
            runner.machine_id = "macbook-m1"
            guard = root / "m1-20261226-1333.guard"
            guard.touch()
            with self.assertRaisesRegex(RuntimeError, "activation_reserved"):
                deploy_fleet.check_reservations(runner, master)
            self.assertTrue(guard.exists())
            guard.unlink()
            deploy_fleet.check_reservations(runner, master)

    def test_reservation_before_stop_and_during_preparation(self):
        for case in ("panel", "broken", "busy", "invalid", "late"):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as tmp:
                home = Path(tmp).resolve()
                old = home / "old"
                old.touch()
                link = home / ".local/bin/bridget"
                link.parent.mkdir(parents=True)
                link.symlink_to(old)
                panel = home / "dot-calcul.stop"
                lock = home / "dss-tour.verrou"
                manager = home / "systemctl"
                manager.write_text('#!/bin/sh\necho "$@" >> "$HOME/calls"\n[ "$2" != restart ] || exit 1\n' +
                                   ('if [ "$2" = stop ]; then touch "$HOME/dot-calcul.stop"; fi\n'
                                    if case == "late" else ""))
                manager.chmod(0o700)
                if case == "panel":
                    panel.touch()
                if case == "broken":
                    panel.symlink_to(home / "absent")
                if case == "invalid":
                    lock.symlink_to(old)
                with (home / "owned").open("w") as owned:
                    if case == "busy":
                        os.link(owned.name, lock)
                        fcntl.flock(owned, fcntl.LOCK_EX)
                    script = deploy_fleet.build_activation_script(
                        os_name="Linux", remote_bin=str(home / "new"), previous_bin=str(old),
                        machine_id="berges", services=["bridget-worker-berges.service"], rollback_target=None,
                        preserve_existing_rollback=False, is_master=False,
                    )
                    result = subprocess.run(
                        ["sh"], input=script, text=True, capture_output=True, timeout=6,
                        env=dict(os.environ, HOME=str(home), PATH=str(home) + ":" + os.environ["PATH"]))
                self.assertIn("activation_reserved", result.stderr)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(link.resolve(), old)
                self.assertFalse((home / ".cache/bridget-core/update-host-state.json").exists())
                if case == "late":
                    calls = (home / "calls").read_text()
                    self.assertIn("start bridget-updates", calls)
                    self.assertNotIn("restart", calls)
                else:
                    self.assertFalse((home / "calls").exists())
                if case in ("panel", "broken", "late"):
                    self.assertTrue(os.path.lexists(panel))

    def test_master_refusal_preserves_link_and_restores_watcher(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            bindir = home / ".local/bin"
            bindir.mkdir(parents=True)
            link = bindir / "bridget"
            old = home / "old"
            old.write_text("""#!/bin/sh
echo '{"status":"refused","code":"update_missions_active_or_unconfirmed"}'
exit 1
""")
            old.chmod(0o700)
            link.symlink_to(old)
            systemctl = bindir / "systemctl"
            systemctl.write_text('#!/bin/sh\necho "$@" >> "$HOME/calls"\n')
            systemctl.chmod(0o700)
            script = deploy_fleet.build_activation_script(
                os_name="Linux", remote_bin=str(home / "new"), previous_bin=str(old),
                services=["bridget-core.service"], rollback_target=None,
                preserve_existing_rollback=False, is_master=True, drain_timeout_secs=0,
            )
            result = subprocess.run(["sh"], input=script, text=True, capture_output=True,
                                    env=dict(os.environ, HOME=tmp, PATH=str(bindir) + ":" + os.environ["PATH"]))
            self.assertEqual(result.returncode, 25, result.stderr)
            self.assertIn("update_missions_active_or_unconfirmed", result.stderr)
            self.assertEqual(link.resolve(), old.resolve())
            self.assertFalse((home / ".cache/bridget-core/update-host-state.json").exists())
            calls = (home / "calls").read_text()
            self.assertIn("start bridget-updates.service", calls)
            self.assertNotIn("restart bridget-core", calls)

    def test_master_refuses_unsafe_namespace_before_any_stop(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            bindir = home / ".local/bin"
            bindir.mkdir(parents=True)
            old = home / "old"
            old.write_text("""#!/bin/sh
echo "$@" >> "$HOME/bridget-calls"
echo '{"status":"refused","code":"update_missions_active_or_unconfirmed"}'
exit 1
""")
            old.chmod(0o700)
            link = bindir / "bridget"
            link.symlink_to(old)
            systemctl = bindir / "systemctl"
            systemctl.write_text('#!/bin/sh\necho "$@" >> "$HOME/calls"\n')
            systemctl.chmod(0o700)
            cache = home / ".cache/bridget-core"
            profile = cache / "provider-accounts/slot/codex/cache"
            profile.mkdir(parents=True)
            for directory in (cache, *cache.glob("provider-accounts"), *cache.glob("provider-accounts/*"),
                              *cache.glob("provider-accounts/*/*")):
                directory.chmod(0o700)
            profile.chmod(0o750)
            script = deploy_fleet.build_activation_script(
                os_name="Linux", remote_bin=str(home / "new"), previous_bin=str(old),
                services=["bridget-core.service"], rollback_target=None,
                preserve_existing_rollback=False, is_master=True, drain_timeout_secs=0,
            )
            env = dict(os.environ, HOME=str(home), PATH=str(bindir) + ":" + os.environ["PATH"])

            def run():
                return subprocess.run(["sh"], input=script, text=True, capture_output=True, env=env)

            # Le contenu des profils de fournisseurs reste toléré, comme dans le démon.
            result = run()
            self.assertNotIn("NAMESPACE_NON_PRIVE", result.stderr)
            self.assertIn("updates prepare", (home / "bridget-calls").read_text())

            trace = cache / "incident-evidence/trace.json"
            trace.parent.mkdir(mode=0o700)
            trace.write_text("{}")
            trace.chmod(0o644)
            (home / "bridget-calls").unlink()
            for reason in ("droits trop ouverts", "lien interdit"):
                result = run()
                self.assertEqual(result.returncode, 25, result.stderr)
                self.assertIn(f"NAMESPACE_NON_PRIVE:{trace} ({reason})", result.stderr)
                self.assertEqual(link.resolve(), old.resolve())
                self.assertFalse((home / "bridget-calls").exists())
                self.assertNotIn("restart bridget-core", (home / "calls").read_text())
                trace.unlink()
                trace.symlink_to(old)

    def test_master_short_restart_requires_socket_and_protected_children(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            bindir = home / ".local/bin"
            bindir.mkdir(parents=True)
            link = bindir / "bridget"
            old = home / "old"
            old.write_text("""#!/bin/sh
echo '{"status":"refused","code":"update_missions_active_or_unconfirmed"}'
exit 1
""")
            old.chmod(0o700)
            new = home / "new"
            new.write_text("""#!/bin/sh
echo '{"status":"ok"}'
exit 0
""")
            new.chmod(0o700)
            link.symlink_to(old)
            systemctl = bindir / "systemctl"
            systemctl.write_text("""#!/bin/sh
echo "$@" >> "$HOME/calls"
case "$2" in
  is-active) echo "${SOCKET_STATE:-active}" ;;
  show) if [ "$4" = MainPID ]; then echo 123; else
          echo "KillMode=${KILL_MODE:-process}"; echo "SendSIGKILL=no"
        fi ;;
esac
""")
            systemctl.chmod(0o700)
            script = deploy_fleet.build_activation_script(
                os_name="Linux", remote_bin=str(new), previous_bin=str(old),
                services=["bridget-core.service"], rollback_target=str(old),
                preserve_existing_rollback=False, is_master=True,
                drain_timeout_secs=0, allow_active_restart=True,
            )
            env = dict(os.environ, HOME=tmp, PATH=str(bindir) + ":" + os.environ["PATH"])
            for unsafe in ({"SOCKET_STATE": "inactive"}, {"KILL_MODE": "control-group"}):
                result = subprocess.run(["sh"], input=script, text=True, capture_output=True,
                                        env={**env, **unsafe})
                self.assertEqual(result.returncode, 25, result.stderr)
                self.assertEqual(link.resolve(), old.resolve())
                self.assertNotIn("restart bridget-core.service", (home / "calls").read_text())
            gated = old.read_text()
            for code in ("update_operations_active", "update_activation_active", "unknown"):
                old.write_text(gated.replace("update_missions_active_or_unconfirmed", code))
                result = subprocess.run(["sh"], input=script, text=True, capture_output=True, env=env)
                self.assertEqual(result.returncode, 25, result.stderr)
                self.assertEqual(link.resolve(), old.resolve())
            old.write_text(gated)
            lease = home / ".cache/bridget-core/update-activation.json"
            for content in ('{"token":"00000000-0000-0000-0000-000000000001","expires_at":4102444800}', '{'):
                lease.write_text(content)
                result = subprocess.run(["sh"], input=script, text=True, capture_output=True, env=env)
                self.assertEqual(result.returncode, 25, result.stderr)
                self.assertEqual(link.resolve(), old.resolve())
            lease.unlink()
            # Simuler aussi le lien du processus Linux sur les postes de test macOS.
            proc = home / "proc/123"
            proc.mkdir(parents=True)
            (proc / "exe").symlink_to(new)
            script = script.replace('/proc/{pid}/exe', str(home) + '/proc/{pid}/exe')
            # La préparation existe côté coordinateur avant tout reçu de commande.
            # Un ancien maître ou une opération active ne permet aucune bascule.
            def simulate_reservation(response, before=""):
                old.write_text(gated.replace("echo ", f"""
if [ "$2" = finish ]; then echo finish >> "$HOME/calls"; exit 0; fi
if [ "$2" = prepare-protected ]; then
    {before}
    echo '{json.dumps(response)}'
    exit {0 if response.get("status") == "ok" else 1}
fi
echo """))

            for reply in ({"code": "invalid_request"}, {"code": "update_operations_active"},
                          {"code": "update_activity_unknown"}, {"status": "ok", "expires_at": 1}):
                simulate_reservation(reply)
                result = subprocess.run(["sh"], input=script, text=True, capture_output=True, env=env)
                self.assertEqual(result.returncode, 25, result.stderr)
                self.assertEqual(link.resolve(), old.resolve())
                self.assertNotIn("restart bridget-core.service", (home / "calls").read_text())
            granted = {"status": "ok", "expires_at": 4102444800}
            commands = home / ".local/share/bridget-worker/test/store/commands"
            commands.mkdir(parents=True)
            receipt = commands / "new.json"
            simulate_reservation(granted, """echo '{"phase":"reserved"}' > "%s" """ % receipt)
            result = subprocess.run(["sh"], input=script, text=True, capture_output=True, env=env)
            self.assertEqual(result.returncode, 25, result.stderr)
            self.assertIn("finish", (home / "calls").read_text())
            self.assertNotIn("restart bridget-core.service", (home / "calls").read_text())
            self.assertEqual(link.resolve(), old.resolve())
            receipt.unlink()
            simulate_reservation(granted)
            result = subprocess.run(["sh"], input=script, text=True, capture_output=True, env=env)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(link.resolve(), new.resolve())
            self.assertIn("GATE:protected_active_restart(update_missions_active_or_unconfirmed)", result.stdout)
            calls = (home / "calls").read_text()
            self.assertIn("restart bridget-core.service", calls)

    def test_return_never_restores_an_incompatible_coordinator(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            bindir = home / ".local/bin"
            bindir.mkdir(parents=True)
            link = bindir / "bridget"
            old, new, recovery = (home / path for path in ("old", "new", "recovery"))
            old.write_text("""#!/bin/sh
case "$2" in
  prepare) echo '{"code":"update_missions_active_or_unconfirmed","status":"refused"}'; exit 1 ;;
  prepare-protected) echo reservation >> "$HOME/calls"; echo '{"status":"ok","expires_at":4102444800}' ;;
  report) echo '{"reads":["original"]}' ;;
  *) echo '{"status":"ok"}' ;;
esac
""")
            new.write_text("""#!/bin/sh
case "$2" in
  validate-report) cat >/dev/null; [ -z "$INVALID" ] || exit 1; echo '{"valid":true}' ;;
  status) exit 1 ;;
  *) echo '{"status":"ok"}' ;;
esac
""")
            recovery.write_text("""#!/bin/sh
case "$2" in
  policy) echo '{"operator_recovery":true}' ;;
  report) echo '{"reads":["delegation.operator_grant.v1"]}' ;;
  status) echo 'verified' >> "$HOME/calls" ;;
  *) echo '{"status":"ok"}' ;;
esac
""")
            systemctl = bindir / "systemctl"
            systemctl.write_text("""#!/bin/sh
case "$2" in
  is-active) echo active ;;
  show) if [ "$4" = MainPID ]; then echo 123; else
          echo "KillMode=process"; echo "SendSIGKILL=no"
        fi ;;
  restart) readlink "$HOME/.local/bin/bridget" >> "$HOME/calls" ;;
esac
""")
            for program in (old, new, recovery, systemctl):
                program.chmod(0o700)
            proc = home / "proc/123"
            proc.mkdir(parents=True)
            (proc / "exe").symlink_to(link)
            link.symlink_to(old)
            state = home / ".cache/bridget-core/update-host-state.json"
            state.parent.mkdir(mode=0o700, parents=True)
            previous = {"rollback": str(old), "counter": 9}
            state.write_text(json.dumps(previous))
            state.chmod(0o600)
            calls = home / "calls"
            env = dict(os.environ, HOME=tmp, PATH=str(bindir) + ":" + os.environ["PATH"])

            def attempt(extra=None, digest=None, fallback=recovery):
                script = deploy_fleet.build_activation_script(
                    os_name="Linux", remote_bin=str(new), previous_bin=str(old),
                    services=["bridget-core.service"], rollback_target=str(fallback) if fallback else None,
                    preserve_existing_rollback=False, is_master=True,
                    allow_active_restart=True, drain_timeout_secs=0,
                    expected_bin_sha=deploy_fleet.sha256_file(new),
                    recovery_sha=digest or (deploy_fleet.sha256_file(fallback) if fallback else None),
                ).replace('/proc/{pid}/exe', str(home) + '/proc/{pid}/exe')
                return subprocess.run(["sh"], input=script, text=True, capture_output=True,
                                      env={**env, **(extra or {})})

            for error in ({"extra": {"INVALID": "1"}}, {"digest": "1" * 64}):
                failure = attempt(**error)
                self.assertNotEqual(failure.returncode, 0)
                self.assertEqual(link.resolve(), old)
                self.assertFalse(calls.exists())
                self.assertEqual(json.loads(state.read_bytes()), previous)
            self.assertNotEqual(attempt(digest="0" * 64, fallback=old).returncode, 0)
            recovery.chmod(0o722)
            self.assertNotEqual(attempt().returncode, 0)
            self.assertFalse(calls.exists())
            recovery.chmod(0o700)
            state.write_text("{")
            self.assertNotEqual(attempt().returncode, 0)
            self.assertEqual(state.read_text(), "{")
            self.assertEqual(calls.read_text().splitlines(), ["reservation"])
            calls.unlink()
            state.write_text(json.dumps(previous))
            result = attempt()
            self.assertEqual(result.returncode, 21, result.stderr)
            self.assertIn("ROLLBACK_PERFORMED:", result.stderr)
            self.assertEqual(link.resolve(), recovery)
            self.assertIn("GATE:protected_active_restart", result.stdout)
            self.assertEqual(calls.read_text().splitlines(), ["reservation", str(new), str(recovery), "verified"])
            self.assertEqual(json.loads(state.read_bytes()), {"counter": 9, "rollback": None})
            self.assertEqual(state.stat().st_mode & 0o777, 0o600)

            # À vide sans lecteur qualifié, l'échec laisse le candidat en place.
            link.unlink()
            link.symlink_to(old)
            calls.unlink()
            old.write_text("#!/bin/sh\necho '{\"status\":\"ok\"}'\n")
            result = attempt(fallback=None)
            self.assertEqual(result.returncode, 21, result.stderr)
            self.assertIn("Aucun retour automatique tenté", result.stderr)
            self.assertEqual(calls.read_text().splitlines(), [str(new)])
            self.assertEqual(link.resolve(), new)

    def test_only_master_receives_recovery(self):
        with tempfile.TemporaryDirectory() as tmp:
            recovery = Path(tmp) / "alternate"
            recovery.write_bytes(b"recovery")
            rc, _, calls = self.run_inventory(
                {"cartae":"Linux", "ksstore":"Linux"}, "--master-recovery-bin", str(recovery))
            self.assertEqual(rc, 0)
            self.assertEqual(calls["cartae"]["recovery_bin"], recovery)
            self.assertIsNone(calls["ksstore"].get("recovery_bin"))

    def test_activation_script_darwin_app_bundle_swaps_and_verifies(self):
        script = deploy_fleet.build_activation_script(
            os_name="Darwin",
            remote_bin="/Users/moi/.local/lib/bridget-communication/516/bin/bridget",
            previous_bin="/Users/moi/.local/lib/bridget-communication/515/bin/bridget",
            services=["com.bridget.worker.monordinateur"],
            rollback_target="/Users/moi/.local/lib/bridget-communication/515/bin/bridget",
            preserve_existing_rollback=False,
            is_master=False,
            macos_app_tar_remote="/Users/moi/.cache/bridget-core/.bridget-app-516.tar.gz",
            macos_app_exec="/Users/moi/Applications/Bridget.app/Contents/MacOS/bridget",
            build_name="516",
            expected_bin_sha="a" * 64,
        )
        self.assertIn("STAGED_APP_CODESIGN_INVALID", script)
        self.assertIn("switch_symlink(macos_app_exec)", script)
        self.assertIn("BridgetBuildName", script)
        self.assertIn("APP_ROLLBACK_FAILED", script)
        self.assertLess(script.index("fcntl.flock("), script.index("os.rename(staged_app, app_bundle_path)"))

    def test_darwin_rechecks_mission_starts_after_preparing_the_app(self):
        # inc-20261223-dc63368e : un lancement arrivé pendant la préparation de l'application.
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            bindir = home / ".local/bin"
            bindir.mkdir(parents=True)
            old = home / "old"
            old.write_text("#!/bin/sh\n")
            old.chmod(0o700)
            link = bindir / "bridget"
            link.symlink_to(old)
            source = home / "src/Bridget.app/Contents/MacOS"
            source.mkdir(parents=True)
            (source / "bridget").write_text("#!/bin/sh\n")
            bundle = home / "app.tar.gz"
            with tarfile.open(bundle, "w:gz") as archive:
                archive.add(home / "src/Bridget.app", arcname="Bridget.app")
            commands = home / ".local/share/bridget-worker/mac/store/commands"
            commands.mkdir(parents=True)
            receipt = commands / "new.json"
            for name, body in (("launchctl", 'echo "$@" >> "$HOME/calls"'),
                               ("codesign", f"""echo '{{"phase":"reserved"}}' > "{receipt}" """)):
                (bindir / name).write_text(f"#!/bin/sh\n{body}\n")
                (bindir / name).chmod(0o700)
            script = deploy_fleet.build_activation_script(
                os_name="Darwin", remote_bin=str(home / "new"), previous_bin=str(old),
                services=["com.bridget.worker.mac"], rollback_target=str(old),
                preserve_existing_rollback=False, is_master=False,
                macos_app_tar_remote=str(bundle),
                macos_app_exec=str(home / "Applications/Bridget.app/Contents/MacOS/bridget"),
            )
            delay = "last_check_deadline = time.monotonic() + 60"
            self.assertEqual(script.count(delay), 1)
            result = subprocess.run(
                ["sh"], input=script.replace(delay, delay[:-2] + "0"), text=True, capture_output=True,
                env=dict(os.environ, HOME=str(home), PATH=str(bindir) + ":" + os.environ["PATH"]))
            self.assertTrue(receipt.exists(), result.stderr)
            self.assertEqual(result.returncode, 25, result.stderr)
            self.assertIn("Démarrage de mission non confirmé", result.stderr)
            self.assertNotIn("kickstart", (home / "calls").read_text())
            self.assertEqual(link.resolve(), old)
            self.assertFalse((home / "Applications/Bridget.app").exists())
            self.assertEqual(list((home / "Applications").iterdir()), [])
            self.assertFalse((home / ".cache/bridget-core/update-host-state.json").exists())

    def test_rollback_compatible_checks_subset_of_required_formats(self):
        base = {"workspace.worktree.v1", "delegation.model_options.v1"}
        extended = base | {"auto_admission.metadata_v2_512k.v1"}
        self.assertTrue(deploy_fleet.rollback_compatible(extended, base))
        self.assertTrue(deploy_fleet.rollback_compatible(extended, extended))
        self.assertFalse(deploy_fleet.rollback_compatible(base, extended))
        self.assertFalse(deploy_fleet.rollback_compatible(set(), base))

    def test_plan_rollout_order_puts_canary_worker_before_master(self):
        machines = ["cartae", "ksstore", "macbook-m1", "monordinateur", "sysle2"]
        canary, rest = deploy_fleet.plan_rollout_order(machines, "cartae", "ksstore")
        self.assertEqual(canary, ["ksstore", "cartae"])
        self.assertEqual(rest, ["macbook-m1", "monordinateur", "sysle2"])

    def test_canary_failure_aborts_fleet_propagation_and_reports_unreachable(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            agents_file = tmp_dir / "agents.json"
            agents_file.write_text(
                json.dumps(
                    {
                        "machines": {
                            "cartae": {"enabled": True},
                            "sysle2": {"enabled": True},
                            "ksstore": {"enabled": True},
                            "macbook-m1": {"enabled": True},
                        }
                    }
                ),
                encoding="utf-8",
            )
            linux_bin = tmp_dir / "bridget-linux"
            linux_bin.write_bytes(b"fake-linux-elf")
            macos_bin = tmp_dir / "bridget-macos"
            macos_bin.write_bytes(b"fake-macos-macho")

            probed: list[str] = []

            def fake_probe(runner, is_master=False):
                probed.append(runner.machine_id)
                if runner.machine_id == "macbook-m1":
                    return {"reachable": False, "error": "ssh_timeout"}
                return {
                    "reachable": True,
                    "os": "Linux",
                    "arch": "x86_64",
                    "home": "/home/moi",
                    "active_binary": "/home/moi/.local/lib/bridget-communication/356/bin/bridget",
                    "update_host": {"services": ["core", "worker"] if runner.machine_id == "cartae" else ["worker"]},
                }

            def fake_deploy(runner, **kwargs):
                if runner.machine_id == "sysle2":
                    raise RuntimeError("canary_health_failed")
                return {
                    "machine_id": runner.machine_id,
                    "os": "Linux",
                    "arch": "x86_64",
                    "services": ["bridget-core.service"],
                    "status": "activated",
                }

            with mock.patch.object(deploy_fleet, "probe_host", side_effect=fake_probe), mock.patch.object(
                deploy_fleet, "deploy_one_host", side_effect=fake_deploy
            ):
                rc = deploy_fleet.main(
                    [
                        "--build-name",
                        "357-test-r1",
                        "--canary",
                        "sysle2",
                        "--linux-bin",
                        str(linux_bin),
                        "--macos-bin",
                        str(macos_bin),
                        "--agents-json",
                        str(agents_file),
                        "--json",
                    ]
                )
            self.assertEqual(rc, 1)
            # Le worker canari sysle2 ayant échoué en premier, ni cartae ni ksstore ni macbook-m1 ne doivent être touchés.
            self.assertEqual(probed, ["sysle2"])

    def test_host_already_up_to_date_requires_matching_sha_and_active_services(self):
        sha = "a" * 64
        self.assertTrue(
            deploy_fleet.host_already_up_to_date(
                {"os": "Linux", "active_binary_sha256": sha, "services_active": True},
                sha,
                "605-test",
            )
        )
        self.assertFalse(
            deploy_fleet.host_already_up_to_date(
                {"os": "Linux", "active_binary_sha256": sha, "services_active": False},
                sha,
                "605-test",
            )
        )
        self.assertFalse(
            deploy_fleet.host_already_up_to_date(
                {"os": "Darwin", "active_binary_sha256": sha, "services_active": True, "app_build_name": "604-old"},
                sha,
                "605-test",
            )
        )
        self.assertTrue(
            deploy_fleet.host_already_up_to_date(
                {"os": "Darwin", "active_binary_sha256": sha, "services_active": True, "app_build_name": "605-test"},
                sha,
                "605-test",
            )
        )
        self.assertTrue(
            deploy_fleet.host_already_up_to_date(
                {
                    "os": "Darwin",
                    "active_binary_sha256": "b" * 64,
                    "app_source_sha256": sha,
                    "services_active": True,
                    "app_build_name": "605-test",
                },
                "c" * 64,
                "605-test",
                source_sha=sha,
            )
        )

    def test_already_up_to_date_skips_restart_and_only_targets_subset(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            agents_file = tmp_dir / "agents.json"
            agents_file.write_text(
                json.dumps(
                    {
                        "machines": {
                            "cartae": {"enabled": True},
                            "ksstore": {"enabled": True},
                            "ines": {"enabled": True},
                        }
                    }
                ),
                encoding="utf-8",
            )
            linux_bin = tmp_dir / "bridget-linux"
            linux_bin.write_bytes(b"identical-linux-binary")
            linux_sha = deploy_fleet.sha256_file(linux_bin)

            deployed: list[str] = []

            def fake_probe(runner, is_master=False):
                return {
                    "reachable": True,
                    "os": "Linux",
                    "arch": "x86_64",
                    "home": "/home/moi",
                    "active_binary": "/home/moi/.local/lib/bridget-communication/605-test/bin/bridget",
                    "active_binary_sha256": linux_sha if runner.machine_id != "ines" else "0" * 64,
                    "services_active": True,
                    "update_host": {"services": ["core", "worker"] if runner.machine_id == "cartae" else ["worker"]},
                }

            def fake_deploy(runner, **kwargs):
                deployed.append(runner.machine_id)
                return {
                    "machine_id": runner.machine_id,
                    "os": "Linux",
                    "arch": "x86_64",
                    "services": ["bridget-worker.service"],
                    "status": "activated",
                }

            with mock.patch.object(deploy_fleet, "probe_host", side_effect=fake_probe), mock.patch.object(
                deploy_fleet, "deploy_one_host", side_effect=fake_deploy
            ):
                rc = deploy_fleet.main(
                    [
                        "--build-name",
                        "605-test",
                        "--linux-bin",
                        str(linux_bin),
                        "--agents-json",
                        str(agents_file),
                        "--no-smoke",
                        "--json",
                    ]
                )
            self.assertEqual(rc, 0)
            self.assertEqual(deployed, ["ines"])

            deployed.clear()
            with mock.patch.object(deploy_fleet, "probe_host", side_effect=fake_probe), mock.patch.object(
                deploy_fleet, "deploy_one_host", side_effect=fake_deploy
            ):
                rc2 = deploy_fleet.main(
                    [
                        "--build-name",
                        "605-test",
                        "--linux-bin",
                        str(linux_bin),
                        "--agents-json",
                        str(agents_file),
                        "--only",
                        "cartae",
                        "--force-restart",
                        "--no-smoke",
                        "--json",
                    ]
                )
            self.assertEqual(rc2, 0)
            self.assertEqual(deployed, ["cartae"])

            with self.assertRaises(ValueError):
                deploy_fleet.parse_only_machines(["unknown-box"], ["cartae", "ksstore"])


if __name__ == "__main__":
    unittest.main()
