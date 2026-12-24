#!/usr/bin/env python3
"""Préparation des dépôts distants sur la fédération SSH existante.
Aucun lancement de modèle. Le worker conserve son admission et ses contrôles.
"""
import base64
import concurrent.futures
import contextlib
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time

TIMEOUT = 300
PACK_COMPACT_THRESHOLD = 12
PACK_COMPACT_TIMEOUT = 120
MAX_JSON = 16 * 1024 * 1024
SOURCE_LOCK_WAIT_SECS = 30.0

class Refused(Exception):
    def __init__(self, code, detail=None):
        super().__init__(code)
        self.detail = detail

def require(condition, code):
    if not condition:
        raise Refused(code)

def digest(data):
    return hashlib.sha256(data).hexdigest()

def private_read(path):
    path = Path(path)
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid()
            and stat.S_IMODE(info.st_mode) == 0o600, "project_preparation_private_file")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as stream:
        require(os.fstat(stream.fileno()).st_ino == info.st_ino,
                "project_preparation_file_changed")
        data = stream.read(MAX_JSON + 1)
    require(len(data) <= MAX_JSON, "project_preparation_registry_size")
    return data

def absolute(path):
    value = Path(path)
    require(value.is_absolute() and ".." not in value.parts
            and not any(ord(c) < 32 for c in str(value)), "project_preparation_path")
    return value

def contained(path, root):
    return path == root or root in path.parents

def no_links(path):
    path = absolute(path)
    for item in reversed((path, *path.parents)):
        try:
            require(not item.is_symlink(), "project_preparation_symlink")
        except OSError as exc:
            raise Refused("project_preparation_path") from exc
    return path

def private_dir(path):
    path = no_links(path)
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = path.stat()
    require(info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o700,
            "project_preparation_private_directory")
    return path

@contextlib.contextmanager
def locked(path, wait=0.0):
    fd = os.open(no_links(path), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "a+") as handle:
        # Seule la source attend ; le verrou distant reste non bloquant pour
        # éviter une attente croisée entre deux préparations en sens opposés.
        require(0.0 <= wait <= SOURCE_LOCK_WAIT_SECS, "project_preparation_lock_wait_invalid")
        deadline = time.monotonic() + wait
        while True:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError as exc:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise Refused("project_preparation_source_busy" if wait else "project_preparation_busy") from exc
                time.sleep(min(0.05, remaining))
        yield

def atomic_json(path, value, previous=None):
    path = Path(path)
    data = (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode()
    require(len(data) <= MAX_JSON, "project_preparation_registry_size")
    fd, name = tempfile.mkstemp(prefix=".project-prepare-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as output:
            os.fchmod(output.fileno(), 0o600)
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        if previous is not None:
            require(private_read(path) == previous, "project_preparation_registry_changed")
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)

def git(root, *arguments, check=True, phase="git"):
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
               GIT_TERMINAL_PROMPT="0", GIT_NO_REPLACE_OBJECTS="1",
               GIT_LFS_SKIP_SMUDGE="1")
    timeout_code = {
        "git": "project_preparation_git_timeout",
        "bundle_base": "project_preparation_bundle_base_timeout",
        "bundle_export": "project_preparation_bundle_export_timeout",
        "bundle_verify": "project_preparation_bundle_verify_timeout",
        "bundle_import": "project_preparation_bundle_import_timeout",
    }[phase]
    try:
        result = subprocess.run(
            ["git", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "core.hooksPath=" + os.devnull,
             "-c", "protocol.file.allow=always", "-C", str(root), *arguments],
            env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=TIMEOUT)
    except subprocess.TimeoutExpired:
        raise Refused(timeout_code) from None
    require(len(result.stdout) <= MAX_JSON, "project_preparation_git_output")
    if check:
        require(result.returncode == 0, "project_preparation_git_failed")
    return result

def compact_packfiles_if_needed(root, threshold=PACK_COMPACT_THRESHOLD):
    """Compacte sans perte (`repack -A -d`) si `gc.auto=0` a accumule trop de packs."""
    if threshold < 2:
        threshold = 2
    try:
        common = git(root, "rev-parse", "--git-common-dir", check=False)
        if common.returncode != 0:
            return False
        raw_dir = common.stdout.decode("utf-8", "replace").strip()
        if not raw_dir:
            return False
        git_dir = Path(raw_dir)
        if not git_dir.is_absolute():
            git_dir = (Path(root) / git_dir).resolve()
        pack_dir = git_dir / "objects" / "pack"
        if not pack_dir.is_dir() or pack_dir.is_symlink():
            return False
        packs = [p for p in pack_dir.iterdir() if p.is_file() and p.name.endswith(".pack")]
        if len(packs) < threshold:
            return False
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        env.update(
            GIT_CONFIG_NOSYSTEM="1",
            GIT_CONFIG_GLOBAL=os.devnull,
            GIT_TERMINAL_PROMPT="0",
            GIT_NO_REPLACE_OBJECTS="1",
            GIT_LFS_SKIP_SMUDGE="1",
        )
        res = subprocess.run(
            [
                "git",
                "-c",
                "gc.auto=0",
                "-c",
                "maintenance.auto=false",
                "-c",
                "core.hooksPath=" + os.devnull,
                "-C",
                str(root),
                "repack",
                "-A",
                "-d",
                "-q",
            ],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=PACK_COMPACT_TIMEOUT,
        )
        return res.returncode == 0
    except Exception:
        return False

def machine(registry, request):
    selected = registry.get("machines", {}).get(request["machine_id"], {})
    require(selected.get("enabled") is True
            and all(selected.get(k) == request["authority"].get(k)
                    for k in ("worker_id", "provisioning_revision", "credential_fingerprint")),
            "project_preparation_machine_mismatch")
    return selected

def registry_read(path):
    raw = private_read(path)
    return raw, json.loads(raw)

def mapping_for_origin(mapping, machine_id, origin_host):
    # Même projection que ProjectMapping::for_origin : le placement provisionné
    # reste inchangé ; seule sa lecture depuis la machine cible est adaptée.
    if mapping["source_host"] == origin_host:
        return mapping
    if machine_id != origin_host:
        return None
    local = dict(mapping, source_host=origin_host, source_root=mapping["remote_root"])
    if mapping.get("additional_root"):
        extra = mapping["additional_root"]
        local["additional_root"] = dict(extra, source_root=extra["remote_root"],
                                        source_uid=extra["remote_uid"], source_mode=extra["remote_mode"])
    return local

def mapping_matches(mapping, host, cwd, machine_id=None):
    local = mapping_for_origin(mapping, machine_id, host)
    return local is not None and contained(cwd, absolute(local["source_root"]))

def overlapping(first, second):
    first, second = absolute(first), absolute(second)
    return contained(first, second) or contained(second, first)

def readable_additional_root(mapping):
    """Mêmes règles que le lecteur Rust : un seul écart rendrait tout le registre illisible."""
    extra = mapping["additional_root"]
    return (isinstance(extra, dict)
            and set(extra) == {"source_root", "source_uid", "source_mode", "access",
                               "remote_root", "remote_uid", "remote_mode"}
            and all(type(extra[k]) is int and 0 <= extra[k] <= 0xFFFFFFFF
                    for k in ("source_uid", "source_mode", "remote_uid", "remote_mode"))
            and extra["access"] == "inherit" and extra["remote_mode"] == 0o700
            and extra["source_mode"] <= 0o777 and extra["source_mode"] & 0o700 == 0o700
            and not overlapping(mapping["source_root"], extra["source_root"])
            and not overlapping(mapping["remote_root"], extra["remote_root"]))

def approved_elsewhere(registry, origin_host):
    """Sources additionnelles déjà approuvées pour cet hôte, sur n'importe quelle machine.

    Une machine neuve n'a encore aucune correspondance : elle reprend la même
    source. Seule la source compte ; la destination reste un dossier privé neuf.
    """
    return [m["additional_root"] for selected in registry.get("machines", {}).values()
            if selected.get("enabled") is True
            for m in selected.get("mappings", {}).values()
            if m["source_host"] == origin_host and m.get("additional_root")]

def inherited_source(registry, origin_host):
    """L'unique source approuvée ailleurs et encore conforme sur ce disque, sinon rien.

    Une déclaration périmée ou deux sources possibles ne doivent ni bloquer une
    mission, ni conduire à un choix arbitraire.
    """
    found = []
    for extra in approved_elsewhere(registry, origin_host):
        extra = {k: extra.get(k) for k in ("source_root", "source_uid", "source_mode", "access")}
        try:
            # lstat : un lien ou un fichier mis à la place du dossier ne vaut pas accord.
            info = absolute(extra["source_root"]).lstat()
        except OSError:
            continue
        if (extra not in found and stat.S_ISDIR(info.st_mode) and info.st_uid == extra["source_uid"]
                and stat.S_IMODE(info.st_mode) == extra["source_mode"]):
            found.append(extra)
    return found[0] if len(found) == 1 else None

def repaired_mapping(selected, request, key, mapping):
    """Compléter seulement une autorisation additionnelle déjà approuvée."""
    if mapping.get("additional_root") is not None or mapping["source_host"] != request["origin_host"]:
        return mapping
    requested = request.get("additional_root")
    # Deux racines qui se recouvrent rendraient tout le registre illisible.
    if not requested or overlapping(mapping["source_root"], requested["source_root"]):
        return mapping
    fields = ("source_root", "source_uid", "source_mode", "access")
    allowed = {json.dumps(m["additional_root"], sort_keys=True) for m in selected.get("mappings", {}).values()
               if m["source_host"] == mapping["source_host"] and m.get("additional_root")
               and all(m["additional_root"].get(k) == requested.get(k) for k in fields)}
    if not allowed:
        return mapping
    # Plusieurs destinations possibles : ne pas choisir, et ne pas refuser un projet
    # qui fonctionne sans cette déclaration.
    candidates = [json.loads(value) for value in sorted(allowed)]
    if len({(e["remote_root"], e["remote_uid"], e["remote_mode"]) for e in candidates}) != 1:
        return mapping
    revision = mapping.get("mapping_revision")
    require(type(revision) is int and revision > 0, "project_preparation_mapping_changed")
    # Reprendre exactement une destination déjà approuvée sur cette machine,
    # sans créer une racine ni élargir un chemin à partir du nom du projet.
    extra = dict(candidates[0])
    if overlapping(mapping["remote_root"], extra["remote_root"]):
        return mapping
    return dict(mapping, additional_root=extra, mapping_revision=revision + 1)


def is_additional_root_repair(previous, mapping):
    return (previous is not None and previous.get("additional_root") is None
            and isinstance(mapping.get("additional_root"), dict)
            and type(previous.get("mapping_revision")) is int
            and mapping.get("mapping_revision") == previous["mapping_revision"] + 1
            and mapping == dict(previous, additional_root=mapping["additional_root"],
                                mapping_revision=mapping["mapping_revision"]))


# O(M+P) attendu : mappings/préférences bornés à64, aucune I/O dans le choix.
def select_mapping(selected, request, registry=None):
    mappings = selected.get("mappings", {})
    requested = request.get("project_id")
    source = absolute(request["source_root"])
    cwd = absolute(request["cwd"])
    if requested:
        require(requested in mappings, "project_mapping_unknown")
        found = [(requested, mappings[requested])]
    else:
        found = [(key, value) for key, value in mappings.items()
                 if mapping_matches(value, request["origin_host"], cwd, request["machine_id"])]
    if not requested and len(found) > 1:
        preferred = set()
        section = (registry or {}).get("project_preferences")
        if section is not None:
            code = "project_mapping_preference_invalid"
            require(isinstance(section, dict) and set(section) == {"version", "machines"}
                    and type(section["version"]) is int and section["version"] == 1
                    and isinstance(section["machines"], dict)
                    and len(section["machines"]) <= 16, code)
            preferred = section["machines"].get(request["machine_id"], [])
            require(isinstance(preferred, list) and len(preferred) <= 64
                    and all(isinstance(key, str) and key in mappings for key in preferred), code)
            unique = set(preferred)
            require(len(unique) == len(preferred), code)
            preferred = unique
        choices = [(key, value) for key, value in found if key in preferred]
        require(len(choices) == 1, "project_mapping_ambiguous")
        chosen = mapping_for_origin(choices[0][1], request["machine_id"], request["origin_host"])
        require(all(all(mapping_for_origin(value, request["machine_id"], request["origin_host"]).get(field)
                        == chosen.get(field) for field in
                        ("source_host", "source_root", "additional_root"))
                    for _, value in found), "project_mapping_ambiguous")
        found = choices
    require(len(found) <= 1, "project_mapping_ambiguous")
    if found:
        key, value = found[0]
        require(mapping_matches(value, request["origin_host"], cwd, request["machine_id"]),
                "project_mapping_mismatch")
        return key, repaired_mapping(selected, request, key, value)
    identity = digest((request["origin_host"] + "\0" + str(source)).encode())
    key = "auto-" + identity[:32]
    base = Path.home() / ".local/share/bridget-projects" / key
    mapping = dict(source_host=request["origin_host"], source_root=str(source),
                   remote_root=str(base / "repository"),
                   expected_git_identity=str(base / "mirror.git"), mapping_revision=1)
    extra = request.get("additional_root")
    # Deux racines qui se recouvrent rendraient tout le registre illisible.
    if extra and not overlapping(source, extra["source_root"]):
        mapping["additional_root"] = dict(extra, remote_root=str(base / "attachments"),
                                          remote_uid=os.geteuid(), remote_mode=0o700)
    return key, mapping

def commit_present(root, commit):
    return git(root, "cat-file", "-e", commit + "^{commit}", check=False).returncode == 0

def git_common_dir(root):
    value = git(root, "rev-parse", "--path-format=absolute", "--git-common-dir").stdout.decode().strip()
    return no_links(absolute(value)).resolve()

def linked_checkout_target(mapping, request):
    relative = request.get("linked_checkout")
    if relative is None:
        return None
    source = absolute(request.get("checkout_root", request["source_root"]))
    require(contained(source, absolute(request["source_root"]))
            and contained(absolute(request["cwd"]), source),
            "project_preparation_git_identity_mismatch")
    mapped = absolute(mapping["source_root"])
    require(contained(source, mapped) and source != mapped and request.get("commit"),
            "project_preparation_git_identity_mismatch")
    expected = source.relative_to(mapped)
    require(str(expected) == relative and ".git" not in expected.parts,
            "project_preparation_git_identity_mismatch")
    return no_links(absolute(mapping["remote_root"]) / expected)

def check_linked_checkout(root, target):
    top = git(target, "rev-parse", "--show-toplevel", check=False)
    require(top.returncode == 0 and Path(top.stdout.decode().strip()) == target
            and git_common_dir(target) == git_common_dir(root),
            "project_preparation_destination_occupied")

def prepare_linked_checkout(root, mapping, request, registry_path):
    target = linked_checkout_target(mapping, request)
    if target is None:
        return
    identity = dict(source_host=mapping["source_host"],
                    source_root=request.get("checkout_root", request["source_root"]),
                    target=str(target), common_dir=str(git_common_dir(root)))
    receipts = private_dir(Path(registry_path).parent / "linked-checkouts")
    receipt = receipts / (digest(json.dumps(identity, sort_keys=True).encode()) + ".json")
    previous = private_read(receipt) if receipt.exists() else None
    if previous is not None:
        saved = json.loads(previous)
        require(saved.get("identity") == identity, "project_preparation_mapping_changed")
        require(saved.get("ready") is True, "project_preparation_checkout_incomplete")
    if target.exists():
        check_linked_checkout(root, target)
        if previous is None:
            # Sans recu de creation, des fichiers suivis manquants peuvent
            # venir d'une extraction interrompue. Conserver puis refuser.
            status = git(target, "status", "--porcelain=v1", "--untracked-files=no")
            require(not status.stdout.strip(), "project_preparation_checkout_incomplete")
        # Le worker reste responsable du HEAD : sonde puis FF propre/inactif,
        # ou refus. Le helper ne deplace jamais un checkout existant.
    else:
        atomic_json(receipt, dict(identity=identity, ready=False), previous)
        previous = private_read(receipt)
        target.parent.mkdir(parents=True, exist_ok=True)
        no_links(target.parent)
        try:
            git(root, "worktree", "add", "--detach", str(target), request["commit"])
        except (Refused, OSError) as error:
            if str(error).endswith("_timeout"):
                raise
            try:
                if not os.path.lexists(target):
                    listed = git(root, "worktree", "list", "--porcelain", "-z", check=False)
                    entry = b"worktree " + os.fsencode(target)
                    if listed.returncode == 0 and entry not in listed.stdout.split(b"\0"):
                        require(private_read(receipt) == previous, "project_preparation_registry_changed")
                        receipt.unlink()
            except (Refused, OSError, subprocess.TimeoutExpired):
                pass
            raise
        check_linked_checkout(root, target)
    atomic_json(receipt, dict(identity=identity, ready=True), previous)

def first_view_prepares_project(objects_only, local_key, selected, request):
    """Vrai pour la première vue d'un projet sans mapping géré."""
    # Un worker distinct peut partager l'hôte du maître. L'identité de la
    # destination est alors celle du registre sélectionné, pas seulement son
    # nom d'hôte. Refuser ce cas laisse la vue neuve bloquée sur
    # project_mapping_unknown avant toute préparation native.
    return objects_only and local_key not in selected.get("mappings", {})

def remote_inspect(request, registry_path):
    require(type(request.get("objects_only", False)) is bool,
            "project_preparation_operation")
    objects_only = request.get("objects_only", False)
    require(not objects_only or (request.get("commit") is not None
            and request.get("linked_checkout") is None),
            "project_preparation_operation")
    commit = request.get("commit")
    if commit is not None:
        require(isinstance(commit, str) and re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", commit),
                "expected_base_commit_invalid")
    _, registry = registry_read(registry_path)
    selected = machine(registry, request)
    key, mapping = select_mapping(selected, request, registry)
    require(not objects_only or key in selected.get("mappings", {}),
            "project_mapping_unknown")
    proposed = request.get("mapping")
    if proposed is not None:
        require(proposed == mapping and request.get("resolved_project_id") == key,
                "project_preparation_mapping_changed")
    root = no_links(mapping["remote_root"])
    require(not objects_only or root.is_dir(),
            "project_preparation_destination_missing")
    target = linked_checkout_target(mapping, request)
    if target is not None and target.exists():
        check_linked_checkout(root, target)
    if root.exists():
        require(root.is_dir(), "project_preparation_destination_occupied")
        if request.get("commit"):
            origin = git(root, "config", "--local", "--no-includes",
                         "--get", "remote.origin.url", check=False)
            # Un dépôt sans adresse distante est reconnu par son propre chemin.
            # Un autre code que 0 ou 1 ne prouve pas un dépôt lisible.
            require(origin.returncode in (0, 1) and Path(mapping["expected_git_identity"]) == root
                    or origin.returncode == 0
                    and origin.stdout.decode().strip() == mapping["expected_git_identity"],
                    "project_preparation_destination_occupied")
        missing = bool(request.get("commit") and not commit_present(root, request["commit"]))
        have = git(root, "rev-parse", "HEAD", check=False).stdout.decode().strip() if missing else None
        # Base la plus proche connue de la cible parmi l'historique annoncé par la
        # source : sinon un HEAD ancien de la cible imposait un paquet de plusieurs
        # semaines, trop long à transférer (project_preparation_ssh_prepare_timeout).
        if missing:
            for candidate in request.get("have_candidates") or []:
                if (isinstance(candidate, str) and re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", candidate)
                        and commit_present(root, candidate)):
                    have = candidate
                    break
        base = request.get("bundle_base")
        if base is not None:
            require(isinstance(base, str) and re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", base),
                    "project_preparation_bundle_base_invalid")
            require(commit_present(root, base), "project_preparation_bundle_base_missing")
            have = base if missing else None
        return dict(project_id=key, mapping=mapping, needs_bundle=missing, have_commit=have)
    require(request.get("bundle_base") is None, "project_preparation_bundle_base_missing")
    require(request.get("commit") is not None, "project_preparation_git_required")
    return dict(project_id=key, mapping=mapping, needs_bundle=True, have_commit=None)

def publish_mapping(registry_path, request, key, mapping):
    raw, registry = registry_read(registry_path)
    selected = machine(registry, request)
    mappings = selected.setdefault("mappings", {})
    previous = mappings.get(key)
    repair = is_additional_root_repair(previous, mapping)
    require(previous is None or previous == mapping or repair, "project_preparation_mapping_changed")
    if repair:
        fields = ("source_root", "source_uid", "source_mode", "access", "remote_root", "remote_uid", "remote_mode")
        extra = mapping["additional_root"]
        require(any(m.get("additional_root") and m["source_host"] == mapping["source_host"]
                    and all(m["additional_root"].get(k) == extra.get(k) for k in fields)
                    for m in mappings.values()), "project_preparation_additional_root_changed")
        backup = Path(registry_path).with_name(Path(registry_path).name + ".avant-244-" + digest(raw)[:16])
        if backup.exists():
            require(private_read(backup) == raw, "project_preparation_registry_changed")
        else:
            fd = os.open(backup, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
            with os.fdopen(fd, "wb") as out:
                out.write(raw)
                out.flush()
                os.fsync(out.fileno())
    if previous is None or repair:
        require(not mapping.get("additional_root") or readable_additional_root(mapping),
                "project_preparation_additional_root_changed")
        mappings[key] = mapping
        atomic_json(registry_path, registry, raw)

def publish_prepared(request):
    """Publication locale du reçu d'origine, jamais un nouveau placement."""
    path = absolute(request["registry"])
    with locked(path.parent / "project-preparation.lock", wait=SOURCE_LOCK_WAIT_SECS):
        _, registry = registry_read(path)
        selected = machine(registry, request)
        mapping, key = request["mapping"], request["project_id"]
        previous = selected.get("mappings", {}).get(key)
        require(mapping_matches(mapping, request["origin_host"], absolute(request["cwd"]), request["machine_id"]),
                "project_mapping_mismatch")
        if previous is None:
            # Le helper d'origine a vérifié le dépôt commun des worktrees.
            # Le parent peut être un worktree dans cette racine ; ses droits
            # restent bornés par son propre cwd lors de l'admission.
            require(contained(absolute(request["source_root"]), absolute(mapping["source_root"])),
                    "project_mapping_mismatch")
            extra = mapping.get("additional_root")
            # La destination privée change avec le projet ; l'autorisation
            # existante porte sur la source, son propriétaire et son accès.
            source_fields = ("source_root", "source_uid", "source_mode", "access")
            require(extra is None or any(all(known.get(k) == extra.get(k) for k in source_fields)
                    for known in approved_elsewhere(registry, mapping["source_host"])),
                    "project_preparation_additional_root_changed")
        publish_mapping(path, request, key, mapping)
        return dict(project_id=key, mapping=mapping)

def remote_receive(request, registry_path, bundle_stream):
    with locked(Path(registry_path).parent / "project-preparation.lock"):
        result = remote_inspect(request, registry_path)
        mapping = result["mapping"]
        root = no_links(mapping["remote_root"])
        commit = request.get("commit")
        if result["needs_bundle"]:
            with tempfile.TemporaryDirectory(prefix="bridget-project-") as temp:
                bundle = Path(temp) / "source.bundle"
                with bundle.open("wb") as target:
                    shutil.copyfileobj(bundle_stream, target, length=1024 * 1024)
                require(bundle.stat().st_size > 0, "project_preparation_bundle_missing")
                if root.exists():
                    git(root, "bundle", "verify", str(bundle), phase="bundle_verify")
                    git(root, "fetch", "--no-tags", "--no-write-fetch-head",
                        "--no-recurse-submodules", str(bundle), "refs/heads/source", phase="bundle_import")
                    compact_packfiles_if_needed(root)
                else:
                    # Une disparition après inspect ne convertit jamais une lecture
                    # en création de dépôt ou de checkout.
                    require(not request.get("objects_only", False),
                            "project_preparation_destination_missing")
                    base = no_links(root.parent)
                    # Les nouvelles destinations sont dans le seul espace géré.
                    managed = Path.home() / ".local/share/bridget-projects" / result["project_id"]
                    require(base == managed, "project_preparation_destination_missing")
                    private_dir(base)
                    marker = base / "source.json"
                    expected = {k: mapping[k] for k in
                                ("source_host", "source_root", "remote_root", "expected_git_identity")}
                    if marker.exists():
                        require(json.loads(private_read(marker)) == expected,
                                "project_preparation_destination_occupied")
                    else:
                        require(not any(base.iterdir()), "project_preparation_destination_occupied")
                        atomic_json(marker, expected)
                    mirror = no_links(mapping["expected_git_identity"])
                    if not mirror.exists():
                        git(base, "clone", "--bare", str(bundle), str(mirror), phase="bundle_import")
                    else:
                        git(mirror, "fetch", "--no-tags", str(bundle), "refs/heads/source", phase="bundle_import")
                        compact_packfiles_if_needed(mirror)
                    require(commit_present(mirror, commit), "project_preparation_commit_missing")
                    # Clone dans un dossier temporaire puis publication. Aucune suppression
                    # d'un checkout étranger ou réinitialisation d'un checkout existant.
                    with tempfile.TemporaryDirectory(prefix=".checkout-", dir=base) as stage:
                        checkout = Path(stage) / "repository"
                        git(base, "clone", "--no-checkout", str(mirror), str(checkout), phase="bundle_import")
                        git(checkout, "checkout", "--detach", commit, phase="bundle_import")
                        require(not root.exists(), "project_preparation_destination_occupied")
                        os.rename(checkout, root)
                require(commit_present(root, commit), "project_preparation_commit_missing")
        if not request.get("objects_only", False):
            prepare_linked_checkout(root, mapping, request, registry_path)
        if mapping.get("additional_root") and not request.get("objects_only", False):
            extra = mapping["additional_root"]
            private_dir(extra["remote_root"])
        publish_mapping(registry_path, request, result["project_id"], mapping)
        result["needs_bundle"] = False
        result["have_commit"] = None
        return result

def installed_links(namespace):
    home = Path.home()
    base = home / ".local/share/bridget-federation"
    if not base.is_dir():
        return []
    links = []
    for directory in sorted(base.iterdir()):
        try:
            private_dir(directory)
            raw = private_read(directory / "config")
            values = dict(line.split("=", 1) for line in raw.decode().splitlines())
            receipt = dict(line.split("=", 1) for line in
                           private_read(directory / "receipt").decode().splitlines())
            require(values["version"] == "1" and values["root"] == str(namespace),
                    "project_preparation_link_namespace")
            require(receipt["config"] == str(directory / "config")
                    and receipt["config_sha256"] == digest(raw),
                    "project_preparation_link_changed")
            for name in ("runner", "service"):
                target = no_links(receipt[name])
                require(target.is_file() and target.stat().st_uid == os.geteuid()
                        and digest(target.read_bytes()) == receipt[name + "_sha256"],
                        "project_preparation_link_changed")
            require(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9.-]*", values["host"])
                    and re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_-]*", values["user"])
                    and 1 <= int(values["port"]) <= 65535,
                    "project_preparation_link_invalid")
            for name in ("identity", "known_hosts", "remote_root"):
                absolute(values[name])
            links.append(values)
        except (OSError, ValueError, KeyError, Refused):
            continue
    return links

def ssh_stderr_signature(exit_code, stderr):
    # Étiquettes fermées seulement. Ni sortie libre, ni clé, ni hôte dans le reçu.
    # Même 255 et stderr peuvent venir du distant. On conserve une signature
    # textuelle, jamais la preuve de sa provenance ni la cause du refus.
    # Un texte inconnu reste explicitement inconnu.
    if exit_code != 255:
        return "unobserved"
    if not stderr:
        return "stderr_empty"
    known = ((b"Host key verification failed", "host_key_verification_failed"),
             (b"Permission denied (", "permission_denied"),
             (b"Connection refused", "connection_refused"),
             (b"Connection timed out", "connection_timed_out"),
             (b"Operation timed out", "connection_timed_out"),
             (b"Could not resolve hostname", "name_resolution_failed"),
             (b"No route to host", "network_unreachable"),
             (b"Network is unreachable", "network_unreachable"),
             (b"mux_client_request_session: session request failed", "channel_open_failed"),
             (b"open failed: administratively prohibited", "channel_open_failed"),
             (b"Connection closed by ", "connection_closed"),
             (b"Connection reset by peer", "connection_reset"),
             (b"kex_exchange_identification: Connection closed", "connection_closed"),
             (b"kex_exchange_identification: read: Connection reset", "connection_reset"))
    sample = stderr[:65536]
    observed = {cause for text, cause in known if text in sample}
    if re.search(rb"(?m)^ssh: connect to host [^ \r\n]+ port [0-9]+: Bad file descriptor\r?$", sample):
        observed.add("connect_bad_descriptor")
    return observed.pop() if len(observed) == 1 else "unobserved"

def ssh(link, request, operation, bundle=None):
    encoded = base64.b64encode(json.dumps(dict(request, operation=operation,
        registry=str(Path(link["remote_root"]) / "agents.json"))).encode()).decode()
    code = base64.b64encode(Path(__file__).read_bytes()).decode()
    remote = "python3 -c 'import base64;exec(base64.b64decode(\"" + code + "\"))' --receive " + encoded
    # Seule la cible attestée par inspect bénéficie d'une seconde tentative
    # d'ouverture TCP. Une seule invocation SSH, même avec un paquet Git :
    # une sortie 255 après le début de la commande ne permet aucun rejeu.
    connect = ["-o", "ConnectionAttempts=2"] if operation == "prepare" else []
    command = ["ssh", "-T", *connect, "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
               "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=10",
               "-o", "ServerAliveCountMax=3", "-o", "IdentitiesOnly=yes",
               "-o", "UserKnownHostsFile=" + link["known_hosts"],
               "-i", link["identity"], "-p", link["port"],
               link["user"] + "@" + link["host"], remote]
    with (open(bundle, "rb") if bundle else open(os.devnull, "rb")) as stream:
        try:
            answer = subprocess.run(command, stdin=stream, stdout=subprocess.PIPE,
                                    stderr=subprocess.PIPE, timeout=TIMEOUT)
        except subprocess.TimeoutExpired:
            code = {"inspect": "project_preparation_ssh_inspect_timeout",
                    "prepare": "project_preparation_ssh_prepare_timeout"}[operation]
            raise Refused(code) from None
    if answer.returncode != 0:
        raise Refused("project_preparation_process_failed",
                      dict(operation=operation, exit_code=answer.returncode,
                           stderr_signature=ssh_stderr_signature(answer.returncode, answer.stderr)))
    require(len(answer.stdout) <= MAX_JSON, "project_preparation_output_limit")
    result = json.loads(answer.stdout)
    require(result.get("ok") is True, result.get("error", "project_preparation_remote_failed"))
    return result["result"]

def have_candidates(source, commit):
    """Commits de l'historique (premier parent) de `commit`, du plus récent au plus
    ancien : 64 récents puis des sauts doublés jusqu'à ~8 000. O(80) au plus."""
    if not commit:
        return []
    recent = git(source, "rev-list", "--first-parent", "--max-count=64", commit, check=False)
    found = recent.stdout.decode().split() if recent.returncode == 0 else []
    step = 128
    while step <= 8192:
        far = git(source, "rev-parse", "--verify", "--quiet", f"{commit}~{step}", check=False)
        if far.returncode != 0:
            break
        found.append(far.stdout.decode().strip())
        step *= 2
    return [c for c in found if re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", c)][:80]


def export_bundle(source, commit, destination, have_commit=None):
    # Référence dans un dépôt temporaire : le dépôt parent reste en lecture seule.
    object_path = git(source, "rev-parse", "--path-format=absolute", "--git-path", "objects").stdout.decode().strip()
    absolute(object_path)
    scratch = destination.parent / "export.git"
    git(destination.parent, "init", "--bare", str(scratch))
    (scratch / "objects/info/alternates").write_text(object_path + "\n")
    git(scratch, "update-ref", "refs/heads/source", commit)
    exclude = []
    if have_commit and re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", have_commit) and commit_present(source, have_commit):
        if git(source, "merge-base", "--is-ancestor", have_commit, commit, check=False).returncode == 0:
            exclude = ["^" + have_commit]
    git(scratch, "bundle", "create", str(destination), "refs/heads/source", *exclude, phase="bundle_export")

def prepare(request):
    require(type(request.get("objects_only", False)) is bool,
            "project_preparation_operation")
    objects_only = request.get("objects_only", False)
    require(not objects_only or request.get("commit") is not None,
            "expected_base_commit_required")
    registry_path = absolute(request["registry"])
    source = absolute(request["source_root"])
    cwd = absolute(request["cwd"])
    commit = request.get("commit")
    local_directory = commit is None and request["machine_id"] == request["origin_host"]
    require(contained(cwd, source) and (local_directory
            or (source.resolve() == source and cwd.resolve() == cwd)),
            "cwd_outside_parent_project")
    if local_directory:
        require(source.resolve().is_dir() and cwd.resolve().is_dir()
                and contained(cwd.resolve(), source.resolve()), "cwd_outside_parent_project")
    if commit:
        require(re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", commit) is not None,
                "expected_base_commit_invalid")
        top = Path(git(cwd, "rev-parse", "--show-toplevel").stdout.decode().strip())
        require(top == source or (contained(top, source)
                and no_links(top / ".git").is_file()
                and git_common_dir(top) == git_common_dir(source)),
                "project_preparation_git_root_outside_parent")
        source = top
        require(commit_present(source, commit), "expected_base_commit_mismatch")
    with locked(registry_path.parent / "project-preparation.lock", wait=SOURCE_LOCK_WAIT_SECS):
        _, registry = registry_read(registry_path)
        selected = registry.get("machines", {}).get(request["machine_id"], {})
        require(selected.get("enabled") is True, "machine_disabled")
        request["authority"] = {key: selected[key] for key in
                               ("worker_id", "provisioning_revision", "credential_fingerprint")}
        # La source additionnelle provient uniquement des correspondances déjà
        # approuvées pour cet hôte. Ses contenus ne sont pas transférés.
        extras = {json.dumps(m["additional_root"], sort_keys=True) for m in
                  (mapping_for_origin(value, request["machine_id"], request["origin_host"])
                   for value in selected.get("mappings", {}).values())
                  if m is not None and m.get("additional_root")}
        if not extras and request["machine_id"] != request["origin_host"]:
            inherited = inherited_source(registry, request["origin_host"])
            if inherited:
                request["additional_root"] = inherited
        if extras:
            roots = {tuple(json.loads(e).get(k) for k in ("source_root", "source_uid", "source_mode", "access"))
                     for e in extras}
            if len(roots) == 1:
                extra = json.loads(next(iter(extras)))
                info = absolute(extra["source_root"]).stat()
                require(info.st_uid == extra["source_uid"]
                        and stat.S_IMODE(info.st_mode) == extra["source_mode"],
                        "project_preparation_additional_root_changed")
                request["additional_root"] = {k: extra[k] for k in
                                              ("source_root", "source_uid", "source_mode", "access")}
        # Résoudre côté source avant de contacter la destination. Une ancienne
        # correspondance divergente ne peut pas créer un second projet.
        local_key, local_mapping = select_mapping(selected, request, registry)
        if first_view_prepares_project(objects_only, local_key, selected, request):
            # Première vue d'un projet neuf vers une autre machine : préparer le
            # dépôt géré comme pour un worktree, dans les mêmes droits du parent.
            # La vue se crée ensuite sur ce dépôt ; un projet connu reste en lecture.
            objects_only = False
            request["objects_only"] = False
        require(not objects_only or local_key in selected.get("mappings", {}),
                "project_mapping_unknown")
        request.pop("linked_checkout", None)
        request.pop("bundle_base", None)
        request.pop("checkout_root", None)
        if commit:
            request["checkout_root"] = str(source)
        mapped_source = absolute(mapping_for_origin(local_mapping, request["machine_id"],
                                                   request["origin_host"])["source_root"])
        if commit and source != mapped_source:
            # Comme T3, l'identite du depot est son repertoire Git commun.
            # Le chemin lexical seul confond un worktree lie et un autre depot.
            require(contained(source, mapped_source)
                    and no_links(source / ".git").is_file()
                    and git_common_dir(source) == git_common_dir(mapped_source),
                    "project_preparation_git_identity_mismatch")
            if not objects_only:
                request["linked_checkout"] = str(source.relative_to(mapped_source))
        if local_key in selected.get("mappings", {}):
            request["project_id"] = local_key
        if commit is None and request["machine_id"] == request["origin_host"]:
            # Dossier local déjà autorisé par le port d'origine. Aucun dépôt,
            # copie ou tunnel vers soi-même ; ne pas modifier un mapping existant.
            target_registry = remote_registry(request)
            target_lock = target_registry.parent / "project-preparation.lock"
            own_lock = registry_path.parent / "project-preparation.lock"
            with (contextlib.nullcontext() if target_lock == own_lock else locked(target_lock)):
                _, native = registry_read(target_registry)
                native_machine = machine(native, request)
                key, mapping = select_mapping(native_machine, request, native)
                if key not in native_machine.get("mappings", {}):
                    physical = source.resolve()
                    home = Path.home().resolve()
                    protected = [target_registry.parent.resolve(), registry_path.parent.resolve(),
                                 home / ".cache/bridget-core", home / ".local/share/bridget-federation"]
                    require(physical != Path("/") and physical != home and not any(
                        contained(physical, root) or contained(root, physical) for root in protected),
                        "project_preparation_path_protected")
                    mapping = dict(mapping, remote_root=str(source.resolve()),
                                   expected_git_identity="local-directory:" + digest(
                                       (request["origin_host"] + "\0" + str(source)).encode()))
                publish_mapping(target_registry, request, key, mapping)
                result = remote_inspect(dict(request, project_id=key), target_registry)
                require(not result["needs_bundle"], "project_preparation_destination_missing")
            publish_mapping(registry_path, request, key, mapping)
            return result
        if commit is not None and request["machine_id"] == request["origin_host"]:
            # Même machine attestée avec commit Git : réutiliser le registre du
            # worker natif sans tunnel SSH vers soi-même. Pour un dépôt neuf,
            # rattacher directement le dépôt local vérifié (avec remote.origin.url).
            target_registry = remote_registry(request)
            target_lock = target_registry.parent / "project-preparation.lock"
            own_lock = registry_path.parent / "project-preparation.lock"
            with (contextlib.nullcontext() if target_lock == own_lock else locked(target_lock)):
                _, native = registry_read(target_registry)
                native_machine = machine(native, request)
                key, mapping = select_mapping(native_machine, request, native)
                if key not in native_machine.get("mappings", {}):
                    # Depuis un dossier de travail secondaire, rattacher le dépôt
                    # principal : le dossier secondaire sera supprimé un jour.
                    project = absolute(mapping["source_root"])
                    physical = project.resolve()
                    home = Path.home().resolve()
                    protected = [target_registry.parent.resolve(), registry_path.parent.resolve(),
                                 home / ".cache/bridget-core", home / ".local/share/bridget-federation"]
                    require(physical != Path("/") and physical != home and not any(
                        contained(physical, root) or contained(root, physical) for root in protected),
                        "project_preparation_path_protected")
                    origin = git(project, "config", "--local", "--no-includes",
                                 "--get", "remote.origin.url", check=False)
                    # git rend 1 quand la clé est absente : le dépôt reste sur ce poste
                    # et son chemin suffit à le reconnaître.
                    require(origin.returncode in (0, 1), "project_preparation_git_failed")
                    origin_url = (origin.stdout.decode().strip() if origin.returncode == 0
                                  else str(project))
                    # Le worker borne une identité à 256 octets.
                    require(origin.returncode == 0 or len(os.fsencode(origin_url)) <= 256,
                            "project_preparation_git_remote_missing")
                    require(bool(origin_url) and len(origin_url) <= 2048
                            and not any(ord(c) < 32 for c in origin_url),
                            "project_preparation_git_remote_missing")
                    mapping = dict(mapping, remote_root=str(project),
                                   expected_git_identity=origin_url)
                    publish_mapping(target_registry, request, key, mapping)
                result = remote_inspect(dict(request, project_id=key), target_registry)
                if result["needs_bundle"]:
                    root = no_links(result["mapping"]["remote_root"])
                    require(root.is_dir(), "project_preparation_destination_missing")
                    git(root, "fetch", "--no-tags", "--no-write-fetch-head",
                        "--no-recurse-submodules", str(source), commit, phase="bundle_import")
                    compact_packfiles_if_needed(root)
                    require(commit_present(root, commit), "project_preparation_commit_missing")
                    result = remote_inspect(dict(request, project_id=key), target_registry)
                require(not result["needs_bundle"], "project_preparation_commit_missing")
            publish_mapping(registry_path, request, result["project_id"], result["mapping"])
            return result
        links = installed_links(registry_path.parent)
    # Hors du verrou global de registre pendant le réseau SSH : plusieurs
    # machines cibles d'une même demande se préparent en parallèle, avec un
    # verrou par cible et une reprise du verrou global avant toute publication.
    target_lock = registry_path.parent / (
        "project-preparation-target-" + digest(request["machine_id"].encode())[:16] + ".lock"
    )
    candidates = have_candidates(source, commit)
    if candidates:
        request = dict(request, have_candidates=candidates)
    with locked(target_lock, wait=SOURCE_LOCK_WAIT_SECS):
        matches = []
        first_transport_failure = None

        def inspect_link(candidate_link):
            try:
                return ("ok", candidate_link, ssh(candidate_link, request, "inspect"))
            except Refused as error:
                return ("refused", candidate_link, error)

        if len(links) <= 1:
            outcomes = [inspect_link(link) for link in links]
        else:
            with concurrent.futures.ThreadPoolExecutor(max_workers=min(8, len(links))) as pool:
                outcomes = list(pool.map(inspect_link, links))
        for kind, link, payload in outcomes:
            if kind == "ok":
                matches.append((link, payload))
                continue
            error = payload
            if str(error) == "project_preparation_machine_mismatch":
                continue
            if str(error) in (
                "project_preparation_process_failed",
                "project_preparation_ssh_inspect_timeout",
                "project_preparation_registry_missing",
                "project_preparation_remote_failed",
            ):
                # Une autre liaison (hors ligne, autre utilisateur ou sans registre
                # pour cette cible) ne prouve pas l'indisponibilité de la cible.
                # Seul un inspect attesté autorise sa préparation ; en l'absence de
                # cible attestée, ce refus reste restitué tel quel.
                if first_transport_failure is None:
                    first_transport_failure = error
                continue
            raise error
        if not matches and first_transport_failure is not None:
            raise first_transport_failure
        require(len(matches) == 1, "project_preparation_link_unavailable")
        link, result = matches[0]
        # Le maître et le worker doivent déjà partager toute correspondance explicite.
        local = selected.get("mappings", {}).get(result["project_id"])
        require(local is None or local == result["mapping"]
                or is_additional_root_repair(local, result["mapping"]),
                "project_preparation_mapping_changed")
        request.update(mapping=result["mapping"], resolved_project_id=result["project_id"])
        have = result.get("have_commit")
        if result["needs_bundle"] and have and re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", have) and commit_present(source, have):
            common = git(source, "merge-base", have, commit, check=False, phase="bundle_base")
            require(common.returncode in (0, 1), "project_preparation_git_failed")
            base = common.stdout.decode().strip()
            if common.returncode == 0 and base != have:
                require(re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", base),
                        "project_preparation_bundle_base_invalid")
                request["bundle_base"] = base
                confirmed = ssh(link, request, "inspect")
                require(confirmed["mapping"] == result["mapping"]
                        and confirmed["project_id"] == result["project_id"],
                        "project_preparation_mapping_changed")
                require(not confirmed["needs_bundle"] or confirmed.get("have_commit") == base,
                        "project_preparation_bundle_base_missing")
                result = confirmed
        if result["needs_bundle"]:
            require(commit is not None, "project_preparation_git_required")
            with tempfile.TemporaryDirectory(prefix="bridget-export-") as directory:
                bundle = Path(directory) / "source.bundle"
                export_bundle(source, commit, bundle, result.get("have_commit"))
                result = ssh(link, request, "prepare", bundle)
        elif not (objects_only and local == result["mapping"] and request.get("linked_checkout") is None):
            # En lecture seule (CommitView) déjà synchronisée avec mapping identique,
            # remote_inspect vient déjà d'attester le dépôt et le commit sur la cible.
            result = ssh(link, request, "prepare")
        with locked(registry_path.parent / "project-preparation.lock", wait=SOURCE_LOCK_WAIT_SECS):
            publish_mapping(registry_path, request, result["project_id"], result["mapping"])
        return result

def remote_registry(request):
    expected = absolute(request["registry"])
    # Ce fait est ajouté par le worker d'origine à partir de son propre
    # registre, jamais par les paramètres publics de l'admission.
    require(type(request.get("origin_worker_registry", False)) is bool,
            "project_preparation_operation")
    if request.get("origin_worker_registry", False):
        require(request["machine_id"] == request["origin_host"]
                and (request.get("commit") is None
                     or re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}",
                                     request["commit"]) is not None),
                "project_preparation_operation")
        _, config = registry_read(expected)
        machine(config, request)
        return expected
    # Le namespace du tunnel et le registre du worker peuvent être distincts.
    # Lire le lancement du worker local, sans identité fournie par un agent.
    found = set()
    other_worker_seen = False
    proc = Path("/proc")
    if proc.is_dir():
        for process in proc.iterdir():
            if not process.name.isdigit():
                continue
            try:
                if process.stat().st_uid != os.geteuid():
                    continue
                argv = (process / "cmdline").read_bytes().decode().split("\0")
                if len(argv) < 3 or Path(argv[0]).name != "bridget" or argv[1] != "worker":
                    continue
                options = dict(zip(argv[2::2], argv[3::2]))
                if options.get("--machine-id") != request["machine_id"] or options.get("--worker-id") != request["authority"]["worker_id"]:
                    if options.get("--machine-id"):
                        other_worker_seen = True
                    continue
                candidate = absolute(options["--registry-file"])
                _, config = registry_read(candidate)
                machine(config, request)
                found.add(candidate)
            except (OSError, ValueError, KeyError, Refused):
                continue
    require(len(found) <= 1, "project_preparation_registry_ambiguous")
    if found:
        return found.pop()
    # Le registre du maître peut décrire toute la flotte : sa présence dans le
    # tunnel ne prouve pas que cette machine est locale. Le registre du worker
    # local prime et un refus ne doit jamais retomber sur le registre global.
    candidate = Path.home() / ".config/bridget/agents.json"
    if candidate.exists():
        _, config = registry_read(candidate)
        machine(config, request)
        return candidate
    if not expected.exists() and other_worker_seen:
        raise Refused("project_preparation_machine_mismatch")
    require(expected.exists(), "project_preparation_registry_missing")
    _, config = registry_read(expected)
    machine(config, request)
    return expected

def main():
    try:
        if len(sys.argv) == 3 and sys.argv[1] == "--receive":
            request = json.loads(base64.b64decode(sys.argv[2]))
            registry_path = remote_registry(request)
            if request["operation"] == "inspect":
                result = remote_inspect(request, registry_path)
            else:
                require(request["operation"] == "prepare", "project_preparation_operation")
                result = remote_receive(request, registry_path, sys.stdin.buffer)
        else:
            request = json.loads(sys.stdin.buffer.read(MAX_JSON))
            result = publish_prepared(request) if request.get("operation") == "publish_prepared" else prepare(request)
        print(json.dumps(dict(ok=True, result=result)))
    except Refused as error:
        answer = dict(ok=False, error=str(error))
        if error.detail is not None:
            answer["detail"] = error.detail
        print(json.dumps(answer))
    except subprocess.TimeoutExpired:
        print(json.dumps(dict(ok=False, error="project_preparation_timeout")))
    except OSError as error:
        # Seulement l'errno constaté, jamais le texte libre ni un chemin.
        code = {errno.ENOSPC: "project_preparation_disk_full",
                errno.EDQUOT: "project_preparation_disk_quota"}.get(
                    error.errno, "project_preparation_failed")
        print(json.dumps(dict(ok=False, error=code)))
    except (KeyError, ValueError, TypeError):
        print(json.dumps(dict(ok=False, error="project_preparation_failed")))

if __name__ == "__main__":
    main()
