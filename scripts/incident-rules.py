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
# Ces faits sont attestés par l'appelant, jamais devinés dans un récit.
FACTS = (
    "task_closed",
    "result_readable",
    "proof_complete",
    "discovery",
    "round_closed",
    "steer",
    "wrong_project_id",
    "corrected",
    "head_differs",
    "not_recorded",
    "envelope_changed",
    "dirty_confirmed",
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
            or not KEY.fullmatch(code)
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


def lookup(rules, code, action):
    exact = rules.get((code, action)) or rules.get((code, "*"))
    if exact:
        return exact
    # Un motif embarqué peut fournir un conseil, jamais filtrer l'incident.
    # Même contrat que workspace_trust_failure dans le démon.
    start = re.fullmatch(r"remote_start_failed:([a-z0-9_]+)(?::exit=(-?[0-9]+))?", code)
    if not start:
        return None
    reason, exit_code = start.groups()
    if reason == "negotiation_failed" or (
        reason == "workspace_trust_required" and exit_code in (None, "78")
    ):
        advice = rules.get((reason, "*"))
        if advice:
            return advice
    return rules.get(("remote_start_failed", "*"))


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
    unclassified = total = 0
    con = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=3)
    try:
        for signature, title, summary in con.execute(
            "SELECT signature,title,summary FROM incidents WHERE created_at>=? AND created_at<?",
            (now - days * 86400, now),
        ):
            total += 1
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
                elif KEY.fullmatch(code) and not PRIVATE.search(code):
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
