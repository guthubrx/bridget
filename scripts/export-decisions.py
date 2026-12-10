#!/usr/bin/env python3
"""Exporte les décisions de routage et leurs signaux de qualité, en lecture seule.

Une ligne JSON par admission automatique ayant créé une tâche :
- la décision : source (lightweight_model, decision_service, deterministic...),
  nombre de candidats, machine, moteur, connexion, modèle, effort, raison ;
- les signaux gratuits : état final, erreur, durée, rondes, bascule de compte
  ou de fournisseur, attentes de quota, verdicts des vérificateurs de graphe ;
- la note facultative du parent (bon, moyen, mauvais) et sa raison ;
- les choix d'un service observé (laya), non appliqués, et leur accord avec le choix réel.

Le texte des missions n'est jamais exporté (seulement sa taille en octets).
Usage : export-decisions.py [--db CHEMIN] [--days N] [--summary]
"""
import argparse
import collections
import json
import sqlite3
import sys
import time
from pathlib import Path

DEFAULT_DB = Path.home() / ".cache/bridget-core/bridget.db"


def connect(path):
    return sqlite3.connect(f"file:{path}?mode=ro", uri=True)


def verdicts_by_producer(db):
    found = collections.defaultdict(list)
    for (payload,) in db.execute("SELECT payload FROM native_delegation_graphs"):
        try:
            graph = json.loads(payload)
        except (TypeError, ValueError):
            continue
        for step in graph.get("steps") or []:
            state = step.get("convergence_state") or {}
            for item in state.get("iterations") or []:
                producer = item.get("producer_task_id")
                if producer:
                    found[producer].append({
                        "verdict": item.get("verdict"),
                        "verifier_engine": item.get("verifier_engine"),
                        "verifier_model": item.get("verifier_model"),
                    })
    return found


def quality_notes(db):
    exists = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mission_quality_notes'").fetchone()
    if not exists:
        return {}
    return {task: {"quality": quality, "reason": reason, "noted_at": noted_at}
            for task, quality, reason, noted_at in
            db.execute("SELECT task_id,quality,reason,noted_at FROM mission_quality_notes")}


def rows(db, since):
    verdicts = verdicts_by_producer(db)
    notes = quality_notes(db)
    query = """SELECT r.owner,r.request_id,r.created_at,r.mode,r.canonical,r.metadata,r.task_id,t.payload
               FROM auto_admission_receipts r JOIN native_delegations t ON t.task_id=r.task_id
               WHERE r.state='admitted' AND r.created_at>=? ORDER BY r.created_at"""
    for owner, request_id, created_at, mode, canonical, metadata, task_id, payload in db.execute(query, (since,)):
        try:
            request = json.loads(canonical)
            snapshot = json.loads(metadata) if metadata else {}
            task = json.loads(payload)
        except (TypeError, ValueError):
            continue
        decision = snapshot.get("decision") or {}
        observations = []
        for note in snapshot.get("decision_notes") or []:
            if note.startswith("decision_observation:"):
                _, service, candidate, confidence = (note.split(":", 3) + [None])[:4]
                listed = snapshot.get("candidates") or []
                index = int(candidate[1:]) - 1 if candidate[1:].isdigit() else -1
                chosen = listed[index] if 0 <= index < len(listed) else {}
                observations.append({"service": service, "candidate_id": candidate,
                                     "confidence": confidence, "model": chosen.get("model"),
                                     "machine_id": chosen.get("machine_id"),
                                     "same_as_applied": candidate == decision.get("candidate_id")})
            elif note.startswith("decision_observation_failed:"):
                observations.append({"failed": note.split(":", 1)[1]})
        completed = task.get("completed_at")
        yield {
            "task_id": task_id,
            "owner": owner,
            "request_id": request_id,
            "created_at": created_at,
            "request": {
                "tier": request.get("tier"),
                "workload": request.get("workload"),
                "posture": request.get("posture"),
                "pinned": bool(request.get("pin") or request.get("machine_id")),
                "task_bytes": len((request.get("task") or "").encode()),
            },
            "decision": {
                "mode": mode,
                "source": decision.get("source"),
                "candidates": len(snapshot.get("candidates") or []),
                "machine_id": decision.get("machine_id"),
                "engine": decision.get("engine"),
                "connection_id": decision.get("connection_id"),
                "model": decision.get("model"),
                "effort": decision.get("effort"),
                "reason": decision.get("reason"),
                "notes": snapshot.get("decision_notes") or [],
                "observations": observations,
            },
            "outcome": {
                "state": task.get("state"),
                "error": task.get("error"),
                "duration_secs": completed - task["created_at"] if completed and task.get("created_at") else None,
                "rounds": len(task.get("rounds") or []),
                "substitution": bool(task.get("substitution")),
                "quota_waits": len(task.get("quota_waits") or []),
                "verifier_verdicts": verdicts.get(task_id, []),
            },
            "quality_note": notes.get(task_id),
        }


def summary(items):
    table = collections.defaultdict(collections.Counter)
    for item in items:
        key = item["decision"]["source"] or item["decision"]["mode"] or "inconnue"
        counts = table[key]
        counts["missions"] += 1
        counts[item["outcome"]["state"] or "inconnu"] += 1
        counts["bascule"] += item["outcome"]["substitution"]
        for verdict in item["outcome"]["verifier_verdicts"]:
            counts["verdict:" + str(verdict["verdict"])] += 1
        for seen in item["decision"]["observations"]:
            if "failed" in seen:
                counts["observation_echec"] += 1
            else:
                counts["observation_meme_choix" if seen["same_as_applied"] else "observation_autre_choix"] += 1
        if item["quality_note"]:
            counts["note:" + item["quality_note"]["quality"]] += 1
    return {key: dict(sorted(value.items())) for key, value in sorted(table.items())}


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument("--days", type=float, default=30)
    parser.add_argument("--summary", action="store_true", help="agrégat par source de décision")
    args = parser.parse_args()
    db = connect(args.db)
    since = int(time.time() - args.days * 86400)
    items = rows(db, since)
    if args.summary:
        json.dump(summary(items), sys.stdout, ensure_ascii=False, indent=1)
        print()
        return
    for item in items:
        print(json.dumps(item, ensure_ascii=False))


if __name__ == "__main__":
    main()
