#!/usr/bin/env python3
"""Pre-tri local 0-jeton avant l'envoi d'un signalement d'incident Bridget.

Objectifs :
1. Filtrer les faux positifs frequents (message in_flight vers un agent occupe
   en long tour continu, file bridget queue vide depuis un BareClient R5).
2. Consulter le registre partage d'incidents sur le serveur maitre (ou en
   local) afin d'eviter tout spam : si le mainteneur a deja pris l'incident en
   charge (`in_progress`), l'a corrige sur `main` (`fixed_on_main`) ou l'a
   classe (`resolved`/`dismissed`), l'occurrence et le demandeur sont ajoutes
   sur le ticket mais aucun nouveau reveil n'est declenche (`already_handled`).
3. Pour un incident reel nouveau, recommander `intent="queue"` (afin que le
   mainteneur soit reellement reveille), fournir l'`incident_id` et nettoyer
   tout secret evident du corps de message.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import importlib.util
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from typing import Any

DEFAULT_CACHE = Path.home() / ".cache" / "bridget-core" / "incident-preflight-sent.json"
DEFAULT_DEDUP_SECS = 6 * 3600
ACTIVE_BUSY_STATES = {"busy", "working", "running", "in_turn", "streaming"}
IN_FLIGHT_TOKENS = ("in_flight", "en_vol", "dispatching", "delivery_delay", "message_lent", "pending_delivery")
SHORT_ACK_SECS = 15 * 60  # Seuil par défaut de la sentinelle sur le coordinateur.
QUEUE_EMPTY_TOKENS = ("queue_empty", "entries_empty", "bare_client", "file_vide")
_LINK_DELAY_TOKENS = {
    "binding_transport_unavailable",
    "attestation_transport_unavailable",
    "binding_read_timeout",
}
_LINK_DELAY_RE = re.compile("|".join(sorted(_LINK_DELAY_TOKENS)))
_PROOF_REFUSAL_RE = re.compile(r"credential_mismatch|instance_mismatch|parent_not_active|binding_protocol_invalid")
TRANSIENT_RECONNECT_TOKENS = (
    "origin_binding_unavailable",
    "origin_worker_unavailable",
    "origin_proof_unavailable",
    "permission_attestation_unavailable",
    "binding_transport_unavailable",
)
ASYNC_CLOSURE_TOKENS = (
    "view_conservation_unconfirmed",
    "stop_unconfirmed",
)

SECRET_PATTERNS = (
    re.compile(r"(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}", re.IGNORECASE),
    re.compile(r"\b(sk-[A-Za-z0-9_-]{12,})\b"),
    re.compile(r"\b(gh[pousr]_[A-Za-z0-9_]{16,})\b"),
    re.compile(r"\b(glpat-[A-Za-z0-9_-]{12,})\b"),
    re.compile(r"\b(rdm_[A-Za-z0-9_-]{12,})\b"),
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----"),
)


def redact_secrets(text: str) -> str:
    cleaned = str(text or "")
    cleaned = SECRET_PATTERNS[0].sub(r"\1[REDACTED]", cleaned)
    for pat in SECRET_PATTERNS[1:]:
        cleaned = pat.sub("[REDACTED]", cleaned)
    return cleaned


def detect_local_build_id(bridget_bin: str | None = None) -> str:
    binary = bridget_bin or shutil.which("bridget") or str(Path.home() / ".local" / "bin" / "bridget")
    try:
        proc = subprocess.run(
            [binary, "status", "--json"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            data = json.loads(proc.stdout)
            bid = str(data.get("build_id") or "").strip()
            if bid:
                return bid
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError):
        pass
    return "unknown"


def load_cache(cache_path: Path) -> dict[str, Any]:
    if not cache_path.exists():
        return {"reported": {}}
    try:
        data = json.loads(cache_path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("reported"), dict):
            return data
    except (OSError, json.JSONDecodeError):
        pass
    return {"reported": {}}


def save_cache_atomic(cache_path: Path, cache: dict[str, Any], now: int, ttl_secs: int = 7 * 24 * 3600) -> None:
    reported = cache.get("reported") or {}
    pruned = {
        k: v
        for k, v in reported.items()
        if isinstance(v, (int, float)) and (now - int(v)) <= ttl_secs
    }
    payload = json.dumps({"reported": pruned, "updated_at": now}, ensure_ascii=False, indent=2) + "\n"
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".incident-preflight-", dir=cache_path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            os.fchmod(handle.fileno(), 0o600)
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, cache_path)
    finally:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)


def normalize_code(code: str) -> str:
    return re.sub(r"\s+", "_", str(code or "unknown").strip().lower())


def _consult_shared_registry(
    *,
    signature: str,
    build_id: str,
    title: str,
    summary: str,
    severity: str,
    reporter: str | None,
    references: list[str],
    incidents_db: Path | None,
    master_ssh: str | None,
    now: int,
) -> dict[str, Any] | None:
    if incidents_db is not None:
        reg_path = Path(__file__).resolve().parent / "incident-registry.py"
        spec = importlib.util.spec_from_file_location("bridget_incident_registry_pf", reg_path)
        assert spec and spec.loader
        reg = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(reg)
        con = reg.connect_db(incidents_db)
        try:
            return reg.report_incident(
                con,
                signature=signature,
                build_id=build_id,
                title=title,
                summary=summary,
                severity=severity,
                reporter=reporter,
                references=references,
                now=now,
            )
        finally:
            con.close()

    if master_ssh:
        cmd = [
            "ssh",
            "-o",
            "ConnectTimeout=4",
            "--",
            master_ssh,
            "python3",
            "/home/moi/10.Scripts/64.bridget/scripts/incident-registry.py",
            "report",
            "--signature",
            signature,
            "--build-id",
            build_id,
            "--title",
            title[:160],
            "--summary",
            summary[:600],
            "--severity",
            severity,
        ]
        if reporter:
            cmd.extend(["--reporter", reporter])
        for ref in references[:5]:
            cmd.extend(["--ref", ref])
        try:
            # SSH transmet une commande texte au shell distant. Conserver les limites
            # des champs, notamment les espaces, apostrophes et parenthèses.
            cmd = cmd[:5] + [shlex.join(cmd[5:])]
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=8, check=False)
            if proc.returncode == 0 and proc.stdout.strip():
                return json.loads(proc.stdout)
        except (OSError, subprocess.SubprocessError, json.JSONDecodeError):
            return None
    return None


def catalog_advice(code, action, facts, recovered=False):
    path = Path(__file__).resolve().with_name("incident-rules.py")
    try:
        spec = importlib.util.spec_from_file_location("bridget_incident_rules", path)
        rules = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(rules)
        catalog = rules.load()
        action = action.strip().lower()
        entry = rules.lookup(catalog, code, action)
        options = rules.alternative_rules(catalog, code, action)
        if options and entry and entry["requires"]:
            options.append(entry)
        if options:
            # Une seule cause entièrement attestée, jamais un mélange de candidats.
            matches = [r for r in options if set(r["requires"]) == set(facts)]
            if len(matches) == 1:
                entry = matches[0]
            else:
                return {"category": entry["category"], "guidance": entry["message"],
                        "evidence_options": [r["requires"] for r in options], "confirmed": False}
    except (OSError, ValueError, ImportError, SyntaxError, TypeError, AttributeError):
        return {"catalog_unavailable": True}
    if not entry:
        return {}
    if recovered and "strict_replay_confirmed" in entry["requires"]:
        facts = (*facts, "strict_replay_confirmed")
    missing = sorted(set(entry["requires"]) - set(facts))
    return {"category": entry["category"], "guidance": entry["message"],
            "strict_replay": "strict_replay_confirmed" in entry["requires"],
            "missing_facts": missing, "confirmed": bool(entry["requires"])
            and set(facts) == set(entry["requires"])}


def evaluate_incident(
    *,
    project: str,
    code: str,
    action: str,
    summary: str,
    build_id: str,
    blocking: bool = False,
    recovered: bool = False,
    facts: tuple[str, ...] = (),
    unexpected: bool = False,
    reporter: str | None = None,
    task_id: str | None = None,
    graph_id: str | None = None,
    request_id: str | None = None,
    recipient_state: str | None = None,
    in_flight_secs: int | None = None,
    caller_kind: str | None = None,
    cache_path: Path | None = DEFAULT_CACHE,
    dedup_secs: int = DEFAULT_DEDUP_SECS,
    record: bool = False,
    incidents_db: Path | None = None,
    master_ssh: str | None = None,
    now: int | None = None,
) -> dict[str, Any]:
    now_ts = int(time.time()) if now is None else int(now)
    norm_code = normalize_code(code)
    rec_state = str(recipient_state or "").strip().lower()
    caller = str(caller_kind or "").strip().lower()

    # Seul le champ terminal exact identifie ce refus. Ne jamais analyser le récit.
    if code == "terminal Codex: failed:cause=invalid_prompt":
        norm_code = "invalid_prompt"
        facts = (*facts, "provider_refusal_confirmed")
    elif code == "terminal Codex: failed:cause=cyber_policy":
        norm_code = "cyber_policy"
        facts = (*facts, "provider_refusal_confirmed")
    elif norm_code == "workspace_base_unavailable" and "source_head_unresolved" in facts:
        norm_code = "workspace_base_unavailable:source_head_unresolved"
    advice = catalog_advice(norm_code, action, facts, recovered)
    allow_filter = not blocking and not unexpected
    # La fin de la mission doit être attestée. Un état contraire impose une vérification.
    if "peer_task_closed" in facts and rec_state not in ("", "stopped"):
        allow_filter = False
        advice["guidance"] = (
            "La clôture du pair et son état déclaré sont contradictoires. Vérifiez la mission, "
            "sa ronde et son adresse dans bridget_who avant toute action. Gardez les reçus sans renvoi."
        )
    if "historical_only" in facts and rec_state not in ("", "unobserved"):
        allow_filter = False
        advice["guidance"] = (
            "La présence historique et l’état indiqué sont contradictoires. Vérifiez le même UUID "
            "dans bridget_who à la date du refus. Conservez les reçus sans renvoi."
        )
    strict_replay = advice.pop("strict_replay", False)
    if advice.pop("confirmed", False) and allow_filter:
        if strict_replay:
            advice["guidance"] = (
                "La reprise a déjà réussi. Conservez le reçu et suivez la tâche avec "
                "bridget_task_status et le même task_id, sans nouvel envoi."
            )
        return {**advice, "verdict": "expected", "reason": "verified_context",
                "explanation": "Le code, l’outil et les faits fournis correspondent à une règle.",
                "next_action": advice["guidance"], "dedup_key": f"{norm_code}@{build_id}"}

    if norm_code == "unknown_recipient" and action == "bridget_send" and rec_state == "stopped":
        advice["guidance"] = (
            "Le destinataire était arrêté lors du contrôle. Vérifiez dans bridget_who le retour "
            "du même agent et de sa route. Ne renvoyez rien tant que le lien manque. "
            "Après un refus provisoire seulement, conservez le même id et issued_at. "
            "Si la ronde est terminée, consultez son résultat sans renvoi."
        )

    # 1. Le journal et le reçu d'envoi nomment différemment la même attente.
    if allow_filter and action in ("bridget_send", "bridget_ledger") and norm_code in (*IN_FLIGHT_TOKENS, "delivery_in_flight"):
        if (set(facts) == {"all_deliveries_acked", "no_reply_expected"}
                and in_flight_secs is not None and 0 <= in_flight_secs < SHORT_ACK_SECS):
            return {
                "verdict": "expected",
                "reason": "all_progress_deliveries_acked",
                "explanation": "Chaque avis sans réponse attendue a été acquitté. La lecture reste inconnue.",
                "next_action": "Conservez les reçus et poursuivez le travail sans renvoyer les avis.",
                "dedup_key": f"{norm_code}@{build_id}",
            }
        if not facts and rec_state in ACTIVE_BUSY_STATES:
            return {
                "verdict": "false_positive",
                "reason": "recipient_busy_in_turn",
                "explanation": (
                    f"Le destinataire est occupé ({rec_state}). La remise peut attendre "
                    "la fin de son tour. Elle reste à confirmer."
                ),
                "next_action": (
                    "Poursuivez les travaux indépendants sans renvoyer le message. "
                    "À la fin du tour du destinataire, relisez chaque reçu dans bridget_ledger. "
                    "Si la remise reste incertaine, refaites le pré-tri avec --unexpected, "
                    "même si un nouveau tour a commencé. En cas de blocage, utilisez --blocking dès maintenant."
                ),
                "dedup_key": f"{norm_code}@{build_id}",
            }
        advice["guidance"] = (
            "Vérifiez la présence du destinataire dans bridget_who et relisez chaque identifiant "
            "dans bridget_ledger sans nouvel envoi. Si le seul constat est une attente pendant "
            "le tour en cours et que bridget_who confirme busy, refaites le pré-tri avec "
            "--recipient-state busy. Une simple connexion ne suffit pas. "
            "Si tous les avis sans réponse attendue sont passés à recu en moins de 15 minutes, "
            "refaites le pré-tri avec --fact all_deliveries_acked --fact no_reply_expected "
            "et --in-flight-secs pour le délai maximal. Sinon signalez toute incertitude persistante."
        )

    # 2. Faux positif : file bridget queue vide depuis un BareClient (filtre R5 normal).
    if allow_filter and action in ("bridget_queue", "bridget queue") and norm_code in QUEUE_EMPTY_TOKENS and caller == "bare_client":
        return {
            "verdict": "false_positive",
            "reason": "bare_client_r5_filter",
            "explanation": (
                "La reponse entries: [] sur bridget queue depuis une CLI hors session "
                "(BareClient) est le filtrage de confidentialite R5 attendu."
            ),
            "next_action": "Ne pas signaler ; lire la file depuis une session d'agent attestee si necessaire.",
            "dedup_key": f"{norm_code}@{build_id}",
        }

    # 2b. Faux positif : refus transitoire d'attestation ou de transport pendant un redemarrage/reconnexion deja recupere.
    reconnect_tokens = {tok.strip("_") for tok in norm_code.split(":") if tok.strip("_")}
    is_transient_reconnect = bool(reconnect_tokens) and (
        reconnect_tokens.issubset(TRANSIENT_RECONNECT_TOKENS)
        or (
            "t3_session_unavailable" in reconnect_tokens
            # Le code court suffit si le fait observé nomme un délai de liaison ;
            # un refus de preuve (credential_mismatch, etc.) reste signalé.
            and (reconnect_tokens - {"t3_session_unavailable"} or set(_LINK_DELAY_RE.findall(summary)))
            <= _LINK_DELAY_TOKENS
            and (len(reconnect_tokens) > 1 or _LINK_DELAY_RE.search(summary))
            and not _PROOF_REFUSAL_RE.search(f"{code} {summary}")
        )
    )
    if allow_filter and recovered and is_transient_reconnect:
        return {
            "verdict": "false_positive",
            "reason": "transient_reconnect_recovered",
            "explanation": (
                "Un refus temporaire d'attestation d'origine qui disparait au rejeu strict "
                "correspond a une fenetre normale de reconnexion ou de deploiement du daemon."
            ),
            "next_action": "Ne pas signaler un episode isole deja recupere ; signaler uniquement si le refus persiste apres retour du lien.",
            "dedup_key": f"{norm_code}@{build_id}",
        }

    # 2c. Faux positif : cloture asynchrone de vue/arret enfant verifiee trop tot apres ack.
    if allow_filter and recovered and norm_code in ASYNC_CLOSURE_TOKENS:
        return {
            "verdict": "false_positive",
            "reason": "async_closure_completed",
            "explanation": (
                "La cloture de conservation (commit_view) et la confirmation d'arret enfant "
                "s'executent de facon asynchrone sur le cycle suivant du daemon apres bridget_task_ack."
            ),
            "next_action": "Relire bridget_task_status une fois apres quelques secondes ; ne signaler que si l'etat persiste.",
            "dedup_key": f"{norm_code}@{build_id}",
        }

    safe_project = redact_secrets(project)
    safe_action = redact_secrets(action)
    safe_code = redact_secrets(code)
    safe_summary = redact_secrets(summary)
    refs_plain = [redact_secrets(x) for x in (request_id, task_id, graph_id) if x]
    severity = "blocking" if blocking else "info"

    # Un ancien signalement bénin ne doit pas masquer une aggravation.
    suffix = (":blocking" if blocking else "") + (":unexpected" if unexpected else "")
    norm_code = redact_secrets(norm_code)
    dedup_key = f"{norm_code}{suffix}@{build_id}"

    # 3. Consultation du registre partage cote serveur maitre (boucle anti-spam globale)
    incident_id: str | None = None
    reg_outcome = _consult_shared_registry(
        signature=f"agent:{norm_code}{suffix}",
        build_id=build_id,
        title=f"{safe_code} ({safe_action})",
        summary=safe_summary,
        severity=severity,
        reporter=reporter or safe_project,
        references=refs_plain,
        incidents_db=incidents_db,
        master_ssh=master_ssh,
        now=now_ts,
    )
    if reg_outcome is not None:
        inc = reg_outcome.get("incident") or {}
        incident_id = inc.get("incident_id")
        if not reg_outcome.get("should_wake"):
            return {
                **advice,
                "verdict": "already_handled",
                "reason": reg_outcome.get("reason") or inc.get("status") or "already_handled",
                "incident_id": incident_id,
                "incident_status": inc.get("status"),
                "owner_agent": inc.get("owner_agent"),
                "fix_commit": inc.get("fix_commit"),
                "occurrences": inc.get("occurrences"),
                "explanation": (
                    f"Incident {incident_id} deja enregistre sur le build {build_id} "
                    f"(etat={inc.get('status')}, motif={reg_outcome.get('reason')}). "
                    "Ton occurrence a ete comptabilisee sans reveiller le mainteneur en double."
                ),
                "next_action": "Poursuivre les travaux independants ; tu seras informe a la cloture si necessaire.",
                "dedup_key": dedup_key,
            }

    # 4. Repli local de deduplication par (code, build_id) si le registre distant est injoignable
    if reg_outcome is None and cache_path is not None:
        cache = load_cache(cache_path)
        last_reported = (cache.get("reported") or {}).get(dedup_key)
        if isinstance(last_reported, (int, float)) and (now_ts - int(last_reported)) < dedup_secs:
            age_min = (now_ts - int(last_reported)) // 60
            return {
                **advice,
                "verdict": "duplicate",
                "reason": "already_reported_on_build",
                "explanation": (
                    f"Le couple ({norm_code}, build={build_id}) a deja ete signale "
                    f"il y a {age_min} min (fenetre de deduplication : {dedup_secs // 60} min)."
                ),
                "next_action": "Conserver le recu existant et ne pas envoyer de doublon tant que build_id ne change pas.",
                "dedup_key": dedup_key,
            }

    # 5. Incident retenu : toujours recommander intent="queue" pour reveiller le mainteneur !
    ts_utc = datetime.fromtimestamp(now_ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    refs = []
    if request_id:
        refs.append(f"request_id={redact_secrets(request_id)}")
    if task_id:
        refs.append(f"task_id={redact_secrets(task_id)}")
    if graph_id:
        refs.append(f"graph_id={redact_secrets(graph_id)}")
    refs_line = ", ".join(refs) if refs else "aucune"
    impact_label = "bloquant (travail arrete)" if blocking else "non bloquant (travail poursuivi ou contourne)"

    report_lines = [
        "Signalement automatique Bridget :",
        f"- Incident ID : {incident_id or 'local-sans-registre'}",
        f"- Projet : {safe_project}",
        f"- Build actif : {build_id}",
        f"- Heure UTC : {ts_utc}",
        f"- Action tentee : {safe_action}",
        f"- Code constate : {safe_code}",
        f"- References : {refs_line}",
        f"- Impact : {impact_label}",
        f"- Fait observe : {safe_summary}",
        "- Rejeu : aucun rejeu aveugle ni contournement applique.",
    ]
    report_body = "\n".join(report_lines)

    if record and reg_outcome is None and cache_path is not None:
        cache = load_cache(cache_path)
        cache.setdefault("reported", {})[dedup_key] = now_ts
        save_cache_atomic(cache_path, cache, now_ts)

    return {
        **advice,
        "verdict": "send",
        "recommended_intent": "queue",
        "reply": False,
        "incident_id": incident_id,
        "dedup_key": dedup_key,
        "recorded": bool(record or reg_outcome is not None),
        "report_body": report_body,
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--preview", action="store_true", help="Simulation isolée, sans réseau ni écriture")
    parser.add_argument("--project", required=True, help="Nom ou chemin absolu du projet appelant")
    parser.add_argument("--code", required=True, help="Code d'erreur ou symptome constate")
    parser.add_argument("--action", required=True, help="Action ou outil MCP tente")
    parser.add_argument("--summary", required=True, help="Fait observe en une phrase")
    parser.add_argument("--build-id", default=None, help="build_id actif (detecte automatiquement sinon)")
    parser.add_argument("--reporter", default=None, help="UUID ou nom de l'agent demandeur")
    parser.add_argument("--task-id", default=None)
    parser.add_argument("--graph-id", default=None)
    parser.add_argument("--request-id", default=None)
    parser.add_argument("--recipient-state", default=None, help="Etat connu du destinataire (ex. busy, connected)")
    parser.add_argument("--in-flight-secs", type=int, default=None, help="Duree d'attente en secondes")
    parser.add_argument("--caller-kind", default=None, help="Type d'appelant (ex. bare_client, agent)")
    parser.add_argument("--blocking", action="store_true", help="Indique un blocage actif du travail en cours")
    parser.add_argument("--fact", action="append", default=[], help="Fait observé, répétable. Ne pas déduire du code seul.")
    parser.add_argument("--unexpected", action="store_true", help="Contradiction, récidive ou autre anomalie à signaler malgré la règle")
    parser.add_argument("--recovered", action="store_true", help="Indique qu'un rejeu strict a deja reussi juste apres")
    parser.add_argument("--incidents-db", type=Path, default=None, help="Base locale incidents.db (prioritaire)")
    parser.add_argument("--master", default="cartae", help="Alias SSH du maitre pour consulter incidents.db (vide pour local seul)")
    parser.add_argument("--cache", type=Path, default=DEFAULT_CACHE)
    parser.add_argument("--dedup-secs", type=int, default=DEFAULT_DEDUP_SECS)
    parser.add_argument("--record", action="store_true", help="Enregistrer cet incident dans le cache anti-doublon")
    parser.add_argument("--bridget-bin", default=None)
    parser.add_argument("--json", action="store_true", help="Afficher le resultat complet en JSON")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.preview and (args.record or args.incidents_db):
        parser.error("--preview est incompatible avec --record et --incidents-db")
    build_id = args.build_id or ("preview" if args.preview else detect_local_build_id(args.bridget_bin))
    master = args.master.strip() if args.master else None
    result = evaluate_incident(
        project=args.project,
        code=args.code,
        action=args.action,
        summary=args.summary,
        build_id=build_id,
        blocking=args.blocking,
        recovered=args.recovered,
        facts=tuple(args.fact),
        unexpected=args.unexpected,
        reporter=args.reporter,
        task_id=args.task_id,
        graph_id=args.graph_id,
        request_id=args.request_id,
        recipient_state=args.recipient_state,
        in_flight_secs=args.in_flight_secs,
        caller_kind=args.caller_kind,
        cache_path=None if args.preview else args.cache,
        dedup_secs=args.dedup_secs,
        record=args.record,
        incidents_db=args.incidents_db,
        master_ssh=None if args.preview or args.incidents_db else master,
    )
    if args.preview:
        result["preview"] = True
        result.pop("report_body", None)
        result.pop("recommended_intent", None)
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(f"[incident-preflight] verdict={result['verdict']} dedup_key={result['dedup_key']}")
        if result.get("catalog_unavailable"):
            print("Catalogue indisponible. Le traitement habituel reste actif.")
        if result.get("guidance") and result["verdict"] != "expected":
            print(f"conseil={result['guidance']}")
            if result.get("missing_facts"):
                print("Faits non confirmés : " + ", ".join(result["missing_facts"]))
            if result.get("evidence_options"):
                print("Vérifiez un seul cas parmi " + " ou ".join(
                    " + ".join(option) for option in result["evidence_options"]))
        if args.preview and result["verdict"] == "send":
            print("Simulation uniquement. Le signalement resterait nécessaire.")
        elif result["verdict"] == "send":
            print(f"intent_recommande={result['recommended_intent']} incident_id={result.get('incident_id')} reply=false")
            print("--- MESSAGE ---")
            print(result["report_body"])
        else:
            print(f"motif={result['reason']} : {result['explanation']}")
            print(f"action={result['next_action']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
