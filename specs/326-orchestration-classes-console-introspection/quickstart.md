# Guide de Validation Exécutable (Quickstart) : Spec 326

- **Spec** : `326-orchestration-classes-console-introspection`
- **Contrats référencés** : `data-model.md`, `contracts/settings-and-api.md`, `docs/grammaire-ui.md`

---

## 1. Prérequis

- Dépôt `/Users/moi/Nextcloud/10.Scripts/64.bridget` sur la branche `main`.
- Toutes les compilations et suites de tests Cargo passent obligatoirement par `python3 scripts/build.py cargo ...` (entretien automatique des caches de build).
- Node.js disponible pour la vérification syntaxique des modules ES de la console (`node --check`).
- Python 3 + Playwright (`headless: true`) pour le contrôle mécanique `audit_ecran.py`.

---

## 2. Commandes de Validation par Lot

### 2.1 Vérification syntaxique JavaScript de la Console Web (0 erreur)
```bash
node --check crates/bridget-daemon/assets/console/app.js
node --check crates/bridget-daemon/assets/console/api.js
node --check crates/bridget-daemon/assets/console/views/project_identity.js
node --check crates/bridget-daemon/assets/console/views/settings.js
node --check crates/bridget-daemon/assets/console/views/activity.js
node --check crates/bridget-daemon/assets/console/views/usage.js
node --check crates/bridget-daemon/assets/console/views/machines.js
```
**Résultat attendu** : code retour `0` sur chaque fichier.

### 2.2 Tests unitaires Transport (`CapabilityClass`, alias `frontier/standard/light`, `pin`, `git_join`, `owned_paths`)
```bash
python3 scripts/build.py cargo --local test -p bridget-transport spec326
```
**Résultat attendu** : 100 % des tests `spec326_*` verts, prouvant la rétrocompatibilité JSON/SQLite et la validation de `pin.reason`.

### 2.3 Tests unitaires Démon (Cascade `settings.json` `0600`, Classes `S/A/B/C`, Modèle inconnu -> `A` à classer, Quotas 4 niveaux, Affinité cache 5 min, 6 Gardes < 50 ms, `git_join` + train Git hors checkout sale, Observateur 24 h)
```bash
python3 scripts/build.py cargo --local test -p bridget-daemon spec326
python3 scripts/build.py cargo --local test -p bridget-daemon console_ui_tests
python3 scripts/build.py cargo --local test -p bridget-daemon console_admin_tests
```
**Résultat attendu** :
- Installation vierge sans `settings.json` -> défauts d'usine neutres, `resume_on_limit == false`.
- Surcharge projet + reset individuel `↺` -> retour immédiat à l'héritage global.
- Modèle inconnu découvert -> routable immédiatement en classe `A` avec `unclassified: true`.
- Affinité cache 5 min -> conserve le même `(compte, modèle)` à `t + 120 s` si forfait >= 10 %, rééquilibre à `t + 301 s`.
- Gardes pré-revue -> bloque un fichier non committé (`dirty`), un motif interdit hors `*test*` (tout en laissant passer le même motif dans `tests/foo_test.rs`), un lien symbolique sortant et une violation de `owned_paths` en < 50 ms.
- `git_join` + `on_approve_land` -> fusionne 2 branches parallèles à 0 jeton et préserve intégralement un checkout principal `main` sale.
- Observateur 24 h -> `0` suggestion sous 3 occurrences ; suggestions exactes dès `>= 3` occurrences ; `apply` / `ban_category` / `revert` fonctionnels.

### 2.4 Contrôle mécanique de Grammaire UI en 4 bandes (`headless: true`, thèmes clair et sombre)
```bash
python3 /Users/moi/.agents/skills/grammaire-ui/scripts/audit_ecran.py \
  --url "http://127.0.0.1:<PORT_EPHEMERE>/#view=settings" \
  --config "/Users/moi/Nextcloud/10.Scripts/64.bridget/docs/grammaire-ui.json" \
  --out-dir "/Users/moi/Nextcloud/10.Scripts/64.bridget/tmp/spec326-audit-ui"
```
**Résultat attendu** : code retour `0` (`0 FAIL`), au plus 1 bouton primaire/Enregistrer visible par sous-rubrique, aucun compteur `(0)` au repos, aucun débordement horizontal, et inspection visuelle validée sur les 4 bandes `bande-1-haut.png` .. `bande-4-bas.png`.
