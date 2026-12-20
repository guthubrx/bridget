#!/usr/bin/env python3
"""Mesure reproductible de l'efficacité des graphes Bridget, sans IA.

Refait les calculs du post-mortem du 10 décembre 2026 sur une fenêtre glissante
et les compare à un point de départ enregistré (JSON).

Usage (sur la machine maître, ex. cartae) :
  python3 scripts/postmortem-graphes.py --days 7 --before 2026-12-17
  python3 scripts/postmortem-graphes.py --days 7 --compare docs/postmortems/2026-12-10-point-de-depart.json
  python3 scripts/postmortem-graphes.py --days 14 --save point.json

Montants : valeur d'équivalent API (grille publique), pas une facture.
"""
import argparse, collections, json, re, sqlite3, sys, time
from pathlib import Path

DB = Path.home() / ".cache/bridget-core/bridget.db"
RATES = [(("opus",), (5, 25, 6.25, .5)), (("haiku",), (1, 5, 1.25, .1)), (("sonnet", "claude", "fable"), (3, 15, 3.75, .3)),
         (("mini", "nano"), (.25, 2, .25, .025)), (("flash", "light"), (.3, 2.5, .3, .03)), (("frontier", "astra"), (5, 25, 6.25, .5)),
         (("gemini", "neon", "carbon", "helium", "hydrogen"), (1.25, 10, 1.25, .125)), (("gpt", "codex", "sol", "terra", "o3", "o4"), (2.5, 10, 2.5, .25))]
FAMILIES = ("opus", "fable", "sonnet", "haiku", "astra", "sol", "terra", "luna", "neon", "carbon", "helium", "hydrogen", "glm", "composer", "auto")
ENV = re.compile(r"ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)|ENOENT|\.node\b|parix-reserve|mfa-kit")
NEED = re.compile(r"chrome|navigateur|capture|trace|fps|gpu|webgl|rendu|cadence", re.I)


def price(model, i, o, cw, cr):
    t = set(re.split(r"[^a-z0-9]+", (model or "").lower()))
    if "glm" in t or "gclaude" in t:
        return 0.0
    for keys, r in RATES:
        if t & set(keys):
            return (i * r[0] + o * r[1] + cw * r[2] + cr * r[3]) / 1e6
    return None


def fam(model):
    return next((k for k in FAMILIES if k in (model or "").lower()), "?")


def cls(model):
    m = (model or "").lower()
    if any(k in m for k in ("opus", "fable", "astra", "neon")): return "S"
    if any(k in m for k in ("haiku", "luna", "hydrogen")): return "C"
    if any(k in m for k in ("glm", "composer", "6.1", "auto")): return "B"
    return "A"


def words(text):
    return set(re.findall(r"\w{5,}", text.lower()))


def first_attempt(steps, tasks):
    """Séparer le résultat du premier tour de l'issue finale, hors annulations."""
    labels = {"approve": "accord", "revise": "correction", "escalate": "escalade",
              "gate_failed": "controle_en_echec", "gate_unavailable": "controle_indisponible",
              "unparseable": "verdict_illisible"}
    counts = collections.Counter()
    recovered = collections.Counter()
    absent = collections.Counter()
    for _, cs in steps:
        if cs["outcome"] == "cancelled":
            continue
        first = cs["iterations"][0]
        verdict = first.get("verdict")
        category = labels.get(verdict, "autre" if verdict else "sans_verdict")
        counts[category] += 1
        if cs["outcome"] == "approved":
            recovered[category] += 1
        if not verdict:
            producer = tasks.get(first.get("producer_task_id"))
            if not producer:
                absent["production_non_documentee"] += 1
            elif producer["state"] == "failed":
                absent["production_en_echec"] += 1
            elif producer["state"] == "result_available":
                absent["resultat_avec_relecteur" if first.get("verifier_task_id")
                       else "resultat_sans_relecteur_identifie"] += 1
            else:
                absent["autre_etat"] += 1
    n = sum(counts.values())
    return {
        "etapes_hors_annulations": n,
        "accord_immediat_pct": round(100 * counts["accord"] / n, 1) if n else None,
        "par_issue": {k: {"etapes": counts[k], "approbations_finales": recovered[k]} for k in sorted(counts)},
        "detail_sans_verdict": dict(absent),
    }


def measure(db, start, end):
    usage = collections.defaultdict(float)
    models = collections.defaultdict(set)
    unpriced = set()
    for a, i, o, cw, cr, m in db.execute(
            "SELECT agent,input_tokens,output_tokens,cache_creation_input_tokens,cache_read_input_tokens,model "
            "FROM usage_samples WHERE observed_at>=? AND observed_at<?", (start, end)):
        models[a].add(m or "")
        amount = price(m, i or 0, o or 0, cw or 0, cr or 0)
        if amount is None or all(x is None for x in (i, o, cw, cr)):
            unpriced.add(a)
        else:
            usage[a] += amount
    tasks = {}
    for tid, payload in db.execute("SELECT task_id,payload FROM native_delegations"):
        p = json.loads(payload)
        if not (start <= (p.get("created_at") or 0) < end):
            continue
        req = p.get("request") or {}
        child = p.get("child")
        tasks[tid] = dict(child=child, cost=usage.get(child) if child and child not in unpriced else None,
                          state=p.get("state"), model=p.get("model") or req.get("model") or "")
    # Après purge, ne rapprocher que les identités uniques de la même fenêtre.
    restored = 0
    if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_attribution'").fetchone():
        for tid, child, state in db.execute(
                "SELECT task_id, MIN(agent_id), MIN(task_state) FROM usage_attribution "
                "WHERE task_id<>'' GROUP BY task_id HAVING COUNT(*)=1 AND MIN(first_seen_at)>=? "
                "AND MIN(first_seen_at)<?", (start, end)):
            if tid in tasks or not child:
                continue
            tasks[tid] = dict(cost=usage.get(child) if child not in unpriced else None,
                              state=state, model="", child=child)
            restored += 1
    # Une mission peut utiliser plusieurs modèles. Ne pas attribuer arbitrairement une classe unique.
    total = sum(t["cost"] for t in tasks.values() if t["cost"] is not None)
    steps = []
    for (payload,) in db.execute("SELECT payload FROM native_delegation_graphs WHERE created_at>=? AND created_at<?", (start, end)):
        for s in json.loads(payload).get("steps") or []:
            cs = s.get("convergence_state") or {}
            if s.get("convergence") and cs.get("iterations") and cs.get("outcome") not in (None, "running"):
                steps.append((s, cs))

    def references(cs):
        return {it[key] for it in cs["iterations"]
                for key in ("producer_task_id", "verifier_task_id") if it.get(key)}

    approved = [x for x in steps if x[1].get("outcome") == "approved"]
    ids = {tid for _, cs in steps for tid in references(cs)}
    refused_ids = {tid for _, cs in steps if cs.get("outcome") != "approved" for tid in references(cs)}
    measured = {tid: t["cost"] for tid, t in tasks.items() if t["cost"] is not None}
    missing = len(ids - tasks.keys())
    complete = bool(tasks) and not missing and len(measured) == len(tasks)
    step_complete = bool(ids) and ids <= measured.keys()
    refused_cost = sum(measured[x] for x in refused_ids) if step_complete else None
    first_pass = collections.defaultdict(lambda: [0, 0])
    new_pts = old_pts = 0
    env_gate = need_steps = need_ok = 0
    for _, cs in steps:
        its = cs["iterations"]
        v0 = its[0].get("verdict")
        if v0 in ("approve", "revise"):
            vmodel = its[0].get("verifier_model")
            if not vmodel:
                vtid = its[0].get("verifier_task_id")
                if vtid and vtid in tasks:
                    vmodel = tasks[vtid].get("model")
            k = fam(vmodel)
            first_pass[k][0] += 1
            first_pass[k][1] += v0 == "approve"
        revs = [i for i in its if i.get("verdict") == "revise" and i.get("blocking_points")]
        if len(revs) >= 2:
            prev = [words(p) for i in revs[:-1] for p in i["blocking_points"]]
            for p in revs[-1]["blocking_points"]:
                w = words(p)
                if all(len(w & q) / max(len(w | q), 1) < .25 for q in prev): new_pts += 1
                else: old_pts += 1
        if any(i.get("verdict") == "gate_failed" and ENV.search(" ".join(i.get("blocking_points") or [])) for i in its):
            env_gate += 1
        if any(NEED.search(p) for i in its for p in (i.get("blocking_points") or [])):
            need_steps += 1
            need_ok += cs.get("outcome") == "approved"
    by_class = collections.defaultdict(float)
    single_class = True
    for t in tasks.values():
        if t["cost"] is not None:
            classes = {cls(m) for m in models[t["child"]]}
            if len(classes) != 1:
                single_class = False
            else:
                by_class[classes.pop()] += t["cost"]
    n = len(steps)
    return {
        "fenetre": {"debut": start, "fin": end, "jours": round((end - start) / 86400, 1)},
        "missions": len(tasks),
        "tarif": "indicatif-2026-12-11",
        "nature_cout": "Équivalent indicatif à l’usage, hors abonnements et factures",
        "missions_retrouvees_apres_purge": restored,
        "couverture_couts": {
            "references": len(ids), "references_absentes": missing,
            "references_mesurees": len(ids & measured.keys()),
            "couverture_references_pct": round(100 * len(ids & measured.keys()) / len(ids), 1) if ids else None,
            "missions_sans_mesure_ou_tarif": len(tasks) - len(measured),
            "missions_terminees_sans_mesure": sum(
                1 for t in tasks.values() if t["cost"] is None and t.get("state") == "result_available"
            ),
            "missions_echec_ou_annulees_sans_mesure": sum(
                1 for t in tasks.values() if t["cost"] is None and t.get("state") in ("failed", "cancelled")
            ),
            "comparaison_possible": complete and step_complete,
        },
        "depense_usd": round(total, 2) if complete else None,
        "part_classe_S_pct": round(100 * by_class["S"] / total, 1) if complete and single_class and total else None,
        "etapes_relues": n,
        "premier_passage": first_attempt(steps, tasks),
        "approbation_pct": round(100 * len(approved) / max(n, 1), 1),
        "cout_etapes_refusees_usd": round(refused_cost, 2) if step_complete else None,
        "cout_etapes_refusees_pct_depense": round(100 * refused_cost / total, 1) if complete and step_complete and total else None,
        "cout_par_etape_approuvee_usd": round(sum(measured[x] for x in ids) / len(approved), 2) if step_complete and approved else None,
        "points_nouveaux_dernier_renvoi_pct": round(100 * new_pts / max(new_pts + old_pts, 1), 1),
        "etapes_porte_environnement": env_gate,
        "approbation_exigence_navigateur_pct": round(100 * need_ok / max(need_steps, 1), 1),
        "approbation_1er_passage_par_relecteur": {k: f"{v[1]}/{v[0]}" for k, v in sorted(first_pass.items()) if v[0] >= 10},
    }


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--db", type=Path, default=DB)
    ap.add_argument("--days", type=float, default=7)
    ap.add_argument("--before", help="fin de fenêtre AAAA-MM-JJ (défaut : maintenant)")
    ap.add_argument("--compare", type=Path, help="point de départ JSON à comparer")
    ap.add_argument("--save", type=Path, help="enregistrer la mesure en JSON")
    a = ap.parse_args()
    end = int(time.mktime(time.strptime(a.before, "%Y-%m-%d"))) if a.before else int(time.time())
    db = sqlite3.connect(f"file:{a.db}?mode=ro", uri=True)
    m = measure(db, end - int(a.days * 86400), end)
    if not m["couverture_couts"]["comparaison_possible"]:
        print("Coûts incomplets. Vérifiez la présence des missions, des mesures et des tarifs.", file=sys.stderr)
    if a.save:
        a.save.write_text(json.dumps(m, ensure_ascii=False, indent=1) + "\n")
    if not a.compare:
        print(json.dumps(m, ensure_ascii=False, indent=1))
        return
    base = json.loads(a.compare.read_text())
    print(f"Comparaison : {base['fenetre']['jours']} j (point de départ) contre {m['fenetre']['jours']} j (maintenant)")
    if "premier_passage" in base:
        for report in (base, m):
            first = report["premier_passage"]
            print("  Premier passage hors annulations sur", first["etapes_hors_annulations"], "étapes")
            for label, row in first["par_issue"].items():
                print(f"    {label.replace('_', ' ')} : {row['etapes']}, dont {row['approbations_finales']} approuvées au final")
            for label, count in first["detail_sans_verdict"].items():
                print(f"      Sans verdict, {label.replace('_', ' ')} : {count}")
    comparable = all(x.get("couverture_couts", {}).get("comparaison_possible") for x in (base, m))
    comparable = comparable and base.get("tarif") == m["tarif"]
    if not comparable:
        print("Comparaison des coûts suspendue. La couverture est incomplète ou inconnue.")
    for key in ("approbation_pct", "cout_etapes_refusees_pct_depense", "cout_par_etape_approuvee_usd",
                "points_nouveaux_dernier_renvoi_pct", "part_classe_S_pct", "etapes_porte_environnement",
                "approbation_exigence_navigateur_pct", "etapes_relues", "depense_usd"):
        if not comparable and key.startswith(("cout_", "part_classe_", "depense_")):
            continue
        print(f"  {key:40} {base.get(key)!s:>10}  ->  {m.get(key)!s:>10}")
    print("  approbation 1er passage par relecteur :", base.get("approbation_1er_passage_par_relecteur"),
          "->", m.get("approbation_1er_passage_par_relecteur"))


if __name__ == "__main__":
    sys.exit(main())
