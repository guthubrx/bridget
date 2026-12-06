#!/usr/bin/env python3
"""Rapport hors-ligne croisant couts reels Bridget (SQLite) et valeur/ETA Kairn (Spec 323).

Usage :
  python3 scripts/kairn-cost-report.py --db /chemin/bridget.db [--kairn-json /chemin/roadmap.json] [--format markdown|json]

Ne fait aucun appel reseau par defaut et ouvre bridget.db en lecture seule (mode=ro).
"""

from __future__ import annotations

import argparse
import json
import pathlib
import sqlite3
import sys
import urllib.parse
from collections import defaultdict
from typing import Any


def load_kairn_items(path: pathlib.Path | None) -> dict[tuple[str, str], dict[str, Any]]:
    if path is None:
        return {}
    raw = json.loads(path.read_text(encoding="utf-8"))
    default_project = (
        raw.get("project")
        if isinstance(raw, dict) and isinstance(raw.get("project"), str)
        else ""
    )
    items = raw.get("items") if isinstance(raw, dict) else raw
    if not isinstance(items, list):
        return {}
    out: dict[tuple[str, str], dict[str, Any]] = {}
    for it in items:
        if isinstance(it, dict) and isinstance(it.get("id"), str):
            proj = str(it.get("project") or it.get("project_id") or default_project or "")
            out[(proj, it["id"])] = it
    return out


def query_bridget_costs(db_path: pathlib.Path) -> list[dict[str, Any]]:
    quoted = urllib.parse.quote(str(db_path.resolve()), safe="/:")
    uri = f"file:{quoted}?mode=ro"
    con = sqlite3.connect(uri, uri=True)
    con.row_factory = sqlite3.Row
    try:
        cols = {
            r[1]
            for r in con.execute("PRAGMA table_info(convergence_metrics_raw)").fetchall()
        }
        if not cols:
            return []
        has_roadmap = "roadmap_project" in cols and "roadmap_item" in cols
        if has_roadmap:
            sql = """
                SELECT roadmap_project, roadmap_item, project, outcome,
                       iterations_used, duration_secs,
                       input_tokens, output_tokens,
                       cache_creation_input_tokens, cache_read_input_tokens,
                       tier_escalated
                FROM convergence_metrics_raw
                WHERE roadmap_item != ''
            """
        else:
            return []
        return [dict(r) for r in con.execute(sql).fetchall()]
    finally:
        con.close()


def aggregate(
    rows: list[dict[str, Any]],
    kairn_by_key: dict[tuple[str, str], dict[str, Any]],
) -> list[dict[str, Any]]:
    buckets: dict[tuple[str, str], dict[str, Any]] = defaultdict(
        lambda: {
            "steps": 0,
            "approved": 0,
            "escalated": 0,
            "iterations": 0,
            "duration_secs": 0,
            "input_tokens": 0,
            "output_tokens": 0,
            "cache_creation_tokens": 0,
            "cache_read_tokens": 0,
        }
    )
    for r in rows:
        key = (str(r.get("roadmap_project") or ""), str(r.get("roadmap_item") or ""))
        b = buckets[key]
        b["steps"] += 1
        if r.get("outcome") in ("approved", "completed"):
            b["approved"] += 1
        if r.get("tier_escalated"):
            b["escalated"] += 1
        b["iterations"] += int(r.get("iterations_used") or 0)
        b["duration_secs"] += int(r.get("duration_secs") or 0)
        b["input_tokens"] += int(r.get("input_tokens") or 0)
        b["output_tokens"] += int(r.get("output_tokens") or 0)
        b["cache_creation_tokens"] += int(r.get("cache_creation_input_tokens") or 0)
        b["cache_read_tokens"] += int(r.get("cache_read_input_tokens") or 0)

    report: list[dict[str, Any]] = []
    for (proj, item_id), b in sorted(buckets.items()):
        total_tokens = (
            b["input_tokens"]
            + b["output_tokens"]
            + b["cache_creation_tokens"]
            + b["cache_read_tokens"]
        )
        kairn_meta = kairn_by_key.get((proj, item_id)) or kairn_by_key.get(("", item_id)) or {}
        entry: dict[str, Any] = {
            "roadmap_project": proj,
            "roadmap_item": item_id,
            "steps": b["steps"],
            "approved_steps": b["approved"],
            "escalated_steps": b["escalated"],
            "iterations": b["iterations"],
            "duration_secs": b["duration_secs"],
            "input_tokens": b["input_tokens"],
            "output_tokens": b["output_tokens"],
            "cache_creation_tokens": b["cache_creation_tokens"],
            "cache_read_tokens": b["cache_read_tokens"],
            "total_tokens": total_tokens,
        }
        if kairn_meta:
            entry["kairn_titre"] = kairn_meta.get("titre")
            entry["kairn_statut"] = kairn_meta.get("statut")
            entry["kairn_domaine"] = kairn_meta.get("domaine")
            entry["kairn_eta"] = kairn_meta.get("eta")
            entry["kairn_impact"] = kairn_meta.get("impact")
            entry["kairn_effort"] = kairn_meta.get("effort")
            entry["kairn_charge_minutes"] = kairn_meta.get("chargeMinutes")
        report.append(entry)
    return report


def render_markdown(report: list[dict[str, Any]]) -> str:
    if not report:
        return "Aucune metrique Bridget associee a un `roadmap_ref` dans cette base."
    lines = [
        "| Projet | Lot Kairn | Etapes (OK) | Iterations | Duree (s) | Tokens totaux | ETA / Impact Kairn |",
        "|---|---|---:|---:|---:|---:|---|",
    ]
    for e in report:
        kairn_info = "-"
        if e.get("kairn_eta") or e.get("kairn_impact") is not None or e.get("kairn_effort") is not None:
            eta_s = e["kairn_eta"] if e.get("kairn_eta") not in (None, "") else "?"
            imp_s = e["kairn_impact"] if e.get("kairn_impact") is not None else "?"
            eff_s = e["kairn_effort"] if e.get("kairn_effort") is not None else "?"
            kairn_info = f"ETA {eta_s} / I{imp_s}-E{eff_s}"
        lines.append(
            f"| {e['roadmap_project']} | `{e['roadmap_item']}` | {e['steps']} ({e['approved_steps']}) | "
            f"{e['iterations']} | {e['duration_secs']} | {e['total_tokens']:,} | {kairn_info} |"
        )
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Croisement hors-ligne cout reel Bridget vs valeur/ETA Kairn."
    )
    parser.add_argument("--db", required=True, type=pathlib.Path, help="Chemin vers bridget.db")
    parser.add_argument(
        "--kairn-json",
        type=pathlib.Path,
        default=None,
        help="Export JSON optionnel issu de `roadmap list` pour enrichir ETA/impact/effort.",
    )
    parser.add_argument(
        "--format",
        choices=("markdown", "json"),
        default="markdown",
        help="Format de sortie (defaut: markdown).",
    )
    args = parser.parse_args(argv)
    if not args.db.exists():
        print(f"Erreur : base introuvable : {args.db}", file=sys.stderr)
        return 2
    rows = query_bridget_costs(args.db)
    kairn_by_id = load_kairn_items(args.kairn_json)
    report = aggregate(rows, kairn_by_id)
    if args.format == "json":
        print(json.dumps({"items": report, "total_items": len(report)}, indent=2, ensure_ascii=False))
    else:
        print(render_markdown(report))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
