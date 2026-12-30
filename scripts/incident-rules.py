#!/usr/bin/env python3
"""Catalogue portable du pré-tri Bridget. Aucun appel réseau, aucune inférence."""

from __future__ import annotations

import argparse
from collections import Counter
import fcntl
import json
import os
from pathlib import Path
import re
import sqlite3
import tempfile
import time

CATALOG = Path(__file__).resolve().with_name("incident-rules.json")
CATEGORIES = (
    "parametre",
    "restriction",
    "prerequis",
    "etat",
    "capacite",
    "technique",
    "defaut",
)
KEY = re.compile(r"(?:-[0-9]{1,6}|[a-z0-9][a-z0-9_.:-]{0,95})")
# Seuls la préparation des vues et ce refus précis de file portent un suffixe de cause.
# Ne pas autoriser les paires clé=valeur libres dans le catalogue.
VIEW_CODE = re.compile(r"remote_start_failed:remote_commit_view_prepare:[a-z_]{1,32}:cause=[a-z_]{1,32}")


def valid_code(code):
    return bool(
        KEY.fullmatch(code) or VIEW_CODE.fullmatch(code)
        or code == "remote_start_failed:remote_start:resourcelimit:cause=inbound_queue"
    )


# Ces faits sont attestés par l'appelant, jamais devinés dans un récit.
FACTS = (
    "escalation_effort_explicit",
    "effort_not_exposed",
    "task_closed",
    "result_readable",
    "proof_complete",
    "discovery",
    "round_closed",
    "steer",
    "wrong_project_id",
    "source_route_unavailable",
    "corrected",
    "head_differs",
    "not_recorded",
    "envelope_changed",
    "dirty_confirmed",
    "provider_refusal_confirmed",
    "engine_not_declared",
    "separate_repo_missing_commit",
    "schema_confirmed",
    "empty_arguments",
    "no_declaration_requested",
    "deadline_confirmed",
    "journal_recovered",
    "strict_replay_confirmed",
    "own_child",
    "peer_task_closed",
    "peer_cancelled_before_send",
    "question_acked_after_close",
    "owner_notified",
    "confinement_confirmed",
    "selected_probe_permissions_only",
    "refused_without_task",
    "verified_launcher_update",
    "rights_unchanged",
    "cross_project_authorized",
    "refused_without_delivery",
    "corrected_send_confirmed",
    "thread_receipt_differs",
    "thread_ack_confirmed",
    "thread_history_position_only",
    "thread_cursor_matches_last_ack",
    "commit_missing_locally",
    "source_head_unresolved",
    "historical_only",
    "mailbox_verified",
    "information_refused",
    "read_refused_send",
    "member_not_registered",
)
PRIVATE = re.compile(
    r"(?i)(?:https?://|/Users/|/home/|[\w.+-]+@[\w.-]+\.|bearer\s|sk-|gh[pousr]_|glpat-|rdm_|private key|[0-9a-f]{8}-[0-9a-f]{4}-|[0-9a-f]{32})"
)


def validate(rows):
    if not isinstance(rows, list) or not rows:
        raise ValueError("Liste de règles vide ou invalide")
    rules = {}
    for row in rows:
        if not isinstance(row, dict) or set(row) != {
            "code",
            "action",
            "category",
            "message",
            "requires",
        }:
            raise ValueError("Champs de règle invalides")
        code, action, msg, facts = (
            row[k] for k in ("code", "action", "message", "requires")
        )
        if (
            not all(isinstance(s, str) for s in (code, action, msg))
            or not valid_code(code)
            or (action != "*" and not KEY.fullmatch(action))
            or row["category"] not in CATEGORIES
        ):
            raise ValueError("Code, action ou catégorie invalide")
        if (
            not 12 <= len(msg.strip()) <= 400
            or not msg.isprintable()
            or PRIVATE.search(code + " " + action + " " + msg)
        ):
            raise ValueError(
                "Conseil attendu en une ligne de 12 à 400 caractères, sans donnée privée"
            )
        if (
            not isinstance(facts, list)
            or any(f not in FACTS for f in facts)
            or len(set(facts)) != len(facts)
        ):
            raise ValueError("Faits non reconnus ou répétés")
        if facts and (
            action == "*" or row["category"] in ("capacite", "technique", "defaut")
        ):
            raise ValueError(
                "Une règle générale ou technique ne peut pas écarter un signalement"
            )
        if (code, action) in rules:
            raise ValueError(f"Doublon {code} / {action}")
        rules[code, action] = row
    return rules


def load(path=CATALOG):
    return validate(json.loads(path.read_text(encoding="utf-8")))


def advice_code(code, action):
    # Le code système seul ne situe pas la coupure dans le parcours de la demande.
    if action in ("bridget_send", "bridget_status") and code in (
        "connectionrefused", "connection_refused_(os_error_61)", "connection_refused_(os_error_111)",
    ):
        return "daemon_unreachable"
    # Le délai de lecture seul ne prouve ni l'étape ni la remise.
    if action == "bridget_send" and code == "réponse_daemon_indisponible_:_délai_de_lecture_jsonl_dépassé":
        return "daemon_unreachable"
    return code


def lookup(rules, code, action):
    code = advice_code(code, action)
    if code == "probe_timeout" and action in ("bridget updates status", "bridget clients check"):
        action = action.replace(" ", "_")
    # Le registre remplace les espaces autour des deux-points par des soulignés.
    # Une cause seule ou assortie d'un autre diagnostic ne prouve pas cette étape.
    binding = re.fullmatch(
        r"(?:t3_session_unavailable_?:_?)?binding_registration_refused_?:_?"
        r"(credential_mismatch|primary_absent|primary_not_live)",
        code,
    )
    if binding:
        code = "binding_registration_refused:" + binding.group(1)
    # Le reçu durable précise l'étape et le champ. La façade expose le code court.
    # Les deux formes exigent les mêmes preuves, sans élargir aux autres étapes.
    if code == "routing_connection_changed:selected_probe:permissions":
        code = "routing_connection_changed"
    if re.fullmatch(
        r"(?:workspace_base_unavailable_?:_?)?source_head_unresolved|workspace_base_source_head_unresolved",
        code,
    ):
        code = "workspace_base_unavailable:source_head_unresolved"
    exact = rules.get((code, action)) or rules.get((code, "*"))
    if exact:
        return exact
    # Un motif embarqué peut fournir un conseil, jamais filtrer l'incident.
    # Même contrat que workspace_trust_failure dans le démon.
    start = re.fullmatch(r"remote_start_failed:([a-z0-9_]+)(?::exit=(-?[0-9]+))?", code)
    if not start:
        return None
    reason, exit_code = start.groups()
    if reason in ("negotiation_failed", "model_not_accepted") or (
        reason == "workspace_trust_required" and exit_code in (None, "78")
    ):
        advice = rules.get((reason, "*"))
        if advice:
            return advice
    return rules.get(("remote_start_failed", "*"))


def alternative_rules(rules, code, action):
    # Le refus général recouvre plusieurs causes. Garder l'identité de la
    # demande initiale et exiger une preuve distincte pour chaque branche.
    if (code, action) == ("unknown_recipient", "bridget_send"):
        return [rules[key, action] for key in
                ("unknown_recipient:closed_peer", "unknown_recipient:cancelled_peer",
                 "unknown_recipient:historical")
                if (key, action) in rules and rules[key, action]["requires"]]
    if (code, action) == ("intent_not_permitted", "bridget_send"):
        key = ("intent_not_permitted:mailbox", action)
        return [rules[key]] if key in rules and rules[key]["requires"] else []
    if (code, action) != ("routing_candidate_unavailable", "bridget_auto_delegate"):
        return []
    return [rules[key, action] for key in
            ("axis_value_not_declared", "mapping_unavailable", "workspace_dirty")
            if (key, action) in rules and rules[key, action]["requires"]]


def dismissal_review(rules, signature, title):
    """Le texte libre ne devient jamais une règle de filtrage."""
    manual = {"status": "manual_review", "next_action": "Vérifiez le code et l’outil d’origine avant de proposer une règle."}
    if not signature.startswith("agent:"):
        return manual
    code = signature[6:].lower().removesuffix(":unexpected").removesuffix(":blocking")
    match = re.fullmatch(r"(.+) \((bridget_[a-z0-9_]+)\)", title.lower())
    if (not match or PRIVATE.search(code)
            or re.sub(r"\s+", "_", match[1].strip()) != code):
        return manual
    action = match[2]
    code = advice_code(code, action)
    if not valid_code(code):
        return manual
    entry = lookup(rules, code, action)
    result = {"code": code, "action": action}
    conditions = alternative_rules(rules, code, action)
    if entry and entry["requires"]:
        conditions.append(entry)
    if conditions:
        return dict(result, status="verify_facts", evidence_options=[r["requires"] for r in conditions],
                    next_action="Vérifiez les faits du cas et simulez le pré-tri avec et sans preuve. Maintenez les alertes bloquantes ou inattendues.")
    return dict(result, status="advice_only" if entry else "missing_rule",
                next_action="Si le refus est légitime et vérifiable, ajoutez une règle ciblée avec ses preuves et testez-la. Sinon documentez le risque qui impose de signaler.")


def mentions(rules, body):
    # Le texte libre permet de suggérer une piste, jamais de décider du verdict.
    tokens = set(re.findall(r"-[0-9]+|[a-z0-9_]+", body.lower()))
    return sorted({code for code, _ in rules if code in tokens})


def suggested_codes(text):
    # Seuls les libellés de refus, jamais un extrait de la demande.
    return {
        code
        for code in re.findall(
            r"\b[a-z][a-z_]{1,60}_(?:unavailable|failed|denied|invalid|unconfirmed|unknown|"
            r"required|mismatch|missing|timeout|refused|exceeded|not_found|exhausted)\b(?!\s*[=:]\s*\d)",
            text.lower(),
        )
        if code not in {"wait_timeout", "reply_timeout"} and not PRIVATE.search(code)
    }


def save_rule(path, row):
    # Verrou du répertoire pour ne pas laisser de fichier de verrou dans la skill.
    fd = os.open(path.parent, os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        rows = list(load(path).values()) + [row]
        validate(rows)
        with tempfile.NamedTemporaryFile(
            "w", dir=path.parent, encoding="utf-8", delete=False
        ) as out:
            tmp = Path(out.name)
            try:
                write_catalog(out, rows)
                out.flush()
                os.fsync(out.fileno())
                os.replace(tmp, path)
            finally:
                tmp.unlink(missing_ok=True)
    finally:
        os.close(fd)


def write_catalog(out, rows):
    out.write(
        "[\n"
        + ",\n".join("  " + json.dumps(r, ensure_ascii=False) for r in rows)
        + "\n]\n"
    )


def review(path, rules, days, now):
    """Un ticket est compté une seule fois par code, indépendamment des sondes."""
    counts = Counter()
    unknown = Counter()
    dismissed = Counter()
    gaps = Counter()
    unclassified = total = 0
    con = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=3)
    try:
        # Accepter aussi les anciennes extractions sans état de clôture.
        has_status = any(col[1] == "status" for col in con.execute("PRAGMA table_info(incidents)"))
        query = (
            "SELECT signature,title,summary,status FROM incidents WHERE created_at>=? AND created_at<?"
            if has_status else
            "SELECT signature,title,summary,NULL FROM incidents WHERE created_at>=? AND created_at<?"
        )
        for signature, title, summary, status in con.execute(
            query,
            (now - days * 86400, now),
        ):
            total += 1
            if status == "dismissed":
                check = dismissal_review(rules, signature, title)
                dismissed[check["status"]] += 1
                if check["status"] in ("missing_rule", "advice_only"):
                    gaps[check["code"] + " (" + check["action"] + ")"] += 1
            if signature.startswith("agent:"):
                code = (
                    signature[6:]
                    .lower()
                    .removesuffix(":unexpected")
                    .removesuffix(":blocking")
                )
                # Le pré-tri écrit le titre sous la forme « code (outil) ».
                action = re.search(r"\(([a-z0-9_.:-]+)\)$", title.lower())
                if lookup(rules, code, action[1] if action else ""):
                    counts[code] += 1
                elif valid_code(code) and not PRIVATE.search(code):
                    unknown[code] += 1
                else:
                    unclassified += 1
            else:
                body = title + " " + summary
                found = mentions(rules, body)
                suggestions = suggested_codes(body).difference(found)
                counts.update(found)
                unknown.update(suggestions)
                if not found and not suggestions:
                    unclassified += 1
    finally:
        con.close()
    return dict(
        days=days,
        tickets=total,
        dismissed_review=dict(dismissed),
        dismissed_gaps=gaps.most_common(),
        mentions=counts.most_common(),
        candidates=unknown.most_common(),
        without_code=unclassified,
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("check")
    add = sub.add_parser("add", help="Ajouter un conseil, sans filtrage par défaut")
    add.add_argument("code", type=str.lower)
    add.add_argument("message")
    add.add_argument("--action", default="*", type=str.lower)
    add.add_argument("--category", choices=CATEGORIES, default="technique")
    add.add_argument("--requires", choices=FACTS, action="append", default=[])
    scan = sub.add_parser(
        "review", help="Compter les tickets et proposer les codes sans conseil"
    )
    scan.add_argument("--days", type=int, default=15)
    scan.add_argument(
        "--db", type=Path, default=Path.home() / ".cache/bridget-core/incidents.db"
    )
    args = parser.parse_args()
    try:
        if args.cmd == "add":
            save_rule(CATALOG, {k: v for k, v in vars(args).items() if k != "cmd"})
        rules = load()
        if args.cmd == "review":
            if not 1 <= args.days <= 365:
                parser.error("Durée attendue de 1 à 365 jours")
            print(
                json.dumps(
                    review(args.db, rules, args.days, int(time.time())),
                    ensure_ascii=False,
                )
            )
        else:
            print(
                f"{len(rules)} règles valides, dont {sum(bool(r['requires']) for r in rules.values())} avec preuves"
            )
    except (OSError, ValueError, sqlite3.Error) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
