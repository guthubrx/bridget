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
import re
import subprocess
import sys


BRIDGET_CODESIGN_IDENTIFIER = "com.bridget.cli"
DEFAULT_CERT_CANDIDATES = ("bridget-cert", "roadied-cert")
DEFAULT_INSTALLED_LINK = Path.home() / ".local/bin/bridget"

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


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Signe un binaire macOS Bridget avec identifiant fixe.")
    parser.add_argument("binary", type=Path, help="Chemin du binaire macOS à signer")
    parser.add_argument("--identifier", default=BRIDGET_CODESIGN_IDENTIFIER)
    parser.add_argument("--quiet", action="store_true")
    args = parser.parse_args(argv)
    sign_macos_binary(args.binary, identifier=args.identifier, quiet=args.quiet)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
