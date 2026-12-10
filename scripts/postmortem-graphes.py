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
         (("gemini", "neon", "carbon", "hydrogen"), (1.25, 10, 1.25, .125)), (("gpt", "codex", "sol", "o3", "o4"), (2.5, 10, 2.5, .25))]
FAMILIES = ("opus", "fable", "sonnet", "haiku", "astra", "sol", "luna", "neon", "carbon", "glm", "composer", "auto")
ENV = re.compile(r"ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)|ENOENT|\.node\b|parix-reserve|mfa-kit")
NEED = re.compile(r"chrome|navigateur|capture|trace|fps|gpu|webgl|rendu|cadence", re.I)


def price(model, i, o, cw, cr):
    t = set(re.split(r"[^a-z0-9]+", (model or "").lower()))
    if "glm" in t or "gclaude" in t:
        return 0.0
    for keys, r in RATES:
        if t & set(keys):
            return (i * r[0] + o * r[1] + cw * r[2] + cr * r[3]) / 1e6
    return 0.0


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


def measure(db, start, end):
    usage = collections.defaultdict(float)
    for a, i, o, cw, cr, m in db.execute(
            "SELECT agent,input_tokens,output_tokens,cache_creation_input_tokens,cache_read_input_tokens,model "
            "FROM usage_samples WHERE observed_at>=? AND observed_at<?", (start, end)):
        usage[a] += price(m, i or 0, o or 0, cw or 0, cr or 0)
    tasks = {}
    for tid, payload in db.execute("SELECT task_id,payload FROM native_delegations"):
        p = json.loads(payload)
        if not (start <= (p.get("created_at") or 0) < end):
            continue
        req = p.get("request") or {}
        tasks[tid] = dict(cost=usage.get(p.get("child") or "", 0.0), state=p.get("state"),
                          model=p.get("model") or req.get("model") or "", task=req.get("task") or "")
    total = sum(t["cost"] for t in tasks.values())
    steps = []
    for (payload,) in db.execute("SELECT payload FROM native_delegation_graphs WHERE created_at>=? AND created_at<?", (start, end)):
        for s in json.loads(payload).get("steps") or []:
            cs = s.get("convergence_state") or {}
            if s.get("convergence") and cs.get("iterations") and cs.get("outcome") not in (None, "running"):
                steps.append((s, cs))

    def step_cost(cs):
        ids = {i.get("producer_task_id") for i in cs["iterations"]} | {i.get("verifier_task_id") for i in cs["iterations"]}
        return sum(tasks.get(x, {}).get("cost", 0.0) for x in ids if x)

    approved = [x for x in steps if x[1].get("outcome") == "approved"]
    refused_cost = sum(step_cost(cs) for s, cs in steps if cs.get("outcome") != "approved")
    first_pass = collections.defaultdict(lambda: [0, 0])
    new_pts = old_pts = 0
    env_gate = need_steps = need_ok = 0
    for s, cs in steps:
        its = cs["iterations"]
        v0 = its[0].get("verdict")
        if v0 in ("approve", "revise"):
            k = fam(its[0].get("verifier_model"))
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
    for t in tasks.values():
        by_class[cls(t["model"])] += t["cost"]
    n = len(steps)
    return {
        "fenetre": {"debut": start, "fin": end, "jours": round((end - start) / 86400, 1)},
        "missions": len(tasks),
        "depense_usd": round(total, 2),
        "part_classe_S_pct": round(100 * by_class["S"] / max(total, 1e-9), 1),
        "etapes_relues": n,
        "approbation_pct": round(100 * len(approved) / max(n, 1), 1),
        "cout_etapes_refusees_usd": round(refused_cost, 2),
        "cout_etapes_refusees_pct_depense": round(100 * refused_cost / max(total, 1e-9), 1),
        "cout_par_etape_approuvee_usd": round(sum(step_cost(cs) for _, cs in steps) / max(len(approved), 1), 2),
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
    if a.save:
        a.save.write_text(json.dumps(m, ensure_ascii=False, indent=1) + "\n")
    if not a.compare:
        print(json.dumps(m, ensure_ascii=False, indent=1))
        return
    base = json.loads(a.compare.read_text())
    print(f"Comparaison : {base['fenetre']['jours']} j (point de départ) contre {m['fenetre']['jours']} j (maintenant)")
    for key in ("approbation_pct", "cout_etapes_refusees_pct_depense", "cout_par_etape_approuvee_usd",
                "points_nouveaux_dernier_renvoi_pct", "part_classe_S_pct", "etapes_porte_environnement",
                "approbation_exigence_navigateur_pct", "etapes_relues", "depense_usd"):
        print(f"  {key:40} {base.get(key)!s:>10}  ->  {m.get(key)!s:>10}")
    print("  approbation 1er passage par relecteur :", base.get("approbation_1er_passage_par_relecteur"),
          "->", m.get("approbation_1er_passage_par_relecteur"))


if __name__ == "__main__":
    sys.exit(main())
