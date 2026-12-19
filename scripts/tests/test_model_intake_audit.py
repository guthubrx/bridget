"""Tests hors reseau de scripts/model-intake-audit.py."""

import importlib.util
import json
from pathlib import Path
import sqlite3
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]


def load_module():
    spec = importlib.util.spec_from_file_location("model_intake_audit", ROOT / "model-intake-audit.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


audit = load_module()


class ModelIntakeAuditTests(unittest.TestCase):
    def _fixture(self):
        agents = {
            "routing_policy": {
                "connections": [
                    {"connection_id": "antigravity-cartae", "machine_id": "cartae", "engine": "antigravity", "enabled": True},
                    {"connection_id": "account-antigravity-gmail-cartae", "machine_id": "cartae", "engine": "antigravity", "enabled": True},
                    {"connection_id": "antigravity-berges", "machine_id": "berges", "engine": "antigravity", "enabled": True},
                    {"connection_id": "codex-cartae-normal", "machine_id": "cartae", "engine": "codex", "enabled": True},
                ],
                "model_catalog": {
                    "antigravity-cartae": [
                        {"model": "gemini-4-neon-high"},
                        {"model": "gemini-helium-high"},
                        {"model": "gemini-helium-low"},
                    ],
                    "account-antigravity-gmail-cartae": [
                        {"model": "gemini-4-neon-high"},
                    ],
                    "antigravity-berges": [
                        {"model": "gemini-helium-xhigh"},
                        {"model": "gemini-argon-high"},
                        {"model": "gemini-pro-orchestrator-argon"},
                    ],
                    "codex-cartae-normal": [
                        {"model": "gpt-6.3-astra"},
                    ],
                },
            }
        }
        settings = {
            "classes": {
                "S": ["gpt-6.3-astra"],
                "A": ["gemini-4-neon"],
                "B": ["gemini-helium", "claude-sonnet-5-5"],
                "C": ["gpt-6.2-sol"],
            },
            "archived_models": ["gemini-4-hydrogen"],
            "model_release_dates": {"gemini-helium": "2026-12"},
        }
        return agents, settings

    def test_coverage_and_unclassified_detection(self):
        agents, settings = self._fixture()
        cov = audit.audit_model_coverage(agents, "gemini-helium")
        self.assertEqual(cov["present_count"], 2)
        self.assertEqual(cov["missing_count"], 1)
        self.assertEqual(cov["missing"][0]["connection_id"], "account-antigravity-gmail-cartae")

        uncl = audit.discover_unclassified_models(agents, settings)
        self.assertEqual([u["model"] for u in uncl], ["gemini-argon"])

    def test_classification_states(self):
        _, settings = self._fixture()
        self.assertEqual(audit.classify_model(settings, "gemini-helium-high")["class"], "B")
        self.assertEqual(audit.classify_model(settings, "gemini-helium-high")["rank"], 0)
        self.assertEqual(audit.classify_model(settings, "gemini-4-hydrogen-low")["status"], "archived")
        self.assertEqual(audit.classify_model(settings, "gemini-argon-high")["status"], "unclassified")

    def test_local_db_stats_aggregation_and_cli_json(self):
        agents, settings = self._fixture()
        now = int(time.time())
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            agents_path = root / "agents.json"
            settings_path = root / "settings.json"
            db_path = root / "bridget.db"
            agents_path.write_text(json.dumps(agents), encoding="utf-8")
            settings_path.write_text(json.dumps(settings), encoding="utf-8")

            con = sqlite3.connect(db_path)
            con.execute("CREATE TABLE native_delegations (task_id TEXT, payload TEXT)")
            rows = [
                ("t1", {"state": "result_available", "started_at": now - 200, "completed_at": now - 100, "request": {"model": "gemini-helium-high"}}),
                ("t2", {"state": "completed", "started_at": now - 300, "completed_at": now - 120, "request": {"model": "gemini-helium-medium"}}),
                ("t3", {"state": "failed", "started_at": now - 500, "completed_at": now - 440, "request": {"model": "gemini-helium-low"}}),
                ("t4", {"state": "result_available", "started_at": now - 20 * 86400, "completed_at": now - 20 * 86400 + 50, "request": {"model": "gemini-helium-high"}}),
            ]
            con.executemany(
                "INSERT INTO native_delegations VALUES (?, ?)",
                [(tid, json.dumps(payload)) for tid, payload in rows],
            )
            con.commit()
            con.close()

            stats = audit.collect_db_stats_local(str(db_path), window_days=7)
            self.assertEqual(stats["gemini-helium"]["total"], 3)
            self.assertEqual(stats["gemini-helium"]["completed"], 2)
            self.assertEqual(stats["gemini-helium"]["failed"], 1)
            self.assertEqual(stats["gemini-helium"]["success_rate_pct"], 66.7)
            self.assertEqual(stats["gemini-helium"]["median_duration_secs"], 100)

            report = audit.build_report(
                agents=agents,
                settings=settings,
                stats=stats,
                model="gemini-helium",
                engine_filter=None,
                window_days=7,
                check_cli=False,
            )
            txt = audit.format_text(report)
            self.assertIn("AUDIT MODELE : gemini-helium", txt)
            self.assertIn("MANQUE", txt)
            self.assertIn("2/3 reussies", txt)


if __name__ == "__main__":
    unittest.main()
