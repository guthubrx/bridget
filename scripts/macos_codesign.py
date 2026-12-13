#!/usr/bin/env python3
"""Signature macOS stable pour Bridget (identifiant fixe `com.bridget.cli`).

Inspiré du parcours éprouvé de Roadie (`scripts/install`) : macOS associe les
permissions (notamment Réseau local) au couple `(identifier, certificat)`. Avec
une signature ad-hoc par compilation (`bridget-<hash>`), chaque nouveau build
crée une nouvelle entrée et redemande l'autorisation.

Résolution de l'identité de signature :
1. Variable d'environnement `BRIDGET_CODESIGN_IDENTITY` (échec explicite si absente du trousseau).
2. Empreinte SHA-1 (ou Authority) de la signature déjà installée sur `~/.local/bin/bridget`
   pour conserver la continuité exacte des permissions.
3. Certificat local auto-signé `bridget-cert`, sinon `roadied-cert` dans le trousseau.
4. Repli ad-hoc (`-`) avec `--identifier com.bridget.cli` et avertissement explicite.
"""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys


BRIDGET_CODESIGN_IDENTIFIER = "com.bridget.cli"
BRIDGET_APP_NAME = "Bridget.app"
BRIDGET_APP_BUNDLE_REL = "Applications/Bridget.app"
BRIDGET_APP_EXEC_REL = "Applications/Bridget.app/Contents/MacOS/bridget"
DEFAULT_CERT_CANDIDATES = ("bridget-cert", "roadied-cert")
DEFAULT_INSTALLED_LINK = Path.home() / ".local/bin/bridget"
DEFAULT_INSTALLED_APP = Path.home() / BRIDGET_APP_BUNDLE_REL

_IDENTITY_LINE_RE = re.compile(r'^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"')
_LEAF_HASH_RE = re.compile(r'certificate leaf = H"([0-9A-Fa-f]{40})"')
_AUTHORITY_RE = re.compile(r"^Authority=(.+)$", re.MULTILINE)
_IDENTIFIER_RE = re.compile(r"^Identifier=(.+)$", re.MULTILINE)


def parse_available_identities(raw_output: str) -> list[tuple[str, str]]:
    """Extrait `(sha1_upper, common_name)` depuis `security find-identity -v -p codesigning`."""
    identities: list[tuple[str, str]] = []
    for line in raw_output.splitlines():
        match = _IDENTITY_LINE_RE.match(line)
        if match:
            identities.append((match.group(1).upper(), match.group(2)))
    return identities


def find_matching_identity(
    query: str, available: list[tuple[str, str]]
) -> tuple[str, str] | None:
    needle = query.strip()
    if not needle:
        return None
    upper = needle.upper()
    for sha1, name in available:
        if sha1 == upper or name == needle:
            return (sha1, name)
    return None


def parse_signature_info(raw_display: str) -> dict[str, str | None]:
    ident_match = _IDENTIFIER_RE.search(raw_display)
    leaf_match = _LEAF_HASH_RE.search(raw_display)
    auth_match = _AUTHORITY_RE.search(raw_display)
    return {
        "identifier": ident_match.group(1).strip() if ident_match else None,
        "leaf_hash": leaf_match.group(1).upper() if leaf_match else None,
        "authority": auth_match.group(1).strip() if auth_match else None,
    }


def list_keychain_identities() -> list[tuple[str, str]]:
    if sys.platform != "darwin":
        return []
    res = subprocess.run(
        ["security", "find-identity", "-v", "-p", "codesigning"],
        capture_output=True,
        text=True,
        check=False,
        timeout=15,
    )
    if res.returncode != 0:
        return []
    return parse_available_identities(res.stdout or "")


def inspect_binary_signature(binary_path: Path) -> dict[str, str | None]:
    if sys.platform != "darwin" or not binary_path.exists():
        return {"identifier": None, "leaf_hash": None, "authority": None}
    res = subprocess.run(
        ["codesign", "--display", "--verbose=4", "-r-", str(binary_path)],
        capture_output=True,
        text=True,
        check=False,
        timeout=15,
    )
    combined = f"{res.stdout or ''}\n{res.stderr or ''}"
    if res.returncode != 0:
        return {"identifier": None, "leaf_hash": None, "authority": None}
    return parse_signature_info(combined)


def resolve_codesign_identity(
    *,
    env_identity: str | None,
    previous_sig: dict[str, str | None] | None,
    available: list[tuple[str, str]],
) -> tuple[str | None, str]:
    """Résout `(sha1_ou_None_si_adhoc, libellé)` selon l'ordre de priorité."""
    if env_identity and env_identity.strip():
        matched = find_matching_identity(env_identity, available)
        if not matched:
            raise RuntimeError(
                f"Identité BRIDGET_CODESIGN_IDENTITY introuvable dans le trousseau : {env_identity.strip()}"
            )
        return (matched[0], matched[1])

    if previous_sig and previous_sig.get("identifier") == BRIDGET_CODESIGN_IDENTIFIER:
        for key in ("leaf_hash", "authority"):
            val = previous_sig.get(key)
            if val:
                matched = find_matching_identity(val, available)
                if matched:
                    return (matched[0], matched[1])

    for candidate in DEFAULT_CERT_CANDIDATES:
        matched = find_matching_identity(candidate, available)
        if matched:
            return (matched[0], matched[1])

    return (None, "ad-hoc")


def sign_macos_binary(
    binary_path: Path,
    *,
    identifier: str = BRIDGET_CODESIGN_IDENTIFIER,
    installed_link: Path = DEFAULT_INSTALLED_LINK,
    quiet: bool = False,
) -> dict[str, str | bool | None]:
    """Signe un binaire macOS avec un identifiant fixe et vérifie la signature."""
    if sys.platform != "darwin":
        return {"skipped": True, "reason": "non_darwin"}
    binary_path = Path(binary_path)
    if not binary_path.is_file():
        raise FileNotFoundError(f"Binaire introuvable pour signature : {binary_path}")

    available = list_keychain_identities()
    previous_sig = inspect_binary_signature(installed_link) if installed_link.exists() else None
    identity_hash, identity_label = resolve_codesign_identity(
        env_identity=os.environ.get("BRIDGET_CODESIGN_IDENTITY"),
        previous_sig=previous_sig,
        available=available,
    )

    current_sig = inspect_binary_signature(binary_path)
    if (
        identity_hash is not None
        and current_sig.get("identifier") == identifier
        and current_sig.get("leaf_hash") == identity_hash
    ):
        verify = subprocess.run(
            ["codesign", "--verify", "--strict", str(binary_path)],
            capture_output=True,
            text=True,
            check=False,
            timeout=15,
        )
        if verify.returncode == 0:
            return {
                "signed": False,
                "already_signed": True,
                "identifier": identifier,
                "identity": identity_label,
                "leaf_hash": identity_hash,
            }

    sign_target = identity_hash if identity_hash is not None else "-"
    if identity_hash is None and not quiet:
        print(
            "[codesign Bridget] ATTENTION : aucun certificat local (bridget-cert / roadied-cert) trouvé ; "
            "repli en signature ad-hoc (macOS peut redemander Réseau local à chaque build).",
            file=sys.stderr,
        )

    sign_res = subprocess.run(
        [
            "codesign",
            "--force",
            "--sign",
            sign_target,
            "--identifier",
            identifier,
            str(binary_path),
        ],
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    if sign_res.returncode != 0:
        detail = (sign_res.stderr or sign_res.stdout or "").strip()
        raise RuntimeError(f"Échec codesign ({identity_label}) sur {binary_path} : {detail}")

    verify_res = subprocess.run(
        ["codesign", "--verify", "--strict", str(binary_path)],
        capture_output=True,
        text=True,
        check=False,
        timeout=15,
    )
    if verify_res.returncode != 0:
        detail = (verify_res.stderr or verify_res.stdout or "").strip()
        raise RuntimeError(f"codesign --verify --strict refusé sur {binary_path} : {detail}")

    if not quiet:
        print(
            f"[codesign Bridget] Signé : {binary_path.name} "
            f"(identifier={identifier}, identity={identity_label})",
            file=sys.stderr,
        )
    return {
        "signed": True,
        "already_signed": False,
        "identifier": identifier,
        "identity": identity_label,
        "leaf_hash": identity_hash,
    }


def render_app_info_plist(
    *,
    build_name: str,
    short_version: str = "0.1.0",
    identifier: str = BRIDGET_CODESIGN_IDENTIFIER,
    source_sha256: str | None = None,
) -> bytes:
    """Genere un Info.plist XML valide pour Bridget.app (bundle sans icone Dock)."""
    payload: dict[str, object] = {
        "CFBundleExecutable": "bridget",
        "CFBundleIdentifier": identifier,
        "CFBundleName": "Bridget",
        "CFBundleDisplayName": "Bridget",
        "CFBundlePackageType": "APPL",
        "CFBundleShortVersionString": short_version,
        "CFBundleVersion": build_name,
        "LSMinimumSystemVersion": "14.0",
        "LSUIElement": True,
        "BridgetBuildName": build_name,
    }
    if source_sha256:
        payload["BridgetSourceSha256"] = source_sha256
    return plistlib.dumps(payload, fmt=plistlib.FMT_XML, sort_keys=True)


def build_and_sign_macos_app_bundle(
    binary_path: Path,
    app_bundle_path: Path,
    *,
    build_name: str,
    short_version: str = "0.1.0",
    identifier: str = BRIDGET_CODESIGN_IDENTIFIER,
    source_sha256: str | None = None,
    installed_link: Path = DEFAULT_INSTALLED_LINK,
    installed_app: Path = DEFAULT_INSTALLED_APP,
    quiet: bool = False,
    require_stable_identity: bool = False,
) -> dict[str, str | bool | None]:
    """Construit et signe un bundle macOS `Bridget.app` pour stabiliser les permissions TCC.

    `require_stable_identity` refuse le repli ad-hoc : un déploiement signé ad-hoc
    changerait l'identité TCC et ferait perdre toutes les autorisations macOS accordées.

    Contrairement a un binaire Mach-O isole (que macOS enregistre par chemin absolu
    dans TCC), un bundle `.app` muni d'un `Info.plist` et signe avec un certificat local
    stable (`bridget-cert` ou `roadied-cert`) est identifie par son `CFBundleIdentifier`
    et son certificat a un chemin fixe (`~/Applications/Bridget.app`).
    """
    if sys.platform != "darwin":
        return {"skipped": True, "reason": "non_darwin"}
    binary_path = Path(binary_path)
    app_bundle_path = Path(app_bundle_path)
    if not binary_path.is_file():
        raise FileNotFoundError(f"Binaire introuvable pour bundle : {binary_path}")

    if app_bundle_path.exists() or app_bundle_path.is_symlink():
        if app_bundle_path.is_dir() and not app_bundle_path.is_symlink():
            shutil.rmtree(app_bundle_path)
        else:
            app_bundle_path.unlink()

    macos_dir = app_bundle_path / "Contents" / "MacOS"
    macos_dir.mkdir(parents=True, exist_ok=True)
    exec_path = macos_dir / "bridget"
    shutil.copyfile(binary_path, exec_path)
    os.chmod(exec_path, 0o755)  # noqa: S103 - exécutable de bundle macOS Bridget.app

    info_plist_path = app_bundle_path / "Contents" / "Info.plist"
    info_plist_path.write_bytes(
        render_app_info_plist(
            build_name=build_name,
            short_version=short_version,
            identifier=identifier,
            source_sha256=source_sha256,
        )
    )
    os.chmod(info_plist_path, 0o644)

    available = list_keychain_identities()
    previous_sig = None
    if installed_app.exists():
        previous_sig = inspect_binary_signature(installed_app)
    if (not previous_sig or not previous_sig.get("leaf_hash")) and installed_link.exists():
        previous_sig = inspect_binary_signature(installed_link)
    identity_hash, identity_label = resolve_codesign_identity(
        env_identity=os.environ.get("BRIDGET_CODESIGN_IDENTITY"),
        previous_sig=previous_sig,
        available=available,
    )

    if identity_hash is None and require_stable_identity:
        raise RuntimeError(
            "Signature stable de Bridget.app impossible : aucun certificat bridget-cert ou roadied-cert "
            "dans le trousseau de cette machine. Une signature ad-hoc ferait perdre les autorisations "
            "macOS (dossiers, réseau local) déjà accordées sur chaque Mac. Lancer le déploiement depuis "
            "le Mac qui détient le certificat, ou définir BRIDGET_CODESIGN_IDENTITY."
        )

    sign_target = identity_hash if identity_hash is not None else "-"
    if identity_hash is None and not quiet:
        print(
            "[codesign Bridget] ATTENTION : aucun certificat local (bridget-cert / roadied-cert) trouve ; "
            "repli en signature ad-hoc pour Bridget.app.",
            file=sys.stderr,
        )

    sign_res = subprocess.run(
        [
            "codesign",
            "--force",
            "--sign",
            sign_target,
            "--identifier",
            identifier,
            str(app_bundle_path),
        ],
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    if sign_res.returncode != 0:
        detail = (sign_res.stderr or sign_res.stdout or "").strip()
        raise RuntimeError(f"Echec codesign bundle ({identity_label}) sur {app_bundle_path} : {detail}")

    verify_res = subprocess.run(
        ["codesign", "--verify", "--deep", "--strict", str(app_bundle_path)],
        capture_output=True,
        text=True,
        check=False,
        timeout=15,
    )
    if verify_res.returncode != 0:
        detail = (verify_res.stderr or verify_res.stdout or "").strip()
        raise RuntimeError(f"codesign --verify --deep --strict refuse sur {app_bundle_path} : {detail}")

    if not quiet:
        print(
            f"[codesign Bridget] Bundle signe : {app_bundle_path.name} "
            f"(identifier={identifier}, identity={identity_label}, build={build_name})",
            file=sys.stderr,
        )
    return {
        "signed": True,
        "identifier": identifier,
        "identity": identity_label,
        "leaf_hash": identity_hash,
        "app_bundle": str(app_bundle_path),
        "executable": str(exec_path),
        "build_name": build_name,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Signe un binaire ou un bundle Bridget.app macOS avec identifiant fixe.")
    parser.add_argument("binary", type=Path, help="Chemin du binaire macOS a signer")
    parser.add_argument("--app-bundle", type=Path, default=None, help="Si fourni, construit et signe un bundle .app a ce chemin")
    parser.add_argument("--build-name", default="dev", help="Nom de build inscrit dans Info.plist (avec --app-bundle)")
    parser.add_argument("--short-version", default="0.1.0", help="Version courte inscrite dans Info.plist")
    parser.add_argument("--identifier", default=BRIDGET_CODESIGN_IDENTIFIER)
    parser.add_argument("--quiet", action="store_true")
    args = parser.parse_args(argv)
    if args.app_bundle is not None:
        build_and_sign_macos_app_bundle(
            args.binary,
            args.app_bundle,
            build_name=args.build_name,
            short_version=args.short_version,
            identifier=args.identifier,
            quiet=args.quiet,
        )
    else:
        sign_macos_binary(args.binary, identifier=args.identifier, quiet=args.quiet)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
