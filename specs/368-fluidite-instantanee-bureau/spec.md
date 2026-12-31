# Spécification 367 : Fluidité instantanée du Bureau Bridget (mobile dégradé et ordinateur)

**Branche** : `br-20261231-fluidite-instantanee`
**Date** : 2026-12-31
**Statut** : En cours (Lots 1 à 5 complets)
**Dépendances** : Prolonge la spec 366 (`main` `006d0512`, version `1.4.152`).

## 1. Demande initiale et Cadrage (Phase 0)

### Demande initiale de François
- Suite à l'analyse `$be-ambitious` visant à rendre le Bureau Bridget le plus fluide possible sur téléphone en réseau très dégradé ET sur ordinateur de bureau classique sans dégrader aucune fonctionnalité du produit, François a validé l'ensemble complet des 5 lots : `$my-specify-all on fait tout`.

### Demande reformulée
Porter la réactivité du Bureau Bridget au niveau d'une application locale (< 50 ms sur chaque interaction courante, 1 seule requête HTTP au rechargement mobile), sur téléphone en réseau dégradé comme sur ordinateur de bureau, en exécutant les 5 lots sans aucune régression fonctionnelle ni sécuritaire :
- **Lot 1 (Régime minceur JS/CSS + bundle immuable 0 `304`)** :
  1. Retirer `xterm.js`, `fit.js` et `xterm.css` des paquets du portail navigateur (`vendor-bundle.js` et `app-bundle.css`), car le terminal n'existe que dans Electron natif (-485 Kio brut).
  2. Générer un sous-ensemble Lucide contenant uniquement les icônes réellement utilisées dans le Bureau (`lucide-slim.js`, ~37 Kio brut au lieu de 528 Kio, soit -93 %).
  3. Charger `diff.js` à la demande (hors `vendor-bundle.js` initial) lorsqu'une comparaison est réellement demandée.
  4. Empaqueter et minifier le cœur applicatif `.mjs` en un seul fichier immuable (`vendor/app-core.mjs`, servi à `./app-core.mjs?v=<hash12>` avec `Cache-Control: private, max-age=31536000, immutable`) tout en conservant les `.mjs` sources intacts pour Electron et en exposant des ponts ES live-binding transparents pour les tests Playwright existants.
- **Lot 2 (Lire d'abord depuis IndexedDB < 16 ms + préchargement au survol)** :
  5. Au clic sur une conversation déjà mémorisée dans IndexedDB, afficher son contenu en < 16 ms avant le retour réseau, puis réconcilier silencieusement par `threadDelta` (tout en conservant les gardes `version`/`generation`/`expectedChoice` et l'exclusion stricte Silenio).
  6. Déclencher le préchargement léger (`anticipate(..., { compactEvents: true })`) au survol prolongé (`pointerenter` > 90 ms) d'un agent dans la colonne de gauche afin que le clic arrive sur une conversation déjà prête en mémoire.
- **Lot 3 (Suppression des coûts CPU cachés serveur et client)** :
  7. Servir `api.tree()` depuis le cache mémoire `treeHistory` dans `main/server.mjs` (0 ms SQLite) dès que la révision du poste n'a pas changé, même pour un appel complet sans `sinceRevision` (en conservant la préférence `view` propre à chaque appareil).
  8. Remplacer la sérialisation `JSON.stringify` complète de `sameThreadView(a, b)` dans `renderer/app.mjs` par la comparaison O(1) des empreintes `deltaDigests`.
  9. Ajouter un patch DOM chirurgical dans `renderer/navigation.mjs` (`patchNavigationAgents`) lorsque `treeDiff` ne modifie que des agents existants (pastille d'état, non-lu, brouillon, titre) sans changement de structure/ordre/filtre, évitant de reconstruire les 678 lignes de la colonne.
- **Lot 4 (Démarrage réseau 1-RTT sur WebSocket + fenêtre de compression 16 Ko)** :
  10. Supporter un bootstrap 1-RTT sur `GET /bureau/ws?bootstrap=1&sinceRevision=<rev>&thread=<id>` : dès l'upgrade WS, le serveur pousse immédiatement `{ t: 'boot', stations, tree, thread }` en parallèle sans attendre 3 allers-retours séquentiels.
  11. Activer la fenêtre de compression glissante compacte sur `/bureau/ws` (`serverMaxWindowBits: 12`, `clientMaxWindowBits: 12`, ~16 Kio de RAM par connexion) pour mieux compresser les petites trames répétitives (`chunk`, `ev`, `res`).
- **Lot 5 (Réactivité visuelle immédiate sur les gestes locaux sans tricher sur les preuves)** :
  12. Appliquer immédiatement dans le DOM (< 16 ms) le repli/dépli de dossier (`foldLabel`, `foldGroup`, `foldProject`, `foldBusinessProject`) et le marquage lu/non-lu (`markBranch`), avec retour arrière propre en cas d'échec réseau.
  13. Garantir un retour visuel immédiat et honnête sur l'envoi (`showSending` libellé « Transmission… », jamais « Envoyé » avant le reçu serveur).

**Exclusions strictes** :
- Aucun Service Worker PWA (le cache HTTP natif `immutable` + IndexedDB évite les pièges de cookies et de versions périmées).
- Aucune pagination tronquant la recherche ou les compteurs globaux de la colonne des 678 agents.
- Aucune écriture Silenio dans IndexedDB ; sécurité mTLS/CSP `script-src 'self';` intacte.

## 2. Scénarios utilisateur (User Stories)

- **US1 (P1 - Lot 1)** : En tant qu'utilisateur sur téléphone ou ordinateur, le premier chargement télécharge <= 5 fichiers statiques allégés (sans `xterm.js` ni 2 300 icônes inutiles) et le rechargement ne fait plus qu'une seule requête HTTP (`index.html`), 0 revalidation `304` sur les modules.
- **US2 (P1 - Lot 2)** : En tant qu'utilisateur cliquant sur un fil récemment ouvert ou survolant un agent, la conversation s'affiche en < 16 ms sans écran blanc, puis se met à jour silencieusement par delta.
- **US3 (P1 - Lot 3)** : En tant qu'utilisateur avec 678 agents et une base de 14 Go, les mises à jour de statut d'un agent ne reconstruisent plus la colonne (< 2 ms DOM), les bascules de tuile ne font plus de `JSON.stringify` complet, et les lectures `api.tree()` à révision inchangée ne sollicitent plus SQLite (0 ms).
- **US4 (P1 - Lot 4)** : En tant qu'utilisateur ouvrant le Bureau sur un lien cellulaire à forte latence, la connexion WebSocket pousse directement `stations`, `tree` (ou delta) et `thread` dès l'ouverture (1-RTT), avec une compression inter-trames bornée à 16 Ko de RAM.
- **US5 (P2 - Lot 5)** : En tant qu'utilisateur repliant un dossier ou marquant une branche lue/non lue, le retour visuel est instantané (< 16 ms) avec rollback en cas d'erreur, et l'envoi affiche « Transmission… » sans jamais prétendre à une remise avant le reçu.

## 3. Exigences fonctionnelles (FR)

- **FR-001** : `scripts/build.mjs` génère `vendor/app-bundle.css` (sans `xterm.css`), `vendor/lucide-slim.js` (uniquement les icônes utilisées dans `renderer/` + kits vendor), `vendor/vendor-bundle.js` (sans `xterm.js`, `fit.js`, `diff.js`, utilisant `lucide-slim.js`), et `vendor/app-core.mjs` + `vendor/app-core.json` (empaqueté/minifié par `esbuild` en conservant `./vendor/pdf.mjs`, `./vendor/pdf.worker.mjs`, `./vendor/service-controls.mjs` en chargement différé).
- **FR-002** : `main/web.mjs` sert `vendor/app-core.mjs` sur `./app-core.mjs?v=<hash12>` (`Cache-Control: private, max-age=31536000, immutable`), réécrit `index.html` vers `app-core.mjs?v=<hash12>`, `vendor/app-bundle.css?v=<hash12>` et `vendor/vendor-bundle.js?v=<hash12>` tout en gardant `script-src 'self';`, et fournit des shims de ré-export live-binding sur les modules inspectés par les tests Playwright lorsque `app-core.mjs` est actif.
- **FR-003** : `renderer/code-reader.mjs` charge `vendor/diff.js` à la demande si `window.Diff` n'est pas encore présent.
- **FR-004** : `renderer/app.mjs` hydrate un fil cliqué depuis `readCachedThread` (stale-while-revalidate) en < 16 ms avant la réconciliation `api.thread({ id, deltaFrom, compactEvents: true })`, sans jamais persister ni servir un fil Silenio.
- **FR-005** : `renderer/navigation.mjs` précharge un agent survolé (`pointerenter` > 90 ms, pointeur souris) via `anticipate(agent.latest)` (avec `compactEvents: true` dans `renderer/tiles.mjs`).
- **FR-006** : `main/server.mjs` sert `api.tree()` directement depuis `treeHistory.get(revision)` (0 requête SQLite) lorsque `revision` n'a pas changé, en injectant uniquement `view` propre à l'appareil demandeur.
- **FR-007** : `renderer/app.mjs` compare `deltaDigests` en O(1) dans `sameThreadView(a, b)` avant tout repli `JSON.stringify`.
- **FR-008** : `renderer/navigation.mjs` expose `patchNavigationAgents(changedIds)` pour mettre à jour chirurgicalement les lignes `[data-agent]` modifiées lorsque `treeDiff` n'affecte ni la structure ni l'ordre ni les filtres actifs.
- **FR-009** : `main/ws-transport.mjs` active `perMessageDeflate` avec `serverNoContextTakeover: false`, `clientNoContextTakeover: false`, `serverMaxWindowBits: 12`, `clientMaxWindowBits: 12`, et supporte le bootstrap 1-RTT (`?bootstrap=1&sinceRevision=...&thread=...`) poussant `{ t: 'boot', stations, tree, thread }` dès la connexion.
- **FR-010** : `renderer/ws-client.mjs`, `renderer/client.mjs` et `renderer/app.mjs` consomment le bootstrap 1-RTT WS au démarrage navigateur avec repli transparent sur les appels RPC classiques.
- **FR-011** : `renderer/navigation.mjs` applique de manière optimiste (< 16 ms, avec rollback sur erreur) les gestes locaux `foldLabel`, `foldGroup`, `foldProject`, `foldBusinessProject` et `markBranch`.

## 4. Critères de réussite mesurables (SC)

- **SC-001 (Poids premier chargement)** : Premier chargement navigateur <= **5 requêtes d'actifs statiques** et volume transféré réduit de **>= 50 %** par rapport à la `1.4.152` (de ~859 Kio à **< 380 Kio**).
- **SC-002 (Rechargement 0 `304`)** : Rechargement complet en Chromium réel : **<= 2 requêtes HTTP** (`index.html` uniquement hors WS/session), **0 revalidation `304`** sur les `.mjs`, et **< 3 Kio** transférés.
- **SC-003 (Lucide & Xterm)** : `vendor-bundle.js` sans `xterm.js` ni `diff.js`, `lucide-slim.js` < 60 Kio brut (vs 528 Kio), 0 icône manquante dans tous les tests navigateur.
- **SC-004 (Cache serveur `tree` 0 ms SQLite)** : Deux appels complets `api.tree()` consécutifs à révision inchangée n'exécutent la requête SQLite `store.tree()` qu'une seule fois.
- **SC-005 (Patch DOM chirurgical & `sameThreadView` O(1))** : Un `treeDiff` modifiant 1 agent ne recrée pas les autres nœuds DOM `.aRow` de la colonne ; `sameThreadView` résout par `deltaDigests` sans `JSON.stringify`.
- **SC-006 (Stale-while-revalidate IndexedDB)** : Ouverture d'un fil présent dans IndexedDB peint avant la réponse réseau, puis applique le `threadDelta` sans perte.
- **SC-007 (WS 1-RTT + compression contextuelle 16 Ko)** : Connexion `/bureau/ws?bootstrap=1` reçoit `{ t: 'boot', stations, tree, thread }` en 1 aller-retour ; 20 petites trames répétitives sur WS compressent mieux qu'avec `noContextTakeover: true`.
- **SC-008 (Optimisme sûr & non-régression)** : 0 régression sur `oxlint`, tous les tests unitaires, `make test-remise-portable`, `make test-remise-suivi`, et tous les parcours Playwright Chromium (`board-browser`, `code-browser`, `piece-browser`, `browser-journey`).
