import importlib.util
import json
from pathlib import Path
import sqlite3
import unittest

spec = importlib.util.spec_from_file_location("postmortem", Path(__file__).parents[1] / "postmortem-graphes.py")
post = importlib.util.module_from_spec(spec)
spec.loader.exec_module(post)


class CoverageTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.executescript("""
            CREATE TABLE usage_samples(agent,input_tokens,output_tokens,cache_creation_input_tokens,
                                        cache_read_input_tokens,model,observed_at);
            CREATE TABLE native_delegations(task_id,payload);
            CREATE TABLE native_delegation_graphs(created_at,payload);
            INSERT INTO usage_samples VALUES('agent',1000000,0,0,0,'astra',2);
        """)
        task = {"created_at": 1, "child": "agent", "model": "astra"}
        self.db.execute("INSERT INTO native_delegations VALUES('p',?)", (json.dumps(task),))
        step = {"convergence": True, "convergence_state": {
            "outcome": "approved", "iterations": [{"producer_task_id": "p", "verdict": "approve"}]}}
        self.db.execute("INSERT INTO native_delegation_graphs VALUES(1,?)", (json.dumps({"steps": [step]}),))

    def test_complete(self):
        m = post.measure(self.db, 0, 3)
        self.assertTrue(m["couverture_couts"]["comparaison_possible"])
        self.assertEqual(m["cout_par_etape_approuvee_usd"], 5)

    def test_archive_unique_only_and_no_duplicate(self):
        self.db.executescript("""
            CREATE TABLE usage_attribution(task_id,agent_id,task_state,first_seen_at);
            INSERT INTO usage_attribution VALUES('p','agent','result_available',1);
        """)
        self.assertEqual(post.measure(self.db, 0, 3)["missions_retrouvees_apres_purge"], 0)
        self.db.execute("DELETE FROM native_delegations")
        m = post.measure(self.db, 0, 3)
        self.assertEqual(m["missions_retrouvees_apres_purge"], 1)
        self.assertEqual(m["cout_par_etape_approuvee_usd"], 5)
        self.db.execute("INSERT INTO usage_attribution VALUES('p','second','failed',1)")
        self.assertIsNone(post.measure(self.db, 0, 3)["cout_par_etape_approuvee_usd"])

    def test_purged(self):
        self.db.execute("DELETE FROM native_delegations")
        m = post.measure(self.db, 0, 3)
        self.assertEqual(m["couverture_couts"]["references_absentes"], 1)
        self.assertIsNone(m["cout_par_etape_approuvee_usd"])
        self.assertEqual(m["approbation_pct"], 100)

    def test_missing_sample_or_unknown_price(self):
        self.db.execute("UPDATE usage_samples SET model='inconnu'")
        for end in (2, 3):
            m = post.measure(self.db, 0, end)
            self.assertFalse(m["couverture_couts"]["comparaison_possible"])
            self.assertIsNone(m["depense_usd"])
            self.assertIsNone(m["cout_par_etape_approuvee_usd"])

    def test_first_pass_separates_revision_failure_and_purged_producer(self):
        def step(verdict, outcome, producer="p"):
            return {}, {"outcome": outcome, "iterations": [{"verdict": verdict, "producer_task_id": producer}]}

        steps = [step("approve", "approved"), step("revise", "approved"),
                 step(None, "failed"), step(None, "failed", "purged"), step(None, "cancelled")]
        first = post.first_attempt(steps, {"p": {"state": "failed"}})
        self.assertEqual(first["accord_immediat_pct"], 25)
        self.assertEqual(first["par_issue"]["correction"]["approbations_finales"], 1)
        self.assertEqual(first["detail_sans_verdict"], {"production_en_echec": 1, "production_non_documentee": 1})
        self.assertIsNone(post.first_attempt([], {})["accord_immediat_pct"])

    def test_reviewer_family_fallback_and_helium_terra_coverage(self):
        self.assertIsNotNone(post.price("gemini-4-helium-high", 1000000, 0, 0, 0))
        self.assertIsNotNone(post.price("gpt-6.1-terra", 1000000, 0, 0, 0))
        self.assertEqual(post.fam("gemini-4-helium-high"), "helium")
        self.assertEqual(post.fam("gpt-6.1-terra"), "terra")
        self.assertEqual(post.fam("gemini-4-hydrogen-low"), "hydrogen")
        # 10 iterations where verifier_model is omitted on iteration, resolved via verifier_task_id
        for idx in range(10):
            tid = f"v{idx}"
            self.db.execute(
                "INSERT INTO native_delegations VALUES(?,?)",
                (tid, json.dumps({"created_at": 1, "child": "agent", "model": "gemini-4-helium-high", "state": "result_available"})),
            )
            step = {
                "convergence": True,
                "convergence_state": {
                    "outcome": "approved",
                    "iterations": [{"producer_task_id": "p", "verifier_task_id": tid, "verdict": "approve"}],
                },
            }
            self.db.execute("INSERT INTO native_delegation_graphs VALUES(1,?)", (json.dumps({"steps": [step]}),))
        # One failed task without usage_samples should be counted separately from completed tasks
        self.db.execute(
            "INSERT INTO native_delegations VALUES('f1',?)",
            (json.dumps({"created_at": 1, "child": "dead-agent", "model": "composer-2.5", "state": "failed"}),),
        )
        m = post.measure(self.db, 0, 3)
        self.assertEqual(m["approbation_1er_passage_par_relecteur"].get("helium"), "10/10")
        self.assertEqual(m["couverture_couts"]["missions_terminees_sans_mesure"], 0)
        self.assertEqual(m["couverture_couts"]["missions_echec_ou_annulees_sans_mesure"], 1)
        self.assertEqual(m["couverture_couts"]["couverture_references_pct"], 100.0)
