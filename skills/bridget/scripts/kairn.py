#!/usr/bin/env python3
"""Un passage du coordinateur. Observation par défaut, aucun service permanent."""

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import selectors
import re
import subprocess
import sys
import tempfile
import time


def encoded(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def digest(value):
    return hashlib.sha256(encoded(value).encode()).hexdigest()


def save(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as out:
        json.dump(data, out, ensure_ascii=False)
        out.flush()
        os.fsync(out.fileno())
    os.replace(out.name, path)
    fd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


class Native:
    """Transport MCP local. Seul le binaire installé dans le compte est admis."""

    def __init__(self):
        home = Path.home()
        binary = (home / ".local/bin/bridget").resolve(strict=True)
        if not any(
            parent in binary.parents
            for parent in (
                home / "Applications/Bridget.app/Contents/MacOS",
                home / ".local/bin",
                home / ".cache/bridget-core",
                home / ".local/share/bridget",
            )
        ):
            raise ValueError("Installation native Bridget non reconnue")
        if (
            binary.name != "bridget"
            or binary.stat().st_uid not in (0, os.getuid())
            or binary.stat().st_mode & 0o022
        ):
            raise ValueError("Installation Bridget à vérifier")
        self.binary = binary

    def request(self, name=None, arguments=None):
        with subprocess.Popen(
            [str(self.binary), "mcp"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            bufsize=0,
        ) as proc:
            try:

                def rpc(index, method, params):
                    packet = {"jsonrpc": "2.0", "method": method, "params": params}
                    if index:
                        packet["id"] = index
                    data = memoryview((encoded(packet) + "\n").encode())
                    while data:
                        data = data[proc.stdin.write(data) :]
                    if index is None:
                        return
                    deadline = time.monotonic() + 90
                    buf = b""
                    with selectors.DefaultSelector() as selector:
                        selector.register(proc.stdout, selectors.EVENT_READ)
                        while time.monotonic() < deadline and selector.select(
                            max(0, deadline - time.monotonic())
                        ):
                            chunk = os.read(proc.stdout.fileno(), 65536)
                            if not chunk:
                                break
                            buf += chunk
                            while b"\n" in buf:
                                line, buf = buf.split(b"\n", 1)
                                response = json.loads(line)
                                if response.get("id") != index:
                                    continue
                                if "error" in response:
                                    raise ValueError(str(response["error"])[:400])
                                return response["result"]
                    raise ValueError(
                        "Réponse MCP incertaine. Ne pas renouveler la mission."
                    )

                hello = rpc(
                    1,
                    "initialize",
                    {
                        "protocolVersion": "2025-06-18",
                        "capabilities": {},
                        "clientInfo": {"name": "bridget-kairn", "version": "1"},
                    },
                )
                if hello["serverInfo"]["name"] != "bridget":
                    raise ValueError("Serveur étranger refusé")
                rpc(None, "notifications/initialized", {})
                available = {tool["name"] for tool in rpc(2, "tools/list", {})["tools"]}
                allowed = {"bridget_auto_delegate", "bridget_task_status"}
                if not name:
                    return sorted(allowed & available)
                if name not in allowed & available:
                    raise ValueError("Outil natif absent : " + name)
                result = rpc(3, "tools/call", {"name": name, "arguments": arguments})
                if result.get("isError"):
                    raise ValueError(
                        "Réponse à réconcilier : " + result["content"][0]["text"][:450]
                    )
                return result.get("structuredContent") or json.loads(
                    result["content"][0]["text"]
                )
            finally:
                proc.stdin.close()


def rank(boards, slots, low=False):
    """Minimum garanti, priorité du projet, puis taux d'occupation et ordre Kairn."""
    busy = sum(len(b["prises"]) for b in boards)
    if busy >= slots:
        return None
    choices = []
    for board in boards:
        policy = board["reglages"]
        used = len(board["prises"])
        for task in board["propositions"]:
            if task["attente"] or (
                low and task["niveau"] != "programme" and task["priorite"] != "P0"
            ):
                continue
            order = (
                used >= policy["minimum"],
                task["priorite"] != "P0",
                -policy["priorite"],
                used / policy["places"],
                board["project"],
            )
            choices.append((order, board, task))
            break
    if choices:
        return min(choices, key=lambda x: x[0])[1:]


def git(cwd, *args):
    return subprocess.check_output(
        ["git", "-C", str(cwd), *args], text=True, timeout=30
    ).strip()


class Cycle:
    def __init__(self, roots, actor, home, native=None):
        self.roots = roots
        self.actor = actor
        self.home = home
        self.native = native
        self.origin = "coordinator"

    def cli(self, pid, *args):
        p = subprocess.run(
            [str(Path.home() / ".local/bin/roadmap"), *args, "--project", pid],
            cwd=self.roots[pid],
            env=dict(os.environ, ROADMAP_ORIGIN=self.origin, ROADMAP_ACTOR=self.actor),
            text=True,
            capture_output=True,
            timeout=75,
        )
        if p.returncode:
            raise ValueError(p.stderr[:500])
        return json.loads(p.stdout)

    def write(self, b, action, args):
        rid = (
            "autonomie-"
            + digest([self.actor, b["project"], b["rev"], action, args])[:40]
        )
        answer = self.cli(
            b["project"],
            "auto",
            action,
            encoded(args),
            "--actor",
            self.actor,
            "--rev",
            str(b["rev"]),
            "--request-id",
            rid,
            "--reason",
            "Coordination " + action,
        )
        b["rev"] = answer["rev"]
        return answer

    def source(self, pid, row):
        root = self.roots[pid]
        path = (root / row["source"]).resolve(strict=True)
        if root not in path.parents or not path.is_file():
            raise ValueError("Source hors du dépôt")
        if path.stat().st_size > 64 * 1024 * 1024:
            raise ValueError("Source volumineuse, fournir un extrait versionné")
        if hashlib.sha256(path.read_bytes()).hexdigest() != row["empreinte"]:
            raise ValueError("Résumé périmé, relire " + row["source"])
        return row

    def build(self, b, p):
        pid, item = b["project"], p["id"]
        root = self.roots[pid]
        if Path(git(root, "rev-parse", "--show-toplevel")).resolve() != root:
            raise ValueError("Racine Git différente du dossier autorisé")
        head = git(root, "rev-parse", "HEAD")
        if p["niveau"] == "programme":
            return {"operation": p["travail"], "base": head, "cwd": str(root)}
        memo = self.cli(pid, "memory", item)
        prepared = self.cli(pid, "handoff", item, "--actor", self.actor)
        if memo["rev"] != b["rev"] or prepared["rev"] != b["rev"]:
            raise ValueError("Mandat modifié avant le départ")
        payload = prepared["preparation"]
        brief = json.loads(payload["task"])
        brief["sources"] = [self.source(pid, row) for row in memo["sources"]]
        for name in p["chemins"]:
            resolved = (root / name).resolve()
            if root not in resolved.parents or resolved != root / name:
                raise ValueError("Périmètre hors dépôt ou lien symbolique")
        brief["fichiers_autorises"] = p["chemins"]
        brief["controles"] = p["controles"]
        brief["consigne"] = (
            "Travailler sur ce seul lot dans le périmètre indiqué. Respecter les consignes du dépôt. Ne pas publier, déployer ou déléguer."
        )
        develop = p["travail"] == "developpement"
        payload.update(
            cwd=str(root),
            request_id=p["cle"],
            expected_base_commit=head,
            task=encoded(brief),
            posture="development" if develop else "discovery",
            workspace={"strategy": "worktree" if develop else "commit_view"},
            tier={"leger": "B", "standard": "A", "expert": "S"}[p["niveau"]],
        )
        if payload["tier"] == "S":
            payload["tier_reason"] = "Risque sensible ou échecs répétés sur ce mandat"
        return payload

    def admission(self, b, p, answer, signature):
        if answer.get("request_id", p["cle"]) != p["cle"]:
            raise ValueError("Reçu étranger à la demande")
        detail = answer.get("detail") if isinstance(answer.get("detail"), dict) else {}
        execution = answer.get("execution") or detail.get("execution") or {}
        info = execution if isinstance(execution, dict) else {}
        task = answer.get("task_id") or info.get("task_id")
        if info.get("task_id", task) != task or not isinstance(task, str):
            raise ValueError("Identifiant de mission incohérent")
        if not task or answer.get("status") in ("error", "refused"):
            raise ValueError("Admission à réconcilier avec la clé " + p["cle"])
        receipt = {
            "id": p["id"],
            "cle": p["cle"],
            "demande": signature,
            "mission": task,
            "decision": answer.get("decision_id")
            or answer.get("decision_ref")
            or detail.get("decision_id")
            or digest(answer.get("decision") or answer),
            "execution": answer.get("execution_id")
            or answer.get("execution_ref")
            or info.get("execution_id")
            or info.get("child_agent_id")
            or task,
        }
        return self.write(b, "admitted", receipt)["prise"]

    def finish(self, b, p, outcome):
        if outcome.get("task_id") != p["mission"]:
            raise ValueError("Le reçu ne correspond pas à la mission")
        ref = outcome.get("roadmap_ref")
        if ref and (
            ref.get("project_id") != b["project"] or ref.get("item_id") != p["id"]
        ):
            raise ValueError("Le retour appartient à un autre lot")
        state = outcome.get("work_state") or outcome.get("status")
        if state not in ("failed", "cancelled", "result_available"):
            return {"id": p["id"], "etat": state}
        if state == "result_available" and not outcome.get("result"):
            return {"id": p["id"], "etat": "résultat incomplet"}
        save(self.home / (p["cle"] + ".result.json"), outcome)
        data = {
            "id": p["id"],
            "cle": p["cle"],
            "mission": p["mission"],
            "preuve": "Bridget " + p["mission"] + " / " + digest(outcome),
            "succes": state == "result_available" and not outcome.get("error"),
        }
        if type(outcome.get("total_tokens")) is int:
            data["jetons"] = outcome["total_tokens"]
        return self.write(b, "result", data)

    def perform(self, b, row):
        p = self.write(b, "lease", {"id": row["id"]})["prise"]
        key = {"id": p["id"], "cle": p["cle"]}
        try:
            body = self.build(b, p)
            if p["niveau"] != "programme":
                if self.native is None:
                    self.native = Native()
                if "bridget_auto_delegate" not in self.native.request():
                    raise ValueError(
                        "Admission automatique absente, aucune mission engagée"
                    )
            save(self.home / (p["cle"] + ".json"), body)
        except Exception:
            self.write(b, "recover", dict(key, annuler=True))
            raise
        signature = digest(body)
        self.write(b, "send", dict(key, demande=signature))
        if p["niveau"] == "programme":
            answer = {"task_id": "local-" + p["cle"]}
        else:
            answer = self.native.request("bridget_auto_delegate", body)
        save(self.home / (p["cle"] + ".receipt.json"), answer)
        p = self.admission(b, p, answer, signature)
        if p["niveau"] != "programme":
            return {
                "id": p["id"],
                "etat": "admis",
                "mission": p["mission"],
                "cle": p["cle"],
            }
        return self.local(b, p, body)

    def local(self, b, p, body):
        pid = b["project"]
        if body["cwd"] != str(self.roots[pid]) or body["base"] != git(
            self.roots[pid], "rev-parse", "HEAD"
        ):
            raise ValueError("La base a changé depuis la préparation")
        if body["operation"] == "git":
            output = git(
                self.roots[pid], "status", "--porcelain=v1", "--untracked-files=normal"
            )
        elif body["operation"] == "controle":
            output = self.cli(pid, "check")
            if output.get("valid") is not True:
                raise ValueError("Contrôle de la roadmap incomplet")
        else:
            raise ValueError("Programme non autorisé")
        proof = {
            "base": body["base"],
            "operation": body["operation"],
            "resultat": output,
        }
        result = self.finish(
            b,
            p,
            {
                "task_id": p["mission"],
                "work_state": "result_available",
                "result": proof,
                "total_tokens": 0,
            },
        )
        # Le rapport technique ne qualifie jamais à lui seul le résultat métier.
        return result

    def reconcile(self, b, p):
        key = {"id": p["id"], "cle": p["cle"]}
        if not re.fullmatch("kairn-[a-f0-9]{32}", p["cle"]):
            raise ValueError("Clé locale invalide")
        if p["etat"] == "reserve" and p["aReprendre"] and not p["presence"]:
            return self.write(b, "recover", key)
        if p["etat"] == "envoi":
            file = self.home / (p["cle"] + ".receipt.json")
            if not file.exists():
                return dict(
                    key,
                    etat="issue incertaine, vérifier le reçu natif avant toute reprise",
                )
            p = self.admission(b, p, json.loads(file.read_text()), p["demande"])
        if p["etat"] == "en_cours":
            if p["niveau"] == "programme":
                body = json.loads((self.home / (p["cle"] + ".json")).read_text())
                if digest(body) != p["demande"]:
                    raise ValueError("Demande différente")
                return self.local(b, p, body)
            if self.native is None:
                self.native = Native()
            status = self.native.request(
                "bridget_task_status", {"task_id": p["mission"]}
            )
            return self.finish(b, p, status)
        return dict(key, etat=p["etat"])

    def probe(self):
        self.origin = "probe"
        signals = []
        for pid in self.roots:
            signals.append(self.cli(pid, "probe"))
            for p in self.cli(pid, "auto", "--limit", "1")["prises"]:
                if (
                    p["acteur"] != self.actor
                    or p["niveau"] == "programme"
                    or p["etat"] != "en_cours"
                ):
                    continue
                if self.native is None:
                    self.native = Native()
                state = self.native.request(
                    "bridget_task_status", {"task_id": p["mission"]}
                )
                if state.get("task_id") != p["mission"]:
                    raise ValueError("État étranger à la mission")
                signals.append(
                    [
                        p["mission"],
                        state.get("work_state"),
                        state.get("status"),
                        state.get("round"),
                        state.get("questions"),
                        state.get("error"),
                        state.get("result_bytes"),
                    ]
                )
        return digest(signals)

    def run(self, slots, low, apply, observe, collect=False):
        self.origin = "collect" if collect else "coordinator" if apply else "simulation"
        boards = [self.cli(pid, "auto", "--limit", "100") for pid in self.roots]
        results = []
        if apply or collect:
            for b in boards:
                for p in b["prises"]:
                    if p["acteur"] == self.actor and p["etat"] != "a_verifier":
                        results.append(dict(self.reconcile(b, p), projet=b["project"]))
            if results:
                boards = [self.cli(pid, "auto", "--limit", "100") for pid in self.roots]
        if observe:
            for b in boards:
                if not b["lectureSeule"]:
                    results.append(self.write(b, "observe", {}))
        chosen = None if collect else rank(boards, slots, low)
        if chosen:
            b, p = chosen
            if apply:
                results.append(dict(self.perform(b, p), projet=b["project"]))
            else:
                results.append({"projet": b["project"], "proposition": p})
        if not chosen and not apply and not collect:
            for b in boards:
                first = next(iter(b["propositions"]), {})
                reason = first.get("attente") or (
                    "Capacité occupée"
                    if sum(len(x["prises"]) for x in boards) >= slots
                    else "Quota réduit"
                    if first and low
                    else "Aucun lot disponible"
                )
                results.append(
                    {
                        "projet": b["project"],
                        "attente": reason,
                        "suivant": first.get("id"),
                    }
                )
        compact = []
        for value in results:
            record = value.get("prise") or value.get("retour")
            if not record:
                compact.append(value)
                continue
            compact.append(
                {
                    "projet": value["projet"],
                    **{
                        k: record[k]
                        for k in (
                            "id",
                            "etat",
                            "cle",
                            "mission",
                            "issue",
                            "preuve",
                            "jetons",
                            "controles",
                        )
                        if k in record
                    },
                }
            )
        return {
            "simulation": not (apply or collect),
            "retours": compact,
            "choix": bool(chosen),
        }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", action="append", default=[], metavar="ID=DOSSIER")
    parser.add_argument("--actor", default="coordinateur")
    parser.add_argument("--slots", type=int, default=1)
    parser.add_argument("--quota-low", action="store_true")
    action = parser.add_mutually_exclusive_group()
    for flag in ("apply", "observe", "probe", "diagnostic", "collect"):
        action.add_argument("--" + flag, action="store_true")
    args = parser.parse_args()
    if args.diagnostic:
        print(encoded(Native().request()))
        return
    if not args.project or args.slots < 1 or not args.actor.strip():
        parser.error("Indiquer au moins un projet et une capacité positive")
    roots = {}
    for entry in args.project:
        pid, sep, directory = entry.partition("=")
        if not sep or not pid or not Path(directory).is_absolute() or pid in roots:
            parser.error(
                "Un identifiant unique et un chemin absolu sont requis par projet"
            )
        root = Path(directory).resolve(strict=True)
        if (
            json.loads((root / ".roadmap.json").read_text())["id"] != pid
            or root in roots.values()
        ):
            raise ValueError("Mauvais rattachement au dépôt")
        roots[pid] = root
    os.umask(0o077)
    home = Path.home() / ".local/state/bridget/kairn"
    home.mkdir(parents=True, exist_ok=True)
    cycle = Cycle(roots, args.actor, home)
    with (home / "cycle.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.probe:
            print(cycle.probe())
        else:
            print(
                encoded(
                    cycle.run(
                        args.slots,
                        args.quota_low,
                        args.apply,
                        args.observe,
                        args.collect,
                    )
                )
            )


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
