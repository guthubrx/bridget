# Plan d'architecture : Spec 367 (Fluidité instantanée)

**Date** : 2026-12-31
**Branche** : `br-20261231-fluidite-instantanee`
**Spécification** : `/Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20261231-fluidite-instantanee/specs/367-fluidite-instantanee-bureau/spec.md`

## 1. Vérification Constitution
- **Article I** : Tous les documents SpecKit sont en français.
- **Article XVI** : Worktree isolé `.worktrees/br-20261231-fluidite-instantanee`.
- **Article XVIII (Complexité)** :
  - `sameThreadView` passe de $O(N)$ (`JSON.stringify` de 100 Kio) à $O(1)$ (3 chaînes de 16 caractères).
  - `patchNavigationAgents` passe de $O(678)$ reconstructions DOM à $O(k)$ où $k$ est le nombre d'agents modifiés (souvent 1).
  - `api.tree()` à révision inchangée passe de $O(N \log N)$ SQLite sur 14 Go à $O(1)$ lecture Map mémoire.
- **Article XIX (Minimalisme)** :
  - **0 nouvelle dépendance npm** (`esbuild` utilisé uniquement à la construction s'il est disponible, avec repli gracieux ; 0 nouveau module runtime inutile).
  - Réutilisation directe des fichiers existants (`scripts/build.mjs`, `main/web.mjs`, `main/ws-transport.mjs`, `main/server.mjs`, `renderer/app.mjs`, `renderer/client.mjs`, `renderer/ws-client.mjs`, `renderer/navigation.mjs`, `renderer/tiles.mjs`, `renderer/code-reader.mjs`).
- **Article XX (Explicabilité)** : Aucun Service Worker magique ; chaque optimisation est isolée, mesurable et réversible.
- **Article XXII (Mesure)** : Suite `test/instant-fluidity.test.mjs` mesurant concrètement poids 1er chargement, nombre de requêtes au rechargement (`0` `304`), 0 requête SQLite sur `tree` caché, patch DOM chirurgical, hydratation IndexedDB < 16 ms, WS 1-RTT et compression contextuelle 16 Ko.

## 2. Plan par lot

### Lot 1 : Régime minceur JS/CSS + bundle immuable 0 `304`
1. **`apps/bridget-desktop/scripts/build.mjs`** :
   - Générer `renderer/vendor/lucide-slim.js` (extraction automatique de toutes les icônes Lucide référencées dans `renderer/` et les 6 kits vendor + `createElement` SVG minimal).
   - Générer `renderer/vendor/app-bundle.css` en excluant `vendor/xterm.css` (inutilisé sur le web).
   - Générer `renderer/vendor/vendor-bundle.js` en excluant `vendor/xterm.js`, `vendor/fit.js`, `vendor/diff.js`, et en utilisant `vendor/lucide-slim.js` au lieu de `vendor/lucide.js`.
   - Générer `renderer/vendor/app-core.mjs` + `renderer/vendor/app-core.json` via `esbuild` (minifié, `--format=esm`, `--bundle`, `--external:./vendor/pdf.mjs`, `--external:./vendor/pdf.worker.mjs`, `--external:./vendor/service-controls.mjs`) exposant les exports préfixés des 13 modules utilisés par les tests Playwright.
2. **`apps/bridget-desktop/main/web.mjs`** :
   - Servir `app-core.mjs` depuis `renderer/vendor/app-core.mjs` avec `?v=<hash12>` -> `immutable` + compression `zstd`/`br`/`gzip`.
   - Dans `index.html`, remplacer `src="app.mjs"` par `src="app-core.mjs?v=<hash12>"` lorsque `vendor/app-core.mjs` existe, en conservant `script-src 'self';` strict.
   - Lorsque `vendor/app-core.mjs` et `vendor/app-core.json` existent, servir les 13 modules testés (`ui.mjs`, `client.mjs`, `outbox.mjs`, etc.) sous forme de ré-exports live-binding vers `./app-core.mjs?v=<hash12>` afin que tout `await import('./ui.mjs')` des tests partage le singleton unique.
3. **`apps/bridget-desktop/renderer/code-reader.mjs`** :
   - Charger `vendor/diff.js` à la demande si `window.Diff` est absent avant d'appeler `createTwoFilesPatch`.

### Lot 2 : Stale-while-revalidate IndexedDB (< 16 ms) + préchargement au survol
4. **`apps/bridget-desktop/renderer/tiles.mjs`** :
   - Passer `compactEvents: true` dans `anticipate(id)` pour alléger le préchargement.
5. **`apps/bridget-desktop/renderer/navigation.mjs`** :
   - Ajouter un écouteur `pointerover` léger (pointeur souris, délai 90 ms) sur les lignes d'agents de la colonne pour appeler `anticipate(agent.latest)`.
6. **`apps/bridget-desktop/renderer/app.mjs`** :
   - Dans `showView()`, si un fil n'est pas encore en RAM (`visible`/`prepared`) et qu'on est en mode navigateur sans ancre `link`/`passage`, consulter `readCachedThread(owner, station, id)` : si présent, l'afficher immédiatement (< 16 ms) puis lancer `reload({ background: true, switching, projectChanged })` pour réconcilier par `threadDelta` sans bloquer l'affichage.

### Lot 3 : Coûts CPU cachés (SQLite 0 ms, `sameThreadView` O(1), patch DOM chirurgical)
7. **`apps/bridget-desktop/main/server.mjs`** :
   - Exposer un compteur interne de lectures SQLite `tree` (utile aux tests/diagnostics) et court-circuiter `service.commands.tree()` quand `treeHistory.has(revision)`, en réinjectant `view` spécifique à l'appareil et `remote` spécifique au contexte.
8. **`apps/bridget-desktop/renderer/app.mjs`** :
   - Dans `sameThreadView(a, b)`, comparer `a.deltaDigests` et `b.deltaDigests` en O(1) avant le repli `JSON.stringify`.
   - Dans `refresh()`, si `applyTreeResponse` retourne `delta` et que seules des entrées existantes de `agents` ont changé (sans ajout/retrait d'agents, ni changement de structure/projets/labels/groupes/alertes/jobs/ordre), appeler `patchNavigationAgents(changedIds)` au lieu de reconstruire toute la colonne `navigation()`.
9. **`apps/bridget-desktop/renderer/navigation.mjs`** :
   - Exporter `patchNavigationAgents(ids)` qui met à jour uniquement les nœuds `[data-agent="<id>"]` présents dans la colonne (repli automatique sur `navigation()` si un filtre d'état ou une recherche est actif ou si un nœud manque).

### Lot 4 : Démarrage WebSocket 1-RTT + fenêtre de compression 16 Ko
10. **`apps/bridget-desktop/main/ws-transport.mjs`** :
    - Configurer `perMessageDeflate` avec `serverNoContextTakeover: false`, `clientNoContextTakeover: false`, `serverMaxWindowBits: 12`, `clientMaxWindowBits: 12`.
    - Sur connexion `GET /bureau/ws?bootstrap=1[&sinceRevision=<rev>][&thread=<id>]`, lancer immédiatement en parallèle `invoke('stations')`, `invoke('tree', { sinceRevision })` et (si `thread` UUID valide) `invoke('thread', { id, waitingOffset: 0, compactEvents: true })`, et pousser `{ t: 'boot', stations, tree, thread }` sur le socket dès l'ouverture.
11. **`apps/bridget-desktop/renderer/ws-client.mjs` + `renderer/client.mjs` + `renderer/app.mjs`** :
    - Démarrer le WS dès `initialize()` en passant `bootstrap=1` (+ `sinceRevision` depuis IndexedDB et `thread` depuis l'URL/cache si connus), exposer `takeBootstrap()`, et consommer `stations`/`tree`/`thread` en 1-RTT avec repli transparent sur RPC classiques.

### Lot 5 : Réactivité visuelle immédiate sur les gestes locaux
12. **`apps/bridget-desktop/renderer/navigation.mjs`** :
    - Appliquer immédiatement en mémoire et dans le DOM les actions `foldLabel`, `foldBusinessProject`, `foldGroup`, `foldProject` (en mode local comme distant) et `markBranch` (marquer lu/non lu), avec rollback propre si l'appel serveur échoue.
13. **`apps/bridget-desktop/renderer/conversation.mjs`** :
    - Vérifier que `showSending` affiche un statut explicite « Transmission… » (jamais « Envoyé » avant le reçu serveur).
