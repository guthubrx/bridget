# Tâches d'implémentation : Spec 368 (Fluidité instantanée - Lots 1 à 5)

**Branche** : `br-20261231-fluidite-instantanee`
**Spécification** : `/Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20261231-fluidite-instantanee/specs/368-fluidite-instantanee-bureau/spec.md`

## Lot 1 : Régime minceur JS/CSS + bundle immuable 0 `304`

- [x] **T001** [P1][US1] Étendre `apps/bridget-desktop/scripts/build.mjs` : générer `renderer/vendor/lucide-slim.js` (uniquement les icônes réellement utilisées dans `renderer/` et kits vendor), exclure `xterm.css` de `app-bundle.css` et exclure `xterm.js`/`fit.js`/`diff.js` de `vendor-bundle.js` (en incluant `lucide-slim.js`), et empaqueter/minifier `renderer/vendor/app-core.mjs` + `renderer/vendor/app-core.json` via `esbuild` (avec externals dynamiques `pdf.mjs`, `pdf.worker.mjs`, `service-controls.mjs`).
  - *Résultat observable* : `npm run assets` produit `lucide-slim.js` (37,9 Ko brut / 9,2 Ko brotli), `vendor-bundle.js` sans `xterm`/`diff` (67,3 Ko brotli vs 291 Ko) et `app-core.mjs` minifié (263 Ko brotli).
- [x] **T002** [P1][US1] Étendre `apps/bridget-desktop/main/web.mjs` et `apps/bridget-desktop/renderer/code-reader.mjs` : servir `app-core.mjs?v=<hash12>` (`immutable`) depuis `vendor/app-core.mjs` dans `index.html` tout en gardant `script-src 'self';` strict, fournir des shims live-binding pour les modules inspectés par les tests Playwright, et charger `vendor/diff.js` à la demande dans `code-reader.mjs`.
  - *Résultat observable* : premier chargement Chromium = 7 requêtes statiques (0 `POST /api`, 459 Ko dont 48 Ko police Inter) et rechargement = **0 requête JS/CSS/MJS/WOFF2**, **646 octets** ; tous les tests Playwright passent.

## Lot 2 : Stale-while-revalidate IndexedDB (< 16 ms) + préchargement au survol

- [x] **T003** [P1][US2] Étendre `apps/bridget-desktop/renderer/tiles.mjs`, `apps/bridget-desktop/renderer/navigation.mjs` et `apps/bridget-desktop/renderer/app.mjs` : passer `compactEvents: true` dans `anticipate()`, déclencher `anticipate(agent.latest)` sur survol souris (`pointerover` 90 ms) dans la colonne, et hydrater immédiatement (< 16 ms) un fil depuis `readCachedThread` dans `showView()` avant réconciliation silencieuse `threadDelta`.
  - *Résultat observable* : basculement mesuré à 3 à 5 ms sur fil en cache IndexedDB, sans perte ni violation Silenio.

## Lot 3 : Coûts CPU cachés (SQLite 0 ms, `sameThreadView` O(1), patch DOM chirurgical)

- [x] **T004** [P1][US3] Étendre `apps/bridget-desktop/main/server.mjs` : réutiliser `treeHistory.get(revision)` (0 requête SQLite) pour tout appel `api.tree()` à révision inchangée (en préservant `view` propre à chaque appareil, `remote` et une liste blanche stricte des commandes en lecture seule).
  - *Résultat observable* : deux appels complets `api.tree()` consécutifs sans mutation n'exécutent `store.tree()` qu'une seule fois.
- [x] **T005** [P1][US3] Étendre `apps/bridget-desktop/renderer/read-cache.mjs`, `apps/bridget-desktop/renderer/feed.mjs`, `apps/bridget-desktop/renderer/app.mjs` et `apps/bridget-desktop/renderer/navigation.mjs` : comparer `deltaDigests` en O(1) dans `sameThreadView(a, b)`, exposer `changedAgentIds` dans `applyTreeResponse` (en détectant tout changement structurel de placement), et implémenter `patchNavigationAgents(ids)` pour mettre à jour uniquement les nœuds `.aRow` modifiés sans reconstruire la colonne.
  - *Résultat observable* : une mise à jour delta d'un seul agent modifie son nœud DOM en place tout en préservant l'identité stricte `===` des autres lignes `.aRow`.

## Lot 4 : Démarrage WebSocket 1-RTT + fenêtre de compression 16 Ko

- [x] **T006** [P1][US4] Étendre `apps/bridget-desktop/main/ws-transport.mjs` : activer la fenêtre de compression glissante 16 Ko (`serverMaxWindowBits: 12`, `clientMaxWindowBits: 12`) et supporter `GET /bureau/ws?bootstrap=1&sinceRevision=...&thread=...` poussant immédiatement `{ t: 'boot', station, stations, tree, thread }` dès l'ouverture.
  - *Résultat observable* : connexion WS avec `bootstrap=1` reçoit `stations`, `tree` et `thread` en 1-RTT ; 20 trames répétitives passent avec fenêtre glissante active.
- [x] **T007** [P1][US4] Étendre `apps/bridget-desktop/renderer/ws-client.mjs`, `apps/bridget-desktop/renderer/client.mjs` et `apps/bridget-desktop/renderer/app.mjs` : consommer le bootstrap WS 1-RTT dès l'initialisation navigateur avec repli transparent sur RPC classiques si HTTP+SSE.
  - *Résultat observable* : au démarrage navigateur sur WSS, `stations`, `tree` et `thread` sont servis par le paquet `boot` avec 0 appel `POST /api` supplémentaire.

## Lot 5 : Réactivité visuelle immédiate sur les gestes locaux

- [x] **T008** [P2][US5] Étendre `apps/bridget-desktop/renderer/navigation.mjs` : appliquer de manière optimiste (< 16 ms, avec rollback sur échec) les gestes `foldLabel`, `foldBusinessProject`, `foldGroup`, `foldProject` et `markReading` (`api.seen`), tout en conservant le libellé honnête `'Envoi'` de `showSending` (vérifié par `test/browser.mjs:1356`).
  - *Résultat observable* : un clic de repli/dépli ou de marquage lu met à jour l'écran immédiatement dans la même frame et revient à l'état précédent si le serveur refuse.

## Validation, banc de mesure et non-régression

- [x] **T009** [P1][US1-US5] Écrire `apps/bridget-desktop/test/instant-fluidity.test.mjs` couvrant SC-001 à SC-008 et exécuter toute la validation (`lint`, 125 tests unitaires/E2E, `make test-remise-portable`, `make test-remise-suivi`, 4 parcours Playwright).
  - *Résultat observable* : 100 % des tests et contrôles verts, gains chiffrés avant/après prouvés.
