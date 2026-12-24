"""Session 243 : première vue d'un projet neuf vers une autre machine."""
import importlib.util
import unittest
from unittest.mock import patch
import subprocess
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "prepare-project.py"
spec = importlib.util.spec_from_file_location("prepare_project", SCRIPT)
prep = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prep)


class PremiereVue(unittest.TestCase):
    def test_prepare_bundle_timeout_does_not_repeat_the_upload(self):
        link = dict(remote_root='/target', known_hosts='/known', identity='/identity',
                    port='22', user='fixture', host='fixture.invalid')
        with patch.object(prep.subprocess, 'run',
                          side_effect=subprocess.TimeoutExpired('ssh', prep.TIMEOUT)) as run:
            with self.assertRaisesRegex(prep.Refused, '^project_preparation_ssh_prepare_timeout$'):
                prep.ssh(link, {}, 'prepare', bundle=Path(__file__))
        run.assert_called_once()
        self.assertIn('ConnectionAttempts=2', run.call_args.args[0])
        self.assertEqual(run.call_args.kwargs['timeout'], prep.TIMEOUT)
        self.assertTrue(run.call_args.kwargs['stdin'].closed)

    def test_prepare_retries_only_the_connection_not_the_command(self):
        link = dict(remote_root='/target', known_hosts='/known', identity='/identity',
                    port='22', user='fixture', host='fixture.invalid')
        # Une sortie distante 255 peut suivre une écriture. Ne pas réexécuter
        # le processus, même si sa sortie ressemble à une erreur de connexion.
        err = b'ssh: connect to host private port 22: Bad file descriptor\r\n'
        for operation in ('inspect', 'prepare'):
            with self.subTest(operation=operation), patch.object(
                    prep.subprocess, 'run', return_value=subprocess.CompletedProcess(
                        [], 255, b'', err)) as run:
                with self.assertRaises(prep.Refused) as refused:
                    prep.ssh(link, {}, operation)
                run.assert_called_once()
                argv = run.call_args.args[0]
                attempts = [v for v in argv if v.startswith('ConnectionAttempts=')]
                self.assertEqual(attempts, ['ConnectionAttempts=2'] if operation == 'prepare' else [])
                self.assertIn('StrictHostKeyChecking=yes', argv)
                self.assertEqual(refused.exception.detail, dict(
                    operation=operation, exit_code=255, stderr_signature='connect_bad_descriptor'))

    def test_transport_refuse_conserve_operation_et_exit_sans_sortie_privee(self):
        link = dict(remote_root='/target', known_hosts='/known', identity='/identity',
                    port='22', user='fixture', host='fixture.invalid')
        result = subprocess.CompletedProcess([], 255, b'private output', b'private stderr')
        with patch.object(prep.subprocess, 'run', return_value=result):
            with self.assertRaises(prep.Refused) as refused:
                prep.ssh(link, {}, 'inspect')
        self.assertEqual(str(refused.exception), 'project_preparation_process_failed')
        self.assertEqual(refused.exception.detail, dict(operation='inspect', exit_code=255, stderr_signature='unobserved'))
        self.assertNotIn('private', repr(refused.exception.detail))

    def test_spec277_ssh_failure_labels_are_closed_and_conservative(self):
        cases = [(b'Host key verification failed.', 'host_key_verification_failed'),
                 (b'fixture@private: Permission denied (publickey).', 'permission_denied'),
                 (b'ssh: connect to host private port 22: Connection refused', 'connection_refused'),
                 (b'ssh: connect to host private port 22: Connection timed out', 'connection_timed_out'),
                 (b'ssh: connect to host private port 22: Operation timed out', 'connection_timed_out'),
                 (b'ssh: Could not resolve hostname private: Name or service not known', 'name_resolution_failed'),
                 (b'kex_exchange_identification: Connection closed by remote host', 'connection_closed'),
                 (b'kex_exchange_identification: read: Connection reset by peer', 'connection_reset'),
                 (b'Connection closed by private port 22', 'connection_closed'),
                 (b'ssh: connect to host private port 2222: Bad file descriptor', 'connect_bad_descriptor'),
                 (b'write: Bad file descriptor', 'unobserved'),
                 (b'ssh: connect to host private port 22: Bad file descriptor extra', 'unobserved'),
                 (b'ssh: connect to host private port 22: Bad file descriptor\nConnection refused', 'unobserved'),
                 (b'Read from remote host private: Connection reset by peer', 'connection_reset'),
                 (b'ssh: connect to host private port 22: No route to host', 'network_unreachable'),
                 (b'ssh: connect to host private port 22: Network is unreachable', 'network_unreachable'),
                 (b'mux_client_request_session: session request failed: private', 'channel_open_failed'),
                 (b'channel 4: open failed: administratively prohibited: private', 'channel_open_failed'),
                 (b'', 'stderr_empty'),
                 (b'private diagnostic not classified', 'unobserved')]
        for raw, expected in cases:
            with self.subTest(expected=expected):
                self.assertEqual(prep.ssh_stderr_signature(255, raw), expected)
                self.assertEqual(prep.ssh_stderr_signature(1, raw), 'unobserved')
        self.assertEqual(prep.ssh_stderr_signature(255, cases[0][0] + cases[1][0]), 'unobserved')
        self.assertEqual(prep.ssh_stderr_signature(255, b'x' * 65536 + cases[0][0]), 'unobserved')

    def test_spec277_ssh_detail_retains_label_without_private_output(self):
        link = dict(remote_root='/target', known_hosts='/known', identity='/identity',
                    port='22', user='fixture', host='fixture.invalid')
        result = subprocess.CompletedProcess([], 255, b'private output',
                    b'kex_exchange_identification: Connection closed by remote host: private')
        with patch.object(prep.subprocess, 'run', return_value=result):
            with self.assertRaises(prep.Refused) as refused:
                prep.ssh(link, {}, 'inspect')
        self.assertEqual(refused.exception.detail,
                         dict(operation='inspect', exit_code=255, stderr_signature='connection_closed'))
        self.assertNotIn('private', repr(refused.exception.detail))

    def test_sortie_trop_grande_est_distinguee_du_transport(self):
        link = dict(remote_root='/target', known_hosts='/known', identity='/identity',
                    port='22', user='fixture', host='fixture.invalid')
        result = subprocess.CompletedProcess([], 0, b'x' * 33, b'private stderr')
        with patch.object(prep, 'MAX_JSON', 32), patch.object(prep.subprocess, 'run', return_value=result):
            with self.assertRaisesRegex(prep.Refused, '^project_preparation_output_limit$'):
                prep.ssh(link, {}, 'prepare')

    def test_projet_neuf_distant_est_prepare_avant_la_vue(self):
        request = {"machine_id": "cartae", "origin_host": "monordinateur"}
        self.assertTrue(prep.first_view_prepares_project(True, "auto-x", {"mappings": {}}, request))

    def test_projet_connu_reste_en_lecture(self):
        request = {"machine_id": "cartae", "origin_host": "monordinateur"}
        selected = {"mappings": {"auto-x": {}}}
        self.assertFalse(prep.first_view_prepares_project(True, "auto-x", selected, request))

    def test_meme_machine_et_worker_distinct_prepare_la_vue_neuve(self):
        local = {"machine_id": "monordinateur", "origin_host": "monordinateur"}
        self.assertTrue(prep.first_view_prepares_project(True, "auto-x", {"mappings": {}}, local))
        remote = {"machine_id": "cartae", "origin_host": "monordinateur"}
        self.assertFalse(prep.first_view_prepares_project(False, "auto-x", {"mappings": {}}, remote))

    def test_spec412q_same_host_git_new_repo_and_first_commit_view_without_ssh(self):
        import json
        import os
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            repo = root / "roadmap"
            repo.mkdir()
            env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
            env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
            for args in (
                ["git", "init"],
                ["git", "config", "user.email", "test@example.invalid"],
                ["git", "config", "user.name", "Test"],
            ):
                subprocess.run(args, cwd=repo, env=env, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            (repo / "README.md").write_text("ok\n")
            subprocess.run(["git", "add", "README.md"], cwd=repo, env=env, check=True)
            subprocess.run(["git", "commit", "-m", "init"], cwd=repo, env=env, check=True, stdout=subprocess.PIPE)
            subprocess.run(
                ["git", "remote", "add", "origin", "https://github.com/guthubrx/75.roadmap.git"],
                cwd=repo,
                env=env,
                check=True,
            )
            head = subprocess.run(
                ["git", "rev-parse", "HEAD"], cwd=repo, env=env, check=True, stdout=subprocess.PIPE
            ).stdout.decode().strip()

            reg_dir = root / "reg"
            reg_dir.mkdir(mode=0o700)
            reg_path = reg_dir / "agents.json"
            reg_path.write_text(json.dumps({
                "machines": {
                    "monordinateur": {
                        "enabled": True,
                        "worker_id": "worker-mac",
                        "provisioning_revision": 1,
                        "credential_fingerprint": "a" * 64,
                        "mappings": {},
                    }
                }
            }))
            os.chmod(reg_path, 0o600)

            # Premier CommitView sur projet Git neuf sur la même machine : pas de SSH !
            res = prep.prepare({
                "registry": str(reg_path),
                "machine_id": "monordinateur",
                "origin_host": "monordinateur",
                "source_root": str(repo),
                "cwd": str(repo),
                "commit": head,
                "project_id": None,
                "origin_worker_registry": True,
                "objects_only": True,
            })
            self.assertFalse(res["needs_bundle"])
            self.assertTrue(res["project_id"].startswith("auto-"))
            self.assertEqual(res["mapping"]["remote_root"], str(repo))
            self.assertEqual(res["mapping"]["expected_git_identity"], "https://github.com/guthubrx/75.roadmap.git")

            # Sans adresse distante, le dépôt est reconnu par son chemin, puis
            # retrouvé tel quel même si une adresse est ajoutée plus tard.
            local = root / "local"
            subprocess.run(["git", "clone", "-q", str(repo), str(local)], check=True)
            subprocess.run(["git", "remote", "remove", "origin"], cwd=local, check=True)
            request = {
                "registry": str(reg_path), "machine_id": "monordinateur", "origin_host": "monordinateur",
                "source_root": str(local), "cwd": str(local), "commit": head, "project_id": None,
                "origin_worker_registry": True, "objects_only": True,
            }
            first = prep.prepare(dict(request))
            self.assertEqual(first["mapping"]["expected_git_identity"], str(local))
            subprocess.run(["git", "remote", "add", "origin", "https://example.invalid/local.git"], cwd=local, check=True)
            self.assertEqual(prep.prepare(dict(request))["mapping"], first["mapping"])

            # Un premier lancement depuis un dossier de travail secondaire
            # rattache le dépôt principal, pas ce dossier.
            main = root / "principal"
            linked = main / ".worktrees" / "essai"
            subprocess.run(["git", "clone", "-q", str(repo), str(main)], check=True)
            subprocess.run(["git", "remote", "remove", "origin"], cwd=main, check=True)
            subprocess.run(["git", "worktree", "add", "-q", "-b", "essai", str(linked)], cwd=main, check=True)
            second = prep.prepare(dict(request, source_root=str(main), cwd=str(linked)))
            self.assertEqual(second["mapping"]["remote_root"], str(main))
            self.assertEqual(second["mapping"]["expected_git_identity"], str(main))

            # Le chemin seul ne suffit pas : le dépôt doit encore être lisible.
            (local / ".git").rename(local / "ancien-git")
            authority = {"worker_id": "worker-mac", "provisioning_revision": 1, "credential_fingerprint": "a" * 64}
            with self.assertRaisesRegex(prep.Refused, "project_preparation_destination_occupied"):
                prep.remote_inspect(dict(request, project_id=first["project_id"], authority=authority), reg_path)

            long = root / ("a" * 130) / ("b" * 130)
            subprocess.run(["git", "clone", "-q", str(repo), str(long)], check=True)
            subprocess.run(["git", "remote", "remove", "origin"], cwd=long, check=True)
            with self.assertRaisesRegex(prep.Refused, "project_preparation_git_remote_missing"):
                prep.prepare(dict(request, source_root=str(long), cwd=str(long)))


if __name__ == "__main__":
    unittest.main()
