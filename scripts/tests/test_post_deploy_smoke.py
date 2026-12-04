#!/usr/bin/env python3
"""Tests unitaires pour scripts/post-deploy-smoke.py."""

from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest import mock

SCRIPT_PATH = Path(__file__).resolve().parent.parent / "post-deploy-smoke.py"
SPEC = importlib.util.spec_from_file_location("post_deploy_smoke", SCRIPT_PATH)
assert SPEC and SPEC.loader
smoke = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(smoke)


class PostDeploySmokeTests(unittest.TestCase):
    def test_same_host_git_prepare_smoke_passes_in_isolated_tempdir(self):
        prep_script = Path(__file__).resolve().parent.parent / "prepare-project.py"
        res = smoke.check_same_host_git_prepare(prep_script)
        self.assertTrue(res["ok"], res)
        self.assertTrue(res["with_origin_ok"])
        self.assertEqual(res["without_origin_refusal"], "project_preparation_git_remote_missing")

    def test_rollback_pointer_validation_detects_valid_and_missing_targets(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fake_bin = root / "bridget-old"
            fake_bin.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            os.chmod(fake_bin, 0o755)

            state = root / "update-host-state.json"
            state.write_text(json.dumps({"rollback": str(fake_bin)}), encoding="utf-8")
            ok_res = smoke.check_rollback_pointers(local_state_path=state, master_ssh=None)
            self.assertTrue(ok_res["ok"], ok_res)

            state.write_text(json.dumps({"rollback": str(root / "missing-bin")}), encoding="utf-8")
            bad_res = smoke.check_rollback_pointers(local_state_path=state, master_ssh=None)
            self.assertFalse(bad_res["ok"], bad_res)

    def test_daemon_status_checks_running_and_expected_build_id(self):
        payload = json.dumps({"running": True, "build_id": "5e570b60127b", "connected_agents": 42})
        cp = subprocess.CompletedProcess([], 0, stdout=payload, stderr="")
        with mock.patch.object(smoke, "_run_cmd", return_value=cp):
            ok_res = smoke.check_daemon_status("/usr/bin/true", expected_build_id="5e570b60127b")
            bad_res = smoke.check_daemon_status("/usr/bin/true", expected_build_id="000000000000")
        self.assertTrue(ok_res["ok"])
        self.assertFalse(bad_res["ok"])


if __name__ == "__main__":
    unittest.main()
