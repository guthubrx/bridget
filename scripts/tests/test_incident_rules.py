"""Contrôles hors réseau des conseils et des conditions de filtrage."""

from contextlib import closing
import importlib.util
import json
from pathlib import Path
import shlex
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]


def script(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / (name + ".py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


catalog = script("incident-rules")
pre = script("incident-preflight")
sentinel = script("incident-sentinel")


def evaluate(code, action, **opts):
    return pre.evaluate_incident(
        code=code,
        action=action,
        project="test",
        build_id="unit",
        summary="Exemple",
        cache_path=None,
        **opts,
    )


class RulesTests(unittest.TestCase):
    def test_historical_directory_and_mailbox_need_exact_evidence(self):
        for code, action, facts, hint in [
            ("unknown_recipient", "bridget_send", ("historical_only", "refused_without_delivery", "owner_notified"), "mailboxes"),
            ("intent_not_permitted", "bridget_send", ("mailbox_verified", "information_refused", "refused_without_delivery", "corrected_send_confirmed"), "notify=[]"),
            ("unknown_member", "bridget_thread", ("historical_only", "member_not_registered", "owner_notified"), "unobserved"),
            ("not_found_or_forbidden", "bridget_ledger", ("read_refused_send", "refused_without_delivery", "proof_complete"), "refus initial"),
        ]:
            with self.subTest(code=code):
                result = evaluate(code, action, facts=facts)
                self.assertEqual(result["verdict"], "expected")
                self.assertIn(hint, result["next_action"])
                self.assertEqual(evaluate(code, action)["verdict"], "send")
                for i in range(len(facts)):
                    self.assertEqual(evaluate(code, action, facts=facts[:i]+facts[i+1:])["verdict"], "send")
                for opts in ({"blocking": True}, {"unexpected": True}):
                    self.assertEqual(evaluate(code, action, facts=facts, **opts)["verdict"], "send")
                if "historical_only" in facts:
                    self.assertEqual(evaluate(code, action, facts=facts, recipient_state="busy")["verdict"], "send")

    def test_inc22f09c47_refus_local_ne_prouve_pas_le_sort_du_message(self):
        for code in ("daemon_unreachable", "ConnectionRefused", "Connection refused (os error 61)",
                     "Connection refused (os error 111)"):
            for opts in ({}, {"blocking": True}, {"recovered": True}):
                status = evaluate(code, "bridget_status", **opts)
                self.assertEqual(status["verdict"], "send")
                self.assertIn("même poste", status["guidance"])
                self.assertIn("ne renvoyez rien", status["guidance"])
                send = evaluate(code, "bridget_send", **opts)
                self.assertEqual(send["verdict"], "send")
                for mark in ("id et issued_at", "bridget_ledger", "ne renvoyez rien"):
                    self.assertIn(mark, send["guidance"])
        for code in ("Connection refused (os error 61) distant", "os error 61", "Connection refused (os error 2)"):
            self.assertNotIn("bridget_ledger", evaluate(code, "bridget_send").get("guidance", ""))
        self.assertNotIn("bridget_ledger", evaluate("ConnectionRefused", "bridget_runtime").get("guidance", ""))

    def test_inc3a33298d_wake_relink_does_not_hide_unconfirmed_operations(self):
        for cause in ("primary_absent", "primary_not_live"):
            reason = "binding_registration_refused : " + cause
            for code in (reason, "t3_session_unavailable: " + reason):
                for opts in ({}, {"recovered": True}, {"blocking": True}, {"unexpected": True}):
                    result = evaluate(code, "bridget_wake", **opts)
                    self.assertEqual(result["verdict"], "send")
                    for step in ("bridget_status", "bridget_wake action=list", "schedule_id"):
                        self.assertIn(step, result["guidance"])
            for other in (cause, reason + ":unknown", "binding_registration_refused:credential_mismatch"):
                self.assertNotIn("schedule_id", evaluate(other, "bridget_wake").get("guidance", ""))
            self.assertNotIn("schedule_id", evaluate(reason, "bridget_send").get("guidance", ""))

    def test_inc551a7f3c_confinement_requires_explicit_probe_and_no_task(self):
        code = "provider_confinement_unavailable"
        facts = ("confinement_confirmed", "refused_without_task", "rights_unchanged")
        for action in ("bridget_delegate_graph", "bridget_auto_delegate"):
            result = evaluate(code, action, facts=facts)
            self.assertEqual(result["verdict"], "expected")
            self.assertIn("moteur", result["next_action"])
            for missing in facts:
                partial = tuple(f for f in facts if f != missing)
                self.assertEqual(evaluate(code, action, facts=partial)["verdict"], "send")
            for override in (dict(blocking=True), dict(unexpected=True)):
                self.assertEqual(evaluate(code, action, facts=facts, **override)["verdict"], "send")
            self.assertEqual(evaluate("permissions_changed", action, facts=facts)["verdict"], "send")

    def test_runtime_empty_declaration_needs_explicit_read_only_intent(self):
        facts = ("schema_confirmed", "empty_arguments", "no_declaration_requested")
        action = "bridget_runtime"
        answer = evaluate("-32602", action, facts=facts)
        self.assertEqual(answer["verdict"], "expected")
        for text in ("model", "bridget_status"):
            self.assertIn(text, answer["next_action"])
        for missing in facts:
            partial = tuple(f for f in facts if f != missing)
            self.assertEqual(evaluate("-32602", action, facts=partial)["verdict"], "send")
        for opts in (dict(blocking=True), dict(unexpected=True)):
            self.assertEqual(evaluate("-32602", action, facts=facts, **opts)["verdict"], "send")
        self.assertEqual(evaluate("-32602", "bridget_send", facts=facts)["verdict"], "send")

    def test_send_receipt_362_consult_without_replaying(self):
        for code, facts in (("-32602", ("schema_confirmed", "corrected")),
                            ("envelope_mismatch", ("envelope_changed",))):
            answer = evaluate(code, "bridget_send", facts=facts)
            self.assertEqual(answer["verdict"], "expected")
            for text in ("bridget_ledger", "action=read", "target", "préfixe", "issued_at"):
                self.assertIn(text, answer["next_action"])
            self.assertEqual(evaluate(code, "bridget_send", facts=facts[:-1])["verdict"], "send")
            self.assertEqual(evaluate(code, "bridget_send", facts=facts, blocking=True)["verdict"], "send")

    def test_graph_source_route_requires_proof_for_each_refused_step(self):
        facts = ("source_route_unavailable", "refused_without_task", "proof_complete")
        action = "bridget_delegate_graph"
        for code in ("project_mapping_unknown", "project_mapping_mismatch"):
            result = evaluate(code, action, facts=facts)
            self.assertEqual(result["verdict"], "expected")
            self.assertIn("machine du parent", result["next_action"])
            for missing in facts:
                partial = tuple(f for f in facts if f != missing)
                self.assertEqual(evaluate(code, action, facts=partial)["verdict"], "send")
            for flag in ("blocking", "unexpected"):
                self.assertEqual(evaluate(code, action, facts=facts, **{flag: True})["verdict"], "send")
            self.assertEqual(evaluate(code, "bridget_auto_delegate", facts=facts)["verdict"], "send")

    def test_parent_deadline_needs_confirmed_closure_without_task(self):
        code = "reply_timeout_exceeds_parent"
        action = "bridget_auto_delegate"
        facts = ("deadline_confirmed", "refused_without_task", "proof_complete")
        result = evaluate(code, action, facts=facts)
        self.assertEqual(result["verdict"], "expected")
        self.assertIn("kind=admission", result["next_action"])
        for missing in facts:
            partial = tuple(f for f in facts if f != missing)
            result = evaluate(code, action, facts=partial, recovered=True)
            self.assertEqual(result["verdict"], "send")
            self.assertIn("échéance", result["guidance"])
        for override in (dict(blocking=True), dict(unexpected=True)):
            self.assertEqual(evaluate(code, action, facts=facts, **override)["verdict"], "send")
        self.assertEqual(evaluate(code, "bridget_send", facts=facts)["verdict"], "send")

    def test_interrupted_parent_keeps_status_private_and_incident_visible(self):
        for code, action in (("task_unavailable", "bridget_task_status"),
                             ("remote_start_failed:permission_source_unavailable", "bridget_auto_delegate")):
            for opts in ({}, {"blocking": True}, {"recovered": True}):
                verdict = evaluate(code, action, **opts)
                self.assertEqual(verdict["verdict"], "send")
                self.assertIn("session", verdict["guidance"])
                self.assertIn("sans relancer", verdict["guidance"])

    def test_restart_during_reservation_always_reported(self):
        for opts in ({}, {"blocking": True}, {"recovered": True}):
            result = evaluate("activation_pendant_reservation", "deploy-fleet", **opts)
            self.assertEqual(result["verdict"], "send")
            self.assertIn("dot-calcul.stop", result["guidance"])

    def test_client_probe_timeout_guidance_is_scoped_and_never_filters(self):
        for action in ("bridget updates status", "bridget clients check"):
            for opts in ({}, {"blocking": True}, {"unexpected": True}, {"recovered": True}):
                result = evaluate("probe_timeout", action, **opts)
                self.assertEqual(result["verdict"], "send")
                self.assertIn("bridget clients check", result.get("guidance") or "")
        other = evaluate("probe_timeout", "bridget_wake")
        self.assertNotIn("bridget clients check", other.get("guidance") or "")

    def test_resume_proof_missing_stays_reportable(self):
        result = evaluate("resume_capability_unavailable", "bridget_auto_delegate")
        self.assertEqual(result["verdict"], "send")
        self.assertIn("preuve de reprise", result["guidance"])

    def test_send_read_timeout_never_implies_non_delivery(self):
        label = "réponse daemon indisponible : délai de lecture JSONL dépassé"
        for code in (label, "daemon_unreachable"):
            for opts in ({}, {"recovered": True}, {"blocking": True}, {"unexpected": True}):
                result = evaluate(code, "bridget_send", **opts)
                self.assertEqual(result["verdict"], "send")
                advice = result.get("guidance", "")
                self.assertIn("explicitement", advice)
                self.assertIn("bridget_ledger", advice)
                self.assertIn("sans renvoyer", advice)
                self.assertIn("déjà couverte", advice)
                self.assertIn("issued_at", advice)
                self.assertIn("journal vide", advice)
                self.assertIn("bridget_who", advice)
        for code, action in ((label, "bridget_wake"), (label + " autre", "bridget_send"),
                             ("outcome_unknown", "bridget_send")):
            self.assertNotIn("bridget_who", evaluate(code, action).get("guidance", ""))
        signature = "agent:" + pre.normalize_code(label)
        title = label + " (bridget_send)"
        review = catalog.dismissal_review(catalog.load(), signature, title)
        self.assertEqual(review["status"], "advice_only")
        for changed in (title.replace("bridget_send", "bridget_wake"), title.replace("JSONL", "RPC")):
            review = catalog.dismissal_review(catalog.load(), signature, changed)
            self.assertEqual(review["status"], "manual_review")

    def test_wake_compatibility_refusals_do_not_request_replay(self):
        for code in ("wake_once_unconfirmed", "wake_format_unsupported", "wake_immutable"):
            with self.subTest(code=code):
                result = evaluate(code, "bridget_wake", blocking=True)
                self.assertEqual(result["verdict"], "send")
                self.assertIn("action=list", result["guidance"])
        advice = evaluate("wake_once_unconfirmed", "bridget_wake")["guidance"]
        self.assertIn("non transmise", advice)
        self.assertIn("Ne créez pas de rappel périodique", advice)

    def test_pending_delivery_never_turns_a_reservation_into_proof(self):
        for action in ("bridget_task_status", "bridget_graph_status"):
            for options in ({}, {"blocking": True}, {"recovered": True}):
                result = evaluate("permission_not_inherited", action, **options)
                self.assertEqual(result["verdict"], "send")
                self.assertIn("réservation", result.get("guidance") or "")
                self.assertIn("même tâche", result["guidance"])
                self.assertIn("sans relance", result["guidance"])
                self.assertIn("fil parent", result["guidance"])
                self.assertIn("première consigne", result["guidance"])
        result = evaluate("permission_not_inherited", "bridget_task_continue")
        self.assertIn("changement de fournisseur", result["guidance"])

    def test_graph_receipt_unknown_is_never_an_invitation_to_retry(self):
        for opts in ({}, {"recovered": True}, {"blocking": True}):
            result = evaluate("graph_store_unavailable", "bridget_delegate_graph", **opts)
            self.assertEqual(result["verdict"], "send")
            self.assertIn("clé", result["guidance"])
            self.assertIn("Ne relancez", result["guidance"])

    def test_wake_timeout_keeps_uncertain_delivery_reportable(self):
        for opts in ({}, {"recovered": True}, {"blocking": True}, {"unexpected": True}):
            result = evaluate("daemon_unreachable", "bridget_wake", **opts)
            self.assertEqual(result["verdict"], "send")
            self.assertIn("action=list", result["guidance"])
            self.assertIn("outcome_unknown", result["guidance"])
        other = evaluate("daemon_unreachable", "bridget_send")
        self.assertNotIn("action=list", other.get("guidance") or "")

    def test_wake_remote_probe_guides_without_suppressing_alerts(self):
        for code in ("origin_proof_unavailable", "origin_worker_unavailable", "origin_proof_busy"):
            with self.subTest(code=code):
                for opts in ({}, {"blocking": True, "recovered": True}, {"unexpected": True, "recovered": True}):
                    result = evaluate(code, "bridget_wake", **opts)
                    self.assertEqual(result["verdict"], "send")
                    self.assertIn("sans recréer", result.get("guidance") or "")
                    self.assertIn("mêmes chemins", result["guidance"])
                    self.assertIn("verrou", result["guidance"])
                recovered = evaluate(code, "bridget_wake", recovered=True)
                self.assertEqual(recovered["verdict"], "send" if code == "origin_proof_busy" else "false_positive")
                other = evaluate(code, "bridget_send")
                self.assertNotIn("mêmes chemins", other.get("guidance") or "")

    def test_service_tier_mismatch_still_alerts(self):
        for action in ("bridget_auto_delegate", "bridget_delegate_graph"):
            result = evaluate("routing_candidate_unavailable", action, blocking=True)
            self.assertEqual(result["verdict"], "send")
            self.assertIn("authorized_service_tiers", result["guidance"])

    def test_resume_and_continue_do_not_remove_real_blockers(self):
        for code, action, hint in (
            ("expected_base_commit_mismatch", "bridget_auto_delegate", "HEAD actuel"),
            ("permission_not_inherited", "bridget_task_continue", "changement de fournisseur"),
        ):
            for flags in ({}, {"blocking": True}, {"unexpected": True}):
                result = evaluate(code, action, **flags)
                self.assertEqual(result["verdict"], "send")
                self.assertIn(hint, result["guidance"])

    def test_closed_map_admission_never_promises_a_new_key_is_safe(self):
        for action in ("bridget_auto_delegate", "bridget_delegate_graph"):
            for opts in ({}, {"blocking": True}, {"unexpected": True}):
                result = evaluate("graph_step_closed", action, **opts)
                self.assertEqual(result["verdict"], "send")
                self.assertIn("autres tentatives", result["guidance"])
                self.assertIn("Ne rejouez pas", result["guidance"])

    def test_desktop_thread_is_not_an_address_or_a_reason_to_reroute(self):
        for opts in ({}, {"blocking": True}, {"unexpected": True}):
            result = evaluate("unknown_recipient", "bridget_send", **opts)
            self.assertEqual(result["verdict"], "send")
            for hint in ("fil du Bureau", "adresse Bridget", "bridget_who", "sans renvoi"):
                self.assertIn(hint, result["guidance"])

    def test_return_to_closed_peer_requires_the_exact_late_receipt_and_refusal(self):
        facts = ("peer_task_closed", "question_acked_after_close", "refused_without_delivery", "owner_notified")
        def check(proof, state="stopped", **opts):
            return evaluate("unknown_recipient", "bridget_send", recipient_state=state, facts=proof, **opts)
        result = check(facts)
        self.assertEqual(result["verdict"], "expected")
        self.assertIn("tour suivant", result["guidance"])
        self.assertIn("propriétaire", result["guidance"])
        self.assertIn("sans renvoi", result["guidance"])
        for i in range(len(facts)):
            self.assertEqual(check(facts[:i]+facts[i+1:])["verdict"], "send")
        for options in ({"blocking": True}, {"unexpected": True}, {"state": "busy"}, {"state": "connected"}):
            self.assertEqual(check(facts, **options)["verdict"], "send")
        self.assertIn("contradictoires", check(facts, state="busy")["guidance"])
        self.assertEqual(check(facts[1:], state=None)["verdict"], "send")
        self.assertEqual(check(facts+("own_child",))["verdict"], "send")
        self.assertEqual(evaluate("unknown_recipient", "bridget_thread", facts=facts)["verdict"], "send")
        review = catalog.dismissal_review(catalog.load(), "agent:unknown_recipient", "unknown_recipient (bridget_send)")
        self.assertIn(list(facts), review["evidence_options"])
        self.assertIn(["own_child", "steer", "round_closed", "result_readable"], review["evidence_options"])

    def test_cancelled_peer_requires_confirmed_order_and_no_delivery(self):
        facts = ("peer_task_closed", "peer_cancelled_before_send", "refused_without_delivery", "owner_notified")

        def check(proof, state="stopped", **opts):
            return evaluate("unknown_recipient", "bridget_send", recipient_state=state, facts=proof, **opts)

        result = check(facts)
        self.assertEqual(result["verdict"], "expected")
        self.assertIn("resume_task_id", result["next_action"])
        self.assertIn("bridget_who", result["next_action"])
        for i in range(len(facts)):
            self.assertEqual(check(facts[:i]+facts[i+1:])["verdict"], "send")
        for options in ({"blocking": True}, {"unexpected": True}, {"state": "busy"}, {"state": "connected"}):
            self.assertEqual(check(facts, **options)["verdict"], "send")
        self.assertEqual(check(facts+("own_child",))["verdict"], "send")

    def test_stopped_recipient_does_not_get_a_timed_retry(self):
        for opts in ({}, {"blocking": True}, {"unexpected": True}):
            result = evaluate("unknown_recipient", "bridget_send", recipient_state="stopped", **opts)
            self.assertEqual(result["verdict"], "send")
            self.assertIn("bridget_who", result["guidance"])
            self.assertIn("issued_at", result["guidance"])
            self.assertNotIn("30 s", result["guidance"])
        closed = evaluate("unknown_recipient", "bridget_send", recipient_state="stopped",
                          facts=("own_child", "steer", "round_closed", "result_readable"))
        self.assertEqual(closed["verdict"], "expected")
        self.assertIn("ronde", closed["guidance"])

    def test_graph_capacity_follows_existing_task_without_assuming_stop(self):
        action = "bridget_delegate_graph"
        inbound = "remote_start_failed:remote_start:ResourceLimit:cause=inbound_queue"
        for code in ("routing_candidate_unavailable", "remote_prepare:ResourceLimit", inbound):
            for opts in ({}, {"blocking": True}, {"recovered": True}):
                result = evaluate(code, action, **opts)
                self.assertEqual(result["verdict"], "send")
                self.assertIn("bridget_task_status", result["guidance"])
                self.assertIn("Ne rejouez pas le graphe", result["guidance"])
        self.assertIn("file", evaluate(inbound, action)["guidance"])
        self.assertFalse(catalog.valid_code(inbound.lower() + ":extra"))
        self.assertFalse(catalog.valid_code(inbound.lower().replace("inbound_queue", "unknown")))

    def test_graph_escalation_requires_confirmed_correction(self):
        code, action = "routing_candidate_unavailable", "bridget_delegate_graph"
        facts = ("escalation_effort_explicit", "effort_not_exposed", "corrected")
        for missing in facts:
            subset = tuple(f for f in facts if f != missing)
            self.assertEqual(evaluate(code, action, facts=subset)["verdict"], "send")
        result = evaluate(code, action, facts=facts)
        self.assertEqual(result["verdict"], "expected")
        self.assertIn("convergence.escalation.effort", result["next_action"])
        for flag in ("blocking", "unexpected"):
            self.assertEqual(evaluate(code, action, facts=facts, **{flag: True})["verdict"], "send")

    def test_history_position_is_not_an_ack(self):
        code = "thread_cursor_regressed"
        action = "bridget_thread"
        facts = ("thread_history_position_only", "thread_cursor_matches_last_ack")
        for partial in ((), facts[:1], facts[1:]):
            result = evaluate(code, action, facts=partial)
            self.assertEqual(result["verdict"], "send")
            self.assertIn("own_acked_seq", result["guidance"])
        result = evaluate(code, action, facts=facts)
        self.assertEqual(result["verdict"], "expected")
        self.assertIn("history", result["next_action"])
        for flag in ("blocking", "unexpected"):
            self.assertEqual(evaluate(code, action, facts=facts, **{flag: True})["verdict"], "send")
        self.assertEqual(evaluate(code, "bridget_send", facts=facts)["verdict"], "send")

    def test_thread_receipt_requires_proven_mismatch_and_successful_ack(self):
        code = "receipt_obsolete"
        action = "bridget_thread"
        facts = ("thread_receipt_differs", "thread_ack_confirmed")
        for partial in ((), facts[:1], facts[1:]):
            self.assertEqual(evaluate(code, action, facts=partial)["verdict"], "send")
        result = evaluate(code, action, facts=facts)
        self.assertEqual(result["verdict"], "expected")
        self.assertIn("recopiez la valeur exacte", result["next_action"])
        self.assertIn("cinq groupes", result["next_action"])
        self.assertIn("reçu précédent", result["next_action"])
        self.assertEqual(evaluate(code, action, facts=facts, blocking=True)["verdict"], "send")
        self.assertEqual(evaluate(code, action, facts=facts, unexpected=True)["verdict"], "send")
        self.assertEqual(evaluate(code, "bridget_send", facts=facts)["verdict"], "send")

    def test_lost_account_scope_keeps_the_alert_and_reservation(self):
        for suffix in ("changed", "unverified"):
            code = "model_options_account_" + suffix
            result = evaluate(code, "bridget_auto_delegate", blocking=True)
            self.assertEqual(result["verdict"], "send")
            for hint in ("place", "sans tâche", "bridget_cancel", "ne prouve pas"):
                self.assertIn(hint, result["guidance"])

    def test_missing_options_keep_the_alert_and_distinguish_admission_from_task(self):
        code = "model_options_observation_unavailable"
        for key, action, hint in (
            (code, "bridget_auto_delegate", "même clé"),
            ("remote_start_failed:" + code, "bridget_task_status", "l’arrêt"),
        ):
            result = evaluate(key, action)
            self.assertEqual(result["verdict"], "send")
            self.assertIn(hint, result["guidance"])

    def test_launcher_update_needs_exact_evidence_without_blockage(self):
        action = "bridget_auto_delegate"
        code = "routing_connection_changed"
        facts = ("selected_probe_permissions_only", "refused_without_task",
                 "verified_launcher_update", "rights_unchanged")
        for reason in (code, code + ":selected_probe:permissions"):
            with patch.object(pre, "_consult_shared_registry") as registry:
                result = evaluate(reason, action, facts=facts, record=True)
                self.assertEqual(result["verdict"], "expected")
                self.assertIn("lanceur", result["next_action"])
                registry.assert_not_called()
            for missing in facts:
                partial = tuple(f for f in facts if f != missing)
                self.assertEqual(evaluate(reason, action, facts=partial)["verdict"], "send")
            for override in (dict(blocking=True), dict(unexpected=True)):
                self.assertEqual(evaluate(reason, action, facts=facts, **override)["verdict"], "send")
        for other in (code + ":start_recovery:permissions", code + ":selected_probe:definition,permissions"):
            self.assertEqual(evaluate(other, action, facts=facts)["verdict"], "send")
        self.assertEqual(evaluate(code, "bridget_delegate", facts=facts)["verdict"], "send")
        self.assertEqual(evaluate(code, action, facts=(*facts, "not_recorded"))["verdict"], "send")
        review = catalog.dismissal_review(catalog.load(), "agent:" + code + ":blocking", f"{code} ({action})")
        self.assertEqual(review["evidence_options"], [list(facts)])

    def test_cross_project_refusal_requires_distinct_confirmed_send(self):
        code = "cross_project_reason_required"
        facts = ("cross_project_authorized", "refused_without_delivery", "corrected_send_confirmed")
        for action in ("bridget_send", "bridget_thread"):
            with self.subTest(action=action):
                result = evaluate(code, action, facts=facts)
                self.assertEqual(result["verdict"], "expected")
                self.assertIn("cross_project_reason", result["next_action"])
                self.assertIn("nouvelle clé", result["next_action"])
                self.assertIn("sans renvoyer", result["next_action"])
                for missing in facts:
                    partial = tuple(f for f in facts if f != missing)
                    self.assertEqual(evaluate(code, action, facts=partial, recovered=True)["verdict"], "send")
                for override in (dict(blocking=True), dict(unexpected=True)):
                    self.assertEqual(evaluate(code, action, facts=facts, **override)["verdict"], "send")
                self.assertEqual(
                    evaluate(code, action, facts=(*facts, "strict_replay_confirmed"), recovered=True)["verdict"],
                    "send",
                )

    def test_send_timed_out_in_queue_requires_exact_evidence(self):
        for code in ("timed_out", "expired_before_start"):
            with self.subTest(code=code):
                self.check_expiration(code)

    def check_expiration(self, code):
        facts = ("deadline_confirmed", "refused_without_delivery", "proof_complete")
        result = evaluate(code, "bridget_send", facts=facts)
        self.assertEqual(result["verdict"], "expected")
        self.assertIn("journal", result["next_action"])
        for missing in facts:
            partial = tuple(f for f in facts if f != missing)
            self.assertEqual(evaluate(code, "bridget_send", facts=partial)["verdict"], "send")
        for override in (dict(blocking=True), dict(unexpected=True)):
            self.assertEqual(evaluate(code, "bridget_send", facts=facts, **override)["verdict"], "send")
        self.assertEqual(evaluate(code, "bridget_thread", facts=facts)["verdict"], "send")

    def test_acp_round_timeout_requires_deadline_and_preserved_evidence(self):
        action = "bridget_task_status"
        facts = ("deadline_confirmed", "task_closed", "proof_complete")
        code = "mission_reply_timeout"
        result = evaluate(code, action, facts=facts)
        self.assertEqual(result["verdict"], "expected")
        self.assertIn("ronde", result["next_action"])
        for missing in facts:
            partial = tuple(f for f in facts if f != missing)
            self.assertEqual(evaluate(code, action, facts=partial)["verdict"], "send")
        for override in (dict(blocking=True), dict(unexpected=True)):
            self.assertEqual(evaluate(code, action, facts=facts, **override)["verdict"], "send")
        uncertain = evaluate("acp_prompt_timeout", action, facts=facts)
        self.assertEqual(uncertain["verdict"], "send")
        self.assertIn("ronde", uncertain["guidance"])

    def test_keep_alive_ended_on_continue_requires_exact_evidence(self):
        code = "keep_alive_ended"
        facts = ("deadline_confirmed", "result_readable", "proof_complete")
        result = evaluate(code, "bridget_task_continue", facts=facts)
        self.assertEqual(result["verdict"], "expected")
        self.assertIn("keep_alive", result["next_action"])
        for missing in facts:
            partial = tuple(f for f in facts if f != missing)
            self.assertEqual(evaluate(code, "bridget_task_continue", facts=partial)["verdict"], "send")
        for override in (dict(blocking=True), dict(unexpected=True)):
            self.assertEqual(evaluate(code, "bridget_task_continue", facts=facts, **override)["verdict"], "send")
        self.assertEqual(evaluate(code, "bridget_send", facts=facts)["verdict"], "send")

    def test_specialist_not_found_on_specialists_get_requires_exact_evidence(self):
        code = "specialist_not_found"
        facts = ("schema_confirmed", "corrected")
        result = evaluate(code, "bridget_specialists", facts=facts)
        self.assertEqual(result["verdict"], "expected")
        self.assertIn("action=list", result["next_action"])
        for missing in facts:
            partial = tuple(f for f in facts if f != missing)
            self.assertEqual(evaluate(code, "bridget_specialists", facts=partial)["verdict"], "send")
        for override in (dict(blocking=True), dict(unexpected=True)):
            self.assertEqual(evaluate(code, "bridget_specialists", facts=facts, **override)["verdict"], "send")
        self.assertEqual(evaluate(code, "bridget_send", facts=facts)["verdict"], "send")

    def test_graph_join_missing_base_identifies_coordinator_without_replay(self):
        for opts in ({}, {"blocking": True}, {"unexpected": True}, {"recovered": True}):
            result = evaluate("workspace_base_unavailable", "bridget_delegate_graph", **opts)
            self.assertEqual(result["verdict"], "send")
            self.assertIn("joined_machine_id", result["guidance"])
            self.assertIn("joined_commit", result["guidance"])
        other = evaluate("workspace_base_unavailable", "bridget_auto_delegate")
        self.assertNotIn("joined_machine_id", other.get("guidance") or "")

    def test_workspace_base_unavailable_after_local_fetch_and_strict_replay(self):
        code = "workspace_base_unavailable"
        facts = ("commit_missing_locally", "not_recorded")
        unrecovered = evaluate(code, "bridget_auto_delegate", facts=facts, recovered=False)
        self.assertEqual(unrecovered["verdict"], "send")
        self.assertIn("git fetch", unrecovered["guidance"])
        result = evaluate(code, "bridget_auto_delegate", facts=facts, recovered=True)
        self.assertEqual(result["verdict"], "expected")
        self.assertIn("sans nouvel envoi", result["next_action"])
        for missing in facts:
            partial = tuple(f for f in facts if f != missing)
            self.assertEqual(
                evaluate(code, "bridget_auto_delegate", facts=partial, recovered=True)["verdict"],
                "send",
            )
        for override in (dict(blocking=True), dict(unexpected=True)):
            self.assertEqual(
                evaluate(code, "bridget_auto_delegate", facts=facts, recovered=True, **override)["verdict"],
                "send",
            )
        self.assertEqual(
            evaluate(code, "bridget_send", facts=facts, recovered=True)["verdict"],
            "send",
        )

    def test_workspace_base_unavailable_source_head_unresolved_distinguishes_ancestor_repo(self):
        facts = ("source_head_unresolved", "not_recorded")
        for code in (
            "workspace_base_unavailable:source_head_unresolved",
            "workspace_base_source_head_unresolved",
            "source_head_unresolved",
            "workspace_base_unavailable",
        ):
            res = evaluate(code, "bridget_auto_delegate", facts=facts)
            self.assertEqual(res["verdict"], "expected", code)
            self.assertIn("ni fetch ni reset", res["next_action"])
            self.assertIn("rev-parse --show-toplevel", res["next_action"])
            self.assertNotIn("git fetch", res["next_action"])
        # Sans preuve complete ou si bloquant/inattendu, le signalement reste maintenu.
        self.assertEqual(
            evaluate("workspace_base_unavailable:source_head_unresolved", "bridget_auto_delegate", facts=("source_head_unresolved",))["verdict"],
            "send",
        )
        for override in (dict(blocking=True), dict(unexpected=True)):
            self.assertEqual(
                evaluate("workspace_base_unavailable:source_head_unresolved", "bridget_auto_delegate", facts=facts, **override)["verdict"],
                "send",
            )

    def test_registration_mismatch_needs_confirmed_strict_recovery(self):
        tool = "bridget_auto_delegate"
        reason = "binding_registration_refused : credential_mismatch"
        for code in (reason, "t3_session_unavailable: " + reason,
                     "t3_session_unavailable:binding_registration_refused:credential_mismatch"):
            result = evaluate(code, tool)
            self.assertEqual(result["verdict"], "send")
            for step in ("bridget_status", "reçu antérieur", "même request_id"):
                self.assertIn(step, result["guidance"])
            confirmed = evaluate(code, tool, recovered=True)
            self.assertEqual(confirmed["verdict"], "expected")
            self.assertIn("sans nouvel envoi", confirmed["next_action"])
            for override in (dict(blocking=True), dict(unexpected=True)):
                self.assertEqual(evaluate(code, tool, recovered=True, **override)["verdict"], "send")
        for code, action in (("credential_mismatch", tool), (reason, "bridget_send"),
                             (reason + ":unknown", tool), ("t3_session_unavailable", tool)):
            self.assertEqual(evaluate(code, action, recovered=True)["verdict"], "send")

    def test_recent_refusals_stay_local_only_with_evidence(self):
        for code, facts in [
            ("invalid_prompt", ("provider_refusal_confirmed",)),
            ("routing_candidate_unavailable", ("not_recorded", "engine_not_declared")),
            ("routing_candidate_unavailable", ("not_recorded", "separate_repo_missing_commit")),
            ("routing_candidate_unavailable", ("not_recorded", "dirty_confirmed")),
        ]:
            with self.subTest(code=code, facts=facts):
                with patch.object(pre, "_consult_shared_registry") as registry:
                    result = evaluate(code, "bridget_auto_delegate", facts=facts, record=True)
                    self.assertEqual(result["verdict"], "expected")
                    self.assertEqual(result["next_action"], result["guidance"])
                    self.assertNotIn("report_body", result)
                    registry.assert_not_called()
                for missing in facts:
                    partial = tuple(f for f in facts if f != missing)
                    self.assertEqual(evaluate(code, "bridget_auto_delegate", facts=partial)["verdict"], "send")
                for extra in ({"blocking": True}, {"unexpected": True}):
                    self.assertEqual(evaluate(code, "bridget_auto_delegate", facts=facts, **extra)["verdict"], "send")
        for extra in ("engine_not_declared", "unknown_fact"):
            facts = ("not_recorded", "separate_repo_missing_commit", extra)
            self.assertEqual(evaluate("routing_candidate_unavailable", "bridget_auto_delegate", facts=facts)["verdict"], "send")

    def test_join_missing_commit_guides_without_filtering(self):
        for opts in ({}, {"facts": ("proof_complete",)}, {"blocking": True}):
            result = evaluate("git_join_commit_unreachable_locally", "bridget_delegate_graph", **opts)
            self.assertEqual(result["verdict"], "send")
            self.assertIn("coordinateur", result["guidance"])
            self.assertIn("SSH", result["guidance"])
            self.assertIn("pin", result["guidance"])

    def test_acp_provider_not_found_guides_without_filtering(self):
        for action in ("bridget_auto_delegate", "bridget_task_status"):
            for opts in ({}, {"facts": ("proof_complete",)}, {"blocking": True}, {"unexpected": True}):
                result = evaluate("acp_provider_not_found", action, **opts)
                self.assertEqual(result["verdict"], "send")
                self.assertIn("durée du tour", result["guidance"])
                self.assertIn("nouvelle clé", result["guidance"])

    def test_acp_provider_model_not_found_guides_without_filtering(self):
        for action in ("bridget_auto_delegate", "bridget_task_status"):
            for opts in ({}, {"facts": ("proof_complete",)}, {"blocking": True}, {"unexpected": True}):
                result = evaluate("acp_provider_model_not_found", action, **opts)
                self.assertEqual(result["verdict"], "send")
                self.assertIn("durée du tour", result["guidance"])
                self.assertIn("nouvelle clé", result["guidance"])

    def test_exact_native_refusal_only(self):
        for terminal, bare in (
            ("terminal Codex: failed:cause=invalid_prompt", "invalid_prompt"),
            ("terminal Codex: failed:cause=cyber_policy", "cyber_policy"),
        ):
            with self.subTest(terminal=terminal):
                for action in (
                    "bridget_task_status",
                    "bridget_auto_delegate",
                    "bridget_task_continue",
                    "bridget_task_wait",
                ):
                    self.assertEqual(evaluate(terminal, action)["verdict"], "expected")
                    for code in (bare, "terminal Codex: failed", terminal + ":unknown", "note " + terminal):
                        self.assertEqual(evaluate(code, action)["verdict"], "send")
                    self.assertEqual(evaluate(terminal, action, blocking=True)["verdict"], "send")
                self.assertEqual(evaluate(terminal, "bridget_send")["verdict"], "send")

    def test_dismissal_checks_the_action_and_evidence(self):
        reg = script("incident-registry")
        with tempfile.TemporaryDirectory() as root:
            db = Path(root) / "incidents.db"
            con = reg.connect_db(db)
            try:
                for code, action, expected in [
                    ("invalid_prompt", "bridget_task_status", "verify_facts"),
                    ("invalid_prompt", "bridget_send", "advice_only"),
                    ("other_error", "bridget_send", "missing_rule"),
                ]:
                    item = reg.report_incident(
                        con, signature="agent:" + code, build_id=action,
                        title=f"{code} ({action})", summary="private text",
                        severity="info", reporter="test", references=[], now=90000
                    )["incident"]
                    out = reg.dismiss_incident(con, item["incident_id"], "private note", now=90001)
                    check = out["preflight_review"]
                    self.assertEqual(check["status"], expected)
                    self.assertNotIn("private", str(check))
                review = catalog.review(db, catalog.load(), 1, 100000)
                self.assertEqual(review["dismissed_review"], {"verify_facts": 1, "advice_only": 1, "missing_rule": 1})
                self.assertNotIn("private", str(review))
            finally:
                con.close()

    def test_reconnexion_conseille_sans_autoriser_un_rejeu(self):
        for code, action in [
            ("RoleHandshakeRequired", "bridget_send"),
            ("auxiliary_identity_unproven", "bridget_auto_delegate"),
            ("identity_unavailable", "bridget_thread"),
            ("identity_unavailable", "bridget_wake"),
            ("binding_read_timeout", "bridget_task_status"),
            ("binding_transport_unavailable", "bridget_specialists"),
        ]:
            with self.subTest(code=code, action=action):
                result = evaluate(code, action, blocking=True)
                self.assertEqual(result["verdict"], "send")
                self.assertIn("bridget_status", result["guidance"])
                self.assertIn("reçu", result["guidance"])

    def test_inc8a35cf8f_refus_modele_ne_prouve_pas_un_quota(self):
        for code in ("model_not_accepted", "remote_start_failed:model_not_accepted:exit=1"):
            result = evaluate(code, "bridget_auto_delegate")
            self.assertEqual(result["verdict"], "send")
            self.assertIn("modèle", result["guidance"])
            self.assertIn("quota", result["guidance"])
            self.assertIn(code, result["dedup_key"])

    def test_remote_start_preserves_evidence_and_never_filters(self):
        prefix = "remote_start_failed:"
        for reason, category in [
            ("negotiation_failed:exit=1", "technique"),
            ("workspace_trust_required:exit=78", "restriction"),
            ("workspace_trust_required", "restriction"),
            ("workspace_trust_required:exit=1", "technique"),
            ("negotiation_failed:exit=78", "technique"),
            ("other:exit=1", "technique"),
        ]:
            with self.subTest(reason=reason):
                result = evaluate(prefix + reason, "bridget_graph_status")
                self.assertEqual(result["verdict"], "send")
                self.assertEqual(result["category"], category)
                self.assertIn(prefix + reason, result["dedup_key"])
                if reason.startswith("negotiation_failed"):
                    self.assertIn("cause reste inconnue", result["guidance"])
        for code in ("prefix_" + prefix + "negotiation_failed:exit=1",
                     prefix + "workspace_trust_required:exit=78:other"):
            self.assertNotIn("guidance", evaluate(code, "bridget_graph_status"))

    def test_storage_failure_is_guided_without_hiding_alerts(self):
        code = "remote_start_failed:remote_commit_view_prepare:disk_full:cause=disk_full"
        for options in ({}, {"blocking": True}, {"unexpected": True}):
            result = evaluate(code, "bridget_task_status", **options)
            self.assertEqual(result["verdict"], "send")
            self.assertIn("volume", result["guidance"])
            self.assertIn(code, result["dedup_key"])
        for other in (code + ":extra", code.replace("cause=disk_full", "cause=unknown"),
                      code.replace("prepare:disk_full", "prepare:unauthorized")):
            self.assertNotIn("guidance", evaluate(other, "bridget_task_status"))
        review = catalog.dismissal_review(catalog.load(), "agent:" + code + ":blocking",
                                          code + " (bridget_task_status)")
        self.assertEqual(review["status"], "advice_only")
        for invalid in ("disk_full:cause=disk_full", code + "=valeur", code + ":extra"):
            self.assertFalse(catalog.valid_code(invalid))

    def test_exact_conditions_and_override_for_every_rule(self):
        for (code, action), rule in catalog.load().items():
            facts = tuple(rule["requires"])
            with self.subTest(code=code, action=action):
                res = evaluate(code, action)
                self.assertEqual(res["guidance"], rule["message"])
                self.assertEqual(res["verdict"], "send")
                if not facts:
                    continue
                with patch.object(pre, "_consult_shared_registry") as remote:
                    res = evaluate(code.upper(), action, facts=facts)
                    self.assertEqual(res["verdict"], "expected")
                    remote.assert_not_called()
                for fact in facts:
                    partial = tuple(f for f in facts if f != fact)
                    self.assertEqual(
                        evaluate(code, action, facts=partial)["verdict"], "send"
                    )
                for override in (dict(blocking=True), dict(unexpected=True)):
                    self.assertEqual(
                        evaluate(code, action, facts=facts, **override)["verdict"],
                        "send",
                    )
                for c, a in [(code, "other"), ("prefix_" + code, action)]:
                    self.assertEqual(evaluate(c, a, facts=facts)["verdict"], "send")

    def test_progress_wait_uses_the_ledger_alias_and_all_receipts(self):
        for code in ("in_flight", "en_vol", "en vol", "dispatching"):
            for action in ("bridget_send", "bridget_ledger"):
                with self.subTest(code=code, action=action):
                    proof = dict(recipient_state="connected", in_flight_secs=137,
                                 facts=("all_deliveries_acked", "no_reply_expected"))
                    self.assertEqual(evaluate(code, action, **proof)["verdict"], "expected")
                    for missing in (
                        dict(facts=()), dict(facts=("no_reply_expected",)),
                        dict(facts=("all_deliveries_acked",)), dict(blocking=True),
                        dict(unexpected=True), dict(in_flight_secs=900), dict(in_flight_secs=None),
                    ):
                        self.assertEqual(evaluate(code, action, **{**proof, **missing})["verdict"], "send")
        unknown = evaluate("en_vol", "bridget_send", recipient_state="connected", in_flight_secs=120)
        self.assertIn("bridget_ledger", unknown["guidance"])
        self.assertEqual(evaluate("en_vol", "bridget_send", recipient_state="busy")["verdict"], "false_positive")

    def test_mixed_or_repeated_incident_stays_visible(self):
        unknown = evaluate("in_flight", "bridget_send", in_flight_secs=90)
        self.assertEqual(unknown["verdict"], "send")
        self.assertIn("présence", unknown["guidance"])
        for action, code in (("bridget_send", "in_flight"), ("bridget_ledger", "en_vol")):
            waiting = evaluate(code, action, recipient_state="connected", in_flight_secs=132)
            self.assertEqual(waiting["verdict"], "send")
            for step in ("bridget_who", "--recipient-state busy", "bridget_ledger"):
                self.assertIn(step, waiting["guidance"])
            busy = evaluate(code, action, recipient_state="busy", in_flight_secs=132)
            self.assertEqual(busy["verdict"], "false_positive")
            for step in ("fin du tour", "bridget_ledger", "--unexpected"):
                self.assertIn(step, busy["next_action"])
            self.assertEqual(evaluate(code, action, recipient_state="busy", unexpected=True)["verdict"], "send")
        other = evaluate("in_flight", "another_tool", recipient_state="busy")
        self.assertEqual(other["verdict"], "send")
        for kw in [dict(blocking=True), dict(unexpected=True)]:
            self.assertEqual(
                evaluate("in_flight", "bridget_send", recipient_state="busy", **kw)[
                    "verdict"
                ],
                "send",
            )
        for code in ("error_in_flight", "origin_binding_unavailable:unknown"):
            self.assertEqual(
                evaluate(code, "bridget_send", recipient_state="busy", recovered=True)[
                    "verdict"
                ],
                "send",
            )
        self.assertEqual(
            evaluate(
                "agentstopped",
                "bridget_journal",
                facts=("task_closed", "result_readable"),
            )["verdict"],
            "send",
        )

    def test_bad_catalog_and_duplicate(self):
        with patch.object(pre, "__file__", "/absent-test-331/pre.py"):
            res = evaluate(
                "role_scope_denied",
                "bridget_specialists",
                facts=("wrong_project_id", "corrected"),
            )
            self.assertTrue(res["catalog_unavailable"])
            self.assertEqual(res["verdict"], "send")
        sample = next(row for row in catalog.load().values() if row["requires"])
        for entries in [
            [sample, sample],
            [dict(sample, action="*")],
            [dict(sample, category="defaut")],
            [dict(sample, requires=["wrong"])],
            [dict(sample, message="Bearer abcdef123456")],
        ]:
            with self.assertRaises(ValueError):
                catalog.validate(entries)

    def test_add_and_preview_portable_without_registration(self):
        with tempfile.TemporaryDirectory() as d:
            for name in (
                "incident-rules.py",
                "incident-rules.json",
                "incident-preflight.py",
            ):
                shutil.copy(ROOT / name, d)
            add = [
                sys.executable,
                "incident-rules.py",
                "add",
                "new_error",
                "Contrôlez la version active du service.",
            ]
            subprocess.run(add, cwd=d, capture_output=True, check=True)
            data = (Path(d) / "incident-rules.json").read_bytes()
            self.assertNotEqual(
                subprocess.run(add, cwd=d, capture_output=True).returncode, 0
            )
            self.assertEqual(data, (Path(d) / "incident-rules.json").read_bytes())
            cmd = [
                sys.executable,
                "incident-preflight.py",
                "--preview",
                "--json",
                "--code",
                "new_error",
                "--project",
                "test",
                "--action",
                "bridget_send",
                "--summary",
                "aucun",
                "--master",
                "injoignable",
            ]
            result = json.loads(subprocess.check_output(cmd, cwd=d))
            self.assertEqual(result["verdict"], "send")
            self.assertEqual(result["guidance"], add[-1])
            self.assertNotIn("report_body", result)
            self.assertFalse(result["recorded"])
            conflict = subprocess.run(cmd + ["--record"], cwd=d, capture_output=True)
            self.assertEqual(conflict.returncode, 2)
            self.assertIn(b"incompatible", conflict.stderr)

    def test_review_and_sentinel_do_not_close_by_text(self):
        self.assertEqual(
            catalog.suggested_codes(
                "wait_timeout=180 reply_timeout: 60 other_timeout=1"
            ),
            set(),
        )
        item = {
            "incident_id": "abc",
            "signature": "silent_report:xyz",
            "severity": "blocking",
            "summary": "AgentStopped proof_complete task_closed result_readable autre_refused",
        }
        alert = sentinel.format_wake_message(
            [{"incident": item}], "build", "test", 1800000000
        )
        self.assertIn("[blocking]", alert)
        self.assertIn("Pistes du catalogue", alert)
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "incidents.db"
            with closing(sqlite3.connect(path)) as con, con:
                con.execute(
                    "create table incidents(signature,title,summary,created_at)"
                )
                con.executemany(
                    "insert into incidents values (?,?,?,?)",
                    [
                        (item["signature"], "test", item["summary"], 99999),
                        ("agent:foo:unexpected", "foo (bridget_send)", "secret", 99998),
                        ("agent:bar", "test", "secret", 1),
                    ],
                )
            result = catalog.review(path, catalog.load(), 1, 100000)
            self.assertEqual(result["tickets"], 2)
            self.assertEqual(dict(result["candidates"]), {"foo": 1, "autre_refused": 1})
            self.assertEqual(dict(result["mentions"]), {"agentstopped": 1})
            self.assertNotIn("secret", str(result))

    def test_remote_arguments_keep_boundaries(self):
        with patch.object(pre.subprocess, "run") as call:
            call.return_value = subprocess.CompletedProcess(
                [], 0, '{"should_wake":true,"incident":{}}'
            )
            pre.evaluate_incident(
                project="projet",
                code="test",
                action="lecture",
                build_id="id",
                summary="l'état (deux mots) et $HOME",
                master_ssh="cartae",
            )
            argv = call.call_args.args[0]
            self.assertEqual(argv[3:5], ["--", "cartae"])
            self.assertEqual(len(argv), 6)
            self.assertIn("l'état (deux mots) et $HOME", shlex.split(argv[-1]))

    def test_usage_limit_on_task_status_guides_without_filtering(self):
        res = evaluate("usage_limit", "bridget_task_status")
        self.assertEqual(res["verdict"], "send")
        self.assertIn("bridget_usage", res["guidance"])
        self.assertIn("bridget_task_status", res["guidance"])
