import contextlib
import fcntl
import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("bridget_update", Path(__file__).parents[1] / "update.py")
update = importlib.util.module_from_spec(spec)
spec.loader.exec_module(update)


class Updates179Tests(unittest.TestCase):
    def setUp(self):
        running = patch.object(update, "services_running", return_value=True)
        running.start()
        self.addCleanup(running.stop)

    def metadata(self, release="0.6.0"):
        name = f"bridget-{release}-linux-x86_64.tar.gz"
        return {"draft": False, "prerelease": False, "tag_name": "v" + release, "assets": [
            {"name": name, "size": 100, "digest": "sha256:" + "a" * 64,
             "browser_download_url": update.BASE + "v" + release + "/" + name}]}

    def test_release_selection_is_numeric_and_old_release_does_not_need_new_assets(self):
        metadata = self.metadata("0.4.1")
        metadata["assets"] = []
        self.assertIsNone(update.candidate(metadata, "0.5.0", "linux-x86_64"))
        self.assertEqual(update.candidate(self.metadata("0.10.0"), "0.9.99", "linux-x86_64")["version"], "0.10.0")
        for value in ["0.6", "0.6.0-dev", "01.2.3", "1.2.3.4", "r10e", "1000.0.0"]:
            with self.assertRaises(update.Refused):
                update.version(value)

    def test_only_exact_official_platform_asset_with_digest_is_selected(self):
        for field, bad in [("draft", True), ("prerelease", True), ("tag_name", "main")]:
            value = self.metadata()
            value[field] = bad
            with self.assertRaises(update.Refused):
                update.candidate(value, "0.5.0", "linux-x86_64")
        for field, bad in [("digest", None), ("size", 0), ("size", True), ("browser_download_url", "https://evil.test/package")]:
            value = self.metadata()
            value["assets"][0][field] = bad
            with self.assertRaises(update.Refused):
                update.candidate(value, "0.5.0", "linux-x86_64")
        value = self.metadata()
        value["assets"] *= 2
        with self.assertRaises(update.Refused):
            update.candidate(value, "0.5.0", "linux-x86_64")

    def test_redirects_preserve_https_and_allow_only_github_asset_hosts(self):
        self.assertTrue(update.allowed_url(update.BASE + "v0.6.0/a"))
        self.assertTrue(update.allowed_url("https://release-assets.githubusercontent.com/a?token=x"))
        for url in ["http://github.com/a", "https://github.com.evil/a", "https://github.com:444/a", "https://user@github.com/a", "https://example.org/a", "file:///tmp/a"]:
            self.assertFalse(update.allowed_url(url))

    def test_tar_extracts_only_the_known_regular_member_and_rejects_links_duplicates(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            archive = root / "archive.tar.gz"
            member = "bridget-0.6.0-linux-x86_64/bridget"
            for kind in ["regular", "link", "duplicate", "missing"]:
                with tarfile.open(archive, "w:gz") as package:
                    bad = tarfile.TarInfo("../../outside")
                    bad.size = 7
                    package.addfile(bad, io.BytesIO(b"ignored"))
                    if kind != "missing":
                        entry = tarfile.TarInfo(member)
                        entry.size = 3
                        if kind == "link":
                            entry.type = tarfile.SYMTYPE
                            entry.linkname = "/etc/passwd"
                            entry.size = 0
                        package.addfile(entry, io.BytesIO(b"bin"))
                        if kind == "duplicate":
                            package.addfile(entry, io.BytesIO(b"bin"))
                destination = root / kind
                if kind == "regular":
                    update.extract_binary(archive, member, destination)
                    self.assertEqual(destination.read_bytes(), b"bin")
                else:
                    with self.assertRaises(update.Refused):
                        update.extract_binary(archive, member, destination)
                self.assertFalse((root.parent / "outside").exists())

    def test_private_state_is_atomic_and_refuses_symlink_and_world_readable_file(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "state"
            update.atomic_json(path, {"automatic": False})
            self.assertEqual(update.private_json(path)["automatic"], False)
            path.chmod(0o644)
            with self.assertRaises(update.Refused):
                update.private_json(path)
            path.unlink()
            path.symlink_to(Path(temp) / "absent")
            with self.assertRaises(update.Refused):
                update.private_json(path)

    def fixture(self, root):
        home = root.resolve() / "home"
        namespace = home / "state"
        namespace.mkdir(parents=True, mode=0o700)
        install = home / ".local/lib/bridget-communication"
        old = install / "old/bin/bridget"
        old.parent.mkdir(parents=True)
        old.write_text('#!/bin/sh\nif [ "$1" = formats ]; then\n  cat >/dev/null; echo \'{"valid":true}\'\nelif [ "$1" = clients ]; then\n  cat >/dev/null; echo \'{"valid":true}\'\nelse echo \'bridget 0.5.0\'; fi\n')
        old.chmod(0o700)
        link = home / ".local/bin/bridget"
        link.parent.mkdir(parents=True)
        link.symlink_to(old)
        update.atomic_json(namespace / "update-host.json", {"host": "fixture", "services": ["core"]})
        with patch.object(update.platform, "system", return_value="Linux"), patch.object(update.platform, "machine", return_value="x86_64"):
            updater = update.Updater(home, namespace)
        c = update.candidate(self.metadata(), "0.5.0", "linux-x86_64")
        new = install / "v0.6.0-auto/bin/bridget"
        new.parent.mkdir(parents=True)
        new.write_text('#!/bin/sh\nif [ "$1:$2" = formats:report ]; then echo \'{}\'\nelif [ "$1:$2" = formats:validate-report ]; then cat >/dev/null; echo \'{"valid":true}\'\nelif [ "$1:$2" = clients:validate-report ]; then cat >/dev/null; echo \'{"valid":true}\'\nelif [ "$1" = clients ]; then echo \'{"version":1,"verdict":"compatible"}\'\nelse echo \'bridget 0.6.0\'; fi\n')
        new.chmod(0o700)
        digest = update.hashlib.sha256(new.read_bytes()).hexdigest()
        update.atomic_json(new.parent.parent / "receipt.json", {"version": "0.6.0", "sha256": digest})
        updater.save(candidate=c, checked_at=int(update.time.time()))
        return updater, old, new

    def test_mac_legacy_config_excludes_t3_from_checks_and_restarts(self):
        worker = "com.bridget.worker.monordinateur"
        with tempfile.TemporaryDirectory() as temp:
            fixture, _, _ = self.fixture(Path(temp))
            path = fixture.root / "update-host.json"
            with patch.object(update.platform, "system", return_value="Darwin"):
                for alias in ("t3", "com.bridget.t3"):
                    config = {"host": "monordinateur", "services": [alias, worker]}
                    update.atomic_json(path, config)
                    updater = update.Updater(fixture.home, fixture.root)
                    self.assertEqual(updater.services, [worker])
                    self.assertEqual(update.private_json(path), config)
                    with self.assertRaisesRegex(update.Refused, "update_service_invalid"):
                        update.service_command("darwin", "restart", alias)
                    with self.assertRaisesRegex(update.Refused, "update_service_invalid"):
                        update.setup(fixture.home, fixture.root, "monordinateur", [alias, worker])
                    update.atomic_json(path, dict(config, services=[alias]))
                    with self.assertRaisesRegex(update.Refused, "update_service_invalid"):
                        update.Updater(fixture.home, fixture.root)

    def test_background_sync_single_flight_and_error_visibility(self):
        with tempfile.TemporaryDirectory() as temp:
            updater, _, _ = self.fixture(Path(temp))
            with patch.object(update.threading, "Thread") as thread:
                updater.start_automanaged()
                thread.return_value.is_alive.return_value = True
                updater.start_automanaged()
                thread.return_value.start.assert_called_once()
            for code in (1, "timeout"):
                with patch.object(update.subprocess, "run") as run, patch("sys.stdout", new_callable=io.StringIO) as out:
                    if code == "timeout":
                        run.side_effect = update.subprocess.TimeoutExpired("sync", 300)
                    else:
                        run.return_value.returncode = code
                    updater.run_automanaged()
                    self.assertEqual(json.loads(out.getvalue())["automanaged_exit"], code)

    def test209_client_refusal_happens_before_prepare_restart_and_switch(self):
        for verdict in ["client_update_required", "client_check_unavailable"]:
            with self.subTest(verdict=verdict), tempfile.TemporaryDirectory() as temp:
                updater, old, new = self.fixture(Path(temp))
                report = {"version": 1, "verdict": verdict}
                new.write_text("#!/bin/sh\nif [ \"$1\" = clients ]; then echo '" + json.dumps(report) +
                               "'; exit 1; else echo 'bridget 0.6.0'; fi\n")
                update.atomic_json(new.parent.parent / "receipt.json",
                                   {"version": "0.6.0", "sha256": update.file_digest(new)})
                with patch.object(update, "rpc", return_value={"status":"ok","automatic":True}) as rpc, patch.object(update, "restart") as restart:
                    updater.step()
                self.assertFalse(any(call.args[1] == "prepare" for call in rpc.call_args_list))
                restart.assert_not_called()
                self.assertEqual(updater.link.resolve(), old)
                self.assertEqual(updater.state["stage"], verdict)
                self.assertEqual(updater.state["client_compatibility"], report)

    def test209_candidate_check_failure_has_no_private_output_or_activation(self):
        with tempfile.TemporaryDirectory() as temp:
            updater, old, new = self.fixture(Path(temp))
            new.write_text("#!/bin/sh\nif [ \"$1\" = clients ]; then echo PRIVATE-OUTPUT; exit 7; else echo 'bridget 0.6.0'; fi\n")
            update.atomic_json(new.parent.parent / "receipt.json",
                               {"version":"0.6.0","sha256":update.file_digest(new)})
            with patch.object(update, "rpc", return_value={"status":"ok","automatic":True}) as rpc, patch.object(update, "restart") as restart:
                updater.step()
            self.assertEqual(updater.state["stage"], "client_check_unavailable")
            self.assertNotIn("PRIVATE-OUTPUT", json.dumps(updater.state))
            self.assertFalse(any(call.args[1] == "prepare" for call in rpc.call_args_list))
            restart.assert_not_called()
            self.assertEqual(updater.link.resolve(), old)

    def test209_unconfirmed_probe_stop_is_not_automatically_repeated(self):
        with tempfile.TemporaryDirectory() as temp:
            updater, old, new = self.fixture(Path(temp))
            report={"version":1,"verdict":"client_check_unavailable","clients":[{"state":"probe_stop_unconfirmed"}]}
            with patch.object(update,"client_check",return_value=report) as check, patch.object(update,"rpc",return_value={"status":"ok","automatic":True}) as rpc, patch.object(update,"restart") as restart:
                updater.step()
                updater.step()
            self.assertEqual(check.call_count,1)
            self.assertEqual(updater.state["client_probe_block_generation"],0)
            restart.assert_not_called()
            self.assertFalse(any(call.args[1]=="prepare" for call in rpc.call_args_list))
            self.assertEqual(updater.link.resolve(),old)

    def test307_installed_up_to_date_clears_stale_candidate_despite_old_probe_block(self):
        with tempfile.TemporaryDirectory() as temp:
            updater, old, _new = self.fixture(Path(temp))
            updater.save(
                candidate={"version": "0.5.0", "url": update.BASE + "v0.5.0/bridget-0.5.0-x.tar.gz",
                           "size": 10, "sha256": "0" * 64, "member": "bridget-0.5.0-x/bridget"},
                client_probe_block_generation=0,
                error="update_client_check_unavailable",
            )
            with patch.object(update, "rpc", return_value={"status": "ok", "automatic": True, "check_generation": 0}), \
                 patch.object(update, "healthy", return_value=True), \
                 patch.object(update, "client_check") as check, \
                 patch.object(update, "restart") as restart:
                updater.step()
            check.assert_not_called()
            restart.assert_not_called()
            self.assertEqual(updater.state["stage"], "up_to_date")
            self.assertIsNone(updater.state["candidate"])

    def test209_both_candidate_streams_are_bounded_without_raw_output(self):
        with tempfile.TemporaryDirectory() as temp:
            p=Path(temp)/"probe"
            for stream in ["stdout","stderr"]:
                body = "import os\nfor i in range(1024): os.write(" + ("1" if stream=="stdout" else "2") + ", b'x'*4096)\n"
                p.write_text("#!/usr/bin/env python3\n"+body)
                p.chmod(0o700)
                if stream=="stdout":
                    with self.assertRaisesRegex(update.Refused,"update_client_check_unavailable"):
                        update.bounded_client_command([str(p)])
                else:
                    code, raw=update.bounded_client_command([str(p)])
                    self.assertEqual((code,raw),(0,b""))

    def test221_storage_report_uses_fresh_nonce_candidate_hash_and_installed_validator(self):
        with tempfile.TemporaryDirectory() as temp:
            updater, old, new = self.fixture(Path(temp))
            raw = b'{"version":1}'
            def command(args, input_bytes=None):
                if args[2] == "report":
                    self.assertEqual(Path(args[0]), new)
                    self.assertEqual(len(args[4]), 32)
                    return 0, raw
                self.assertEqual(Path(args[0]), old)
                self.assertEqual(args[2], "validate-report")
                self.assertEqual(input_bytes, raw)
                self.assertEqual(args[-1], update.file_digest(new))
                return 0, b'{"valid":true}'
            with patch.object(update, "bounded_client_command", side_effect=command) as run:
                result = update.storage_check(new, old)
            self.assertEqual(result["status"], "compatible")
            self.assertEqual(run.call_args_list[0].args[0][4], run.call_args_list[1].args[0][4])
            self.assertEqual(updater.link.resolve(), old)

    def test221_storage_report_unknown_oversized_or_incompatible_stays_closed(self):
        with tempfile.TemporaryDirectory() as temp:
            _, old, new = self.fixture(Path(temp))
            for responses, code in [
                ([(2,b"PRIVATE")], "update_storage_reader_unverified"),
                ([(0,b"x"*8193)], "update_storage_reader_unverified"),
                ([(0,b"{}"),(0,b'{"valid":true,"PRIVATE":1}')], "update_storage_reader_unverified"),
                ([(0,b"{}"),(1,b'{"code":"storage_reader_incompatible"}')], "update_storage_reader_incompatible"),
                ([(0,b"{}"),(2,b"PRIVATE")], "update_storage_reader_unverified"),
            ]:
                with self.subTest(responses=code), patch.object(update, "bounded_client_command", side_effect=responses):
                    with self.assertRaisesRegex(update.Refused, "^"+code+"$"):
                        update.storage_check(new, old)
            with patch.object(update, "bounded_client_command", side_effect=[(0,b"{}"),(0,b'{"valid":true}')]), patch.object(update,"file_digest",side_effect=["a"*64,"b"*64]):
                with self.assertRaisesRegex(update.Refused,"update_storage_reader_unverified"):
                    update.storage_check(new, old)

    def test221_storage_refusal_precedes_prepare_link_and_restart(self):
        with tempfile.TemporaryDirectory() as temp:
            updater, old, new = self.fixture(Path(temp))
            with patch.object(update,"storage_check",side_effect=update.Refused("update_storage_reader_incompatible")), patch.object(update,"rpc",return_value={"status":"ok","automatic":True}) as rpc, patch.object(update,"restart") as restart:
                updater.step()
            restart.assert_not_called()
            self.assertFalse(any(call.args[1]=="prepare" for call in rpc.call_args_list))
            self.assertEqual(updater.link.resolve(),old)
            self.assertEqual(updater.state["storage_compatibility"]["code"],"update_storage_reader_incompatible")
            self.assertNotIn("PRIVATE",json.dumps(updater.state))

    def test221_rollback_uses_new_reader_floor_and_preserves_failed_activation_when_unknown(self):
        with tempfile.TemporaryDirectory() as temp:
            updater, old, new = self.fixture(Path(temp))
            policy={"status":"ok","automatic":True,"expires_at":update.time.time()+180}
            with patch.object(update,"storage_check",side_effect=[{"status":"compatible"},update.Refused("update_storage_reader_unverified")]) as check, patch.object(update,"rpc",return_value=policy), patch.object(update,"restart") as restart, patch.object(update,"healthy",return_value=False):
                with self.assertRaisesRegex(update.Refused,"update_storage_reader_unverified"):
                    updater.step()
            self.assertEqual(check.call_args_list[-1].args,(old,new))
            self.assertEqual(updater.link.resolve(),new)
            self.assertIsNotNone(updater.state["activation"])
            restart.assert_called_once()

    def test221_recovery_checks_new_floor_before_prepare_even_when_link_is_old(self):
        with tempfile.TemporaryDirectory() as temp:
            updater, old, new = self.fixture(Path(temp))
            action={"old":str(old),"new":str(new),"token":"token","version":"0.6.0"}
            updater.save(activation=action)
            with patch.object(update,"storage_check",side_effect=update.Refused("update_storage_reader_incompatible")) as check, patch.object(update,"rpc") as rpc, patch.object(update,"restart") as restart:
                with self.assertRaisesRegex(update.Refused,"update_storage_reader_incompatible"):
                    updater.recover()
            check.assert_called_once_with(old,new)
            rpc.assert_not_called()
            restart.assert_not_called()
            self.assertEqual(updater.link.resolve(),old)
            self.assertEqual(updater.state["activation"],action)

    def test_disabled_never_downloads_or_prepares(self):
        with tempfile.TemporaryDirectory() as temp:
            updater, old, _ = self.fixture(Path(temp))
            with patch.object(update, "rpc", return_value={"status": "ok", "automatic": False}) as rpc, patch.object(update, "download") as download:
                updater.step()
            download.assert_not_called()
            self.assertFalse(any(call.args[1] == "prepare" for call in rpc.call_args_list))
            self.assertEqual(updater.link.resolve(), old)

    def test_berges_lock_through_verification_and_replacement_detection(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            lock = home / "dss-tour.verrou"
            with lock.open("w") as other:
                with contextlib.ExitStack() as stack:
                    check = update.activation_slot(stack, home, "berges")
                    check()
                    with self.assertRaises(BlockingIOError):
                        fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    lock.rename(home / "old")
                    lock.touch()
                    with self.assertRaisesRegex(update.ActivationReserved, "remplacé"):
                        check()
                fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_reservation_defers_both_before_and_after_prepare(self):
        for late in (False, True):
            with self.subTest(late=late), tempfile.TemporaryDirectory() as temp:
                updater, old, new = self.fixture(Path(temp))
                panel = updater.home / "dot-calcul.stop"
                if not late:
                    panel.touch()
                actions = []

                def rpc(binary, action, *args, actions=actions, panel=panel):
                    actions.append(action)
                    if action == "prepare":
                        panel.touch()
                    return {"status": "ok", "automatic": True, "expires_at": update.time.time() + 180}

                with patch.object(update, "rpc", side_effect=rpc), patch.object(update, "restart") as restart, \
                     patch.object(update, "healthy", return_value=True):
                    updater.activate(new, "0.6.0")
                self.assertEqual("prepare" in actions, late)
                self.assertEqual("finish" in actions, late)
                restart.assert_not_called()
                self.assertEqual(updater.link.resolve(), old)
                self.assertEqual(updater.state["stage"], "waiting_idle")
                self.assertIn("activation_reserved", updater.state["error"])
                self.assertTrue(panel.exists())

    def test_active_mission_defers_and_does_not_restart_services(self):
        with tempfile.TemporaryDirectory() as temp:
            updater, old, _ = self.fixture(Path(temp))
            def rpc(binary, action, *args):
                if action == "prepare":
                    raise update.Refused("update_missions_active_or_unconfirmed")
                return {"status": "ok", "automatic": True}
            with patch.object(update, "rpc", side_effect=rpc), patch.object(update, "restart") as restart:
                updater.step()
            restart.assert_not_called()
            self.assertEqual(updater.link.resolve(), old)
            self.assertEqual(updater.state["stage"], "waiting_idle")

    def test_health_failure_restores_link_and_does_not_retry_same_failed_version(self):
        with tempfile.TemporaryDirectory() as temp:
            updater, old, new = self.fixture(Path(temp))
            def rpc(binary, action, *args):
                return {"status": "ok", "automatic": True, "expires_at": update.time.time() + 180}
            with patch.object(update, "rpc", side_effect=rpc), patch.object(update, "restart") as restart, patch.object(update, "healthy", side_effect=[False, True]):
                with self.assertRaisesRegex(update.Refused, "update_health_failed"):
                    updater.step()
                self.assertEqual(restart.call_count, 2)
                self.assertEqual(updater.link.resolve(), old)
                self.assertEqual(updater.state["failed_version"], "0.6.0")
                restart.reset_mock()
                updater.step()
                restart.assert_not_called()
            self.assertTrue(new.exists())

    def test_success_releases_barrier_after_health_and_cleanup_failure_never_rolls_back(self):
        with tempfile.TemporaryDirectory() as temp:
            updater, _, new = self.fixture(Path(temp))
            events = []
            def rpc(binary, action, *args):
                events.append(action)
                return {"status": "ok", "automatic": True, "expires_at": update.time.time() + 180}
            with patch.object(update, "rpc", side_effect=rpc), patch.object(update, "restart") as restart, patch.object(update, "healthy", return_value=True), patch.object(updater, "cleanup", side_effect=OSError("busy")):
                updater.step()
            restart.assert_called_once()
            self.assertEqual(updater.link.resolve(), new)
            self.assertIsNone(updater.state["activation"])
            self.assertIn("finish", events)
            self.assertEqual(updater.state["cleanup"], "inventory_unavailable")

    def test_lost_finish_reply_does_not_rollback_after_barrier_may_have_reopened(self):
        with tempfile.TemporaryDirectory() as temp:
            updater, _, new = self.fixture(Path(temp))
            def rpc(binary, action, *args):
                if action == "finish":
                    raise update.Refused("update_daemon_unavailable")
                return {"status": "ok", "automatic": True, "expires_at": update.time.time() + 180}
            with patch.object(update, "rpc", side_effect=rpc), patch.object(update, "restart") as restart, patch.object(update, "healthy", return_value=True):
                with self.assertRaisesRegex(update.Refused, "update_daemon_unavailable"):
                    updater.step()
            restart.assert_called_once()
            self.assertEqual(updater.link.resolve(), new)
            self.assertIsNone(updater.state["activation"])

    def test_explicit_install_works_with_auto_off_but_only_for_selected_version(self):
        with tempfile.TemporaryDirectory() as temp:
            updater, old, new = self.fixture(Path(temp))
            policy={"status":"ok","automatic":False,"install_target":"0.7.0","expires_at":update.time.time()+180}
            with patch.object(update,"rpc",side_effect=lambda *a:policy), patch.object(update,"restart") as restart, patch.object(update,"healthy",return_value=True), patch.object(updater,"cleanup"):
                updater.step()
                restart.assert_not_called()
                self.assertEqual(updater.link.resolve(),old)
                policy["install_target"]="0.6.0"
                updater.step()
                restart.assert_called_once()
                self.assertEqual(updater.link.resolve(),new)

    def test_current_file_with_old_loaded_service_waits_for_the_same_gate(self):
        with tempfile.TemporaryDirectory() as temp:
            updater, old, new = self.fixture(Path(temp))
            update.switch_link(updater.link, new)
            updater.save(candidate=None, rollback=str(old))
            def rpc(binary, action, *args):
                if action == "prepare":
                    raise update.Refused("update_missions_active_or_unconfirmed")
                return {"status": "ok", "automatic": True}
            with patch.object(update, "rpc", side_effect=rpc), patch.object(update, "healthy", return_value=False), patch.object(update, "restart") as restart:
                updater.step()
            restart.assert_not_called()
            self.assertEqual(updater.state["stage"], "waiting_idle")
            self.assertEqual(updater.link.resolve(), new)

    def test_disabling_during_prepare_prevents_switch(self):
        with tempfile.TemporaryDirectory() as temp:
            updater, old, _ = self.fixture(Path(temp))
            state={"automatic":True}
            def rpc(binary,action,*args):
                if action=="prepare":state["automatic"]=False
                return {"status":"ok","automatic":state["automatic"],"expires_at":update.time.time()+180}
            with patch.object(update,"rpc",side_effect=rpc),patch.object(update,"restart") as restart:
                updater.step()
            restart.assert_not_called()
            self.assertEqual(updater.link.resolve(),old)



class Updates224Tests(unittest.TestCase):
    def test_machine_units_are_explicit_and_closed(self):
        for machine in ["sysle2", "ksstore", "cartae"]:
            name = "bridget-worker-" + machine + ".service"
            self.assertEqual(update.service_command("linux", "restart", name),
                             ["systemctl", "--user", "restart", name])
        self.assertEqual(update.service_name("darwin", "com.bridget.worker.monordinateur"),
                         "com.bridget.worker.monordinateur")
        self.assertEqual(update.service_name("linux", "worker"), "bridget-worker-cartae.service")
        for name in ["ssh.service", "../bridget-worker-sys.service", "bridget-updates.service",
                     "bridget-worker-sys.service;reboot", "/tmp/bridget-worker-sys.service"]:  # noqa: S108  valeur de refus testée, aucun fichier créé
            with self.assertRaises(update.Refused):
                update.service_name("linux", name)

    def test_setup_creates_only_the_update_service_and_is_idempotent(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp)
            root = home / "state"
            root.mkdir(mode=0o700)
            binary = home / "installed/bridget"
            binary.parent.mkdir()
            binary.write_text("fixture")
            link = home / ".local/bin/bridget"
            link.parent.mkdir(parents=True)
            link.symlink_to(binary)
            unit = "bridget-worker-sysle2.service"
            with patch.object(update.platform, "system", return_value="Linux"), \
                 patch.object(update.subprocess, "run") as run:
                import fcntl
                with (root / "update-host.lock").open("w") as held:
                    fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    with self.assertRaisesRegex(update.Refused, "update_setup_watcher_busy"):
                        update.setup(home, root, "sysle2", [unit])
                    self.assertFalse((root / "update-host.json").exists())
                self.assertEqual(update.setup(home, root, "sysle2", [unit])["status"], "ok")
                original = (home / ".config/systemd/user/bridget-updates.service").read_bytes()
                update.setup(home, root, "sysle2", [unit])
                self.assertEqual(original, (home / ".config/systemd/user/bridget-updates.service").read_bytes())
                commands = [call.args[0] for call in run.call_args_list]
                self.assertNotIn(["systemctl", "--user", "restart", unit], commands)
                self.assertNotIn(["systemctl", "--user", "start", unit], commands)
                with self.assertRaises(update.Refused):
                    update.setup(home, root, "another-host", [unit])
            self.assertEqual(update.private_json(root / "update-host.json"),
                             {"host": "sysle2", "services": [unit]})
            self.assertIn(b"SendSIGKILL=no", original)

    def test_worker_configuration_no_longer_requires_cartae(self):
        with tempfile.TemporaryDirectory() as temp:
            updater = Updates179Tests().fixture(Path(temp))[0]
            update.atomic_json(updater.root / "update-host.json",
                              {"host": "ksstore", "services": ["bridget-worker-ksstore.service"]})
            with patch.object(update.platform, "system", return_value="Linux"), \
                 patch.object(update.platform, "machine", return_value="x86_64"):
                actual = update.Updater(updater.home, updater.root)
            self.assertEqual(actual.services, ["bridget-worker-ksstore.service"])

    def test_stopped_service_is_preserved_before_activation(self):
        with tempfile.TemporaryDirectory() as temp:
            updater, old, executable = Updates179Tests().fixture(Path(temp))
            before = updater.link.resolve()
            with patch.object(update, "rpc", return_value={"status":"ok","automatic":True}), \
                 patch.object(update, "services_running", return_value=False), \
                 patch.object(update, "restart") as restart, patch.object(update, "client_check") as check:
                updater.activate(executable, "0.6.0")
            restart.assert_not_called()
            check.assert_not_called()
            self.assertEqual(updater.link.resolve(), before)
            self.assertEqual(updater.state["stage"], "service_inactive")


if __name__ == "__main__":
    unittest.main()
