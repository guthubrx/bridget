# Recherche technique : Spec 367 (Fluidité instantanée)

**Date** : 2026-12-31
**Branche** : `br-20261231-fluidite-instantanee`

## 1. Mesures de référence (version `1.4.152`, avant Spec 367)
- `vendor/vendor-bundle.js` : **1 361 063 o brut | 290 885 o brotli** (contient `xterm.js` 477 Kio, `lucide.js` 516 Kio, `diff.js` 43 Kio).
- `vendor/app-bundle.css` : **308 609 o brut | 55 606 o brotli** (contient `xterm.css`).
- Premier chargement Chromium E2E (`1.4.152`) : **119 requêtes HTTP, 859 075 o** transférés.
- Rechargement Chromium E2E (`1.4.152`) : **113 requêtes HTTP (dont 107 revalidations `304`), 1 971 o**.

## 2. Hypothèses vérifiées avant implémentation

### H1. Sous-ensemble exact des icônes Lucide
- **Preuve** : Scan complet de `renderer/` et des 6 kits vendor IIFE contre `lucide@1.94.0` (`2 520` icônes) -> **196 icônes utilisées**, soit **37 036 o JSON brut (~10 Kio brotli)** au lieu de 528 Kio (-93 %).
- **Décision** : Générer `renderer/vendor/lucide-slim.js` dans `scripts/build.mjs` avec exactement l'API utilisée par `ui.mjs:57` (`window.lucide = { icons, createElement }`) et tous les noms d'icônes détectés. Conserver `vendor/lucide.js` intact pour Electron.

### H2. Empaquetage `esbuild` et compatibilité Playwright `import('./ui.mjs')`
- **Preuve** : `esbuild 0.28.2` est présent localement (`/Users/moi/Nextcloud/10.Scripts/73.parix/node_modules/esbuild/bin/esbuild` et autres dépôts frères) ; `renderer/index.html` charge 104 `.mjs`. Plus de 40 tests Playwright appellent `await import('./ui.mjs')`, `import('./client.mjs')`, etc.
- **Décision** :
  - `scripts/build.mjs` détecte `esbuild` (`process.env.BRIDGET_ESBUILD`, `node_modules/.bin/esbuild`, ou dépôt frère `73.parix/node_modules/esbuild/bin/esbuild`), génère un point d'entrée temporaire qui importe `app.mjs` et ré-exporte avec préfixe unique (`__m<idx>_<name>`) tous les exports des 13 modules inspectés par les tests, et produit `renderer/vendor/app-core.mjs` (minifié, `--external:./vendor/pdf.mjs`, `--external:./vendor/pdf.worker.mjs`, `--external:./vendor/service-controls.mjs`) + `renderer/vendor/app-core.json`.
  - `web.mjs` sert `vendor/app-core.mjs` à l'URL `./app-core.mjs?v=<hash12>` (même répertoire que `index.html`, donc `import.meta.url` dans `preview-frame.mjs` et `link-menu.mjs` et les `import('./vendor/...')` résolvent au bon endroit !).
  - Si un test Playwright demande `GET /bureau/ui.mjs` (etc.) alors que `app-core.mjs` est actif, `web.mjs` sert un shim ESM 1 ligne `export { __m0_state as state, ... } from './app-core.mjs?v=<hash12>'`, garantissant **100 % de live-bindings ES natifs** et un **singleton unique** sans dupliquer l'état !
  - Si `app-core.mjs` est absent (CI portable sans `npm run assets`), `web.mjs` retombe automatiquement sur `app.mjs` et les fichiers `.mjs` natifs.

### H3. Chargement à la demande de `diff.js`
- **Preuve** : `rg "Diff\." renderer/` montre un seul appel dans toute l'application : `renderer/code-reader.mjs:123` (`window.Diff.createTwoFilesPatch`).
- **Décision** : Retirer `vendor/diff.js` de `vendor-bundle.js` et ajouter un helper `ensureDiff()` (5 lignes) dans `renderer/code-reader.mjs` qui injecte `<script src="vendor/diff.js">` une seule fois si `window.Diff` est absent.

### H4. Cache serveur `tree` à 0 ms SQLite
- **Preuve** : `server.mjs:62` maintient déjà `treeHistory` indexé par `revision`. `handleRemote` (`network.mjs:53`) ajoute `view: service.store.pref('view:' + device) || {}` et `remote: true`.
- **Décision** : Avant d'exécuter `service.commands.tree()`, si `treeHistory.has(revision)`, réutiliser directement le snapshot mis en cache en remplaçant uniquement `view` (spécifique à l'appareil demandeur) et `remote` (spécifique au mode appelant).
