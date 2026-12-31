# Audit de réutilisation de l'existant (`reuse-audit.md`) : Spec 367

**Statut** : `READY`
**Date** : 2026-12-31
**Plan audité** : `/Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20261231-fluidite-instantanee/specs/367-fluidite-instantanee-bureau/plan.md`

## 1. Inventaire des éléments du plan vs existant

| Élément proposé | Recherche effectuée (`rg` / lecture) | Existant trouvé (`fichier:ligne`) | Décision | Justification |
|---|---|---|---|---|
| Extraction `lucide-slim.js`, allégement `app-bundle.css` / `vendor-bundle.js`, build `app-core.mjs` | `scripts/build.mjs:134-154` | `scripts/build.mjs` génère déjà `app-bundle.css` et `vendor-bundle.js` | `REUTILISER` | Étendre directement `scripts/build.mjs` ; 0 nouveau script de build séparé. |
| Service `app-core.mjs?v=<hash12>` et shims tests | `main/web.mjs:330-375` | `main/web.mjs` sert déjà les bundles versionnés `immutable` | `REUTILISER` | Étendre directement `main/web.mjs`. |
| Chargement lazy `diff.js` | `rg "Diff\." renderer/` | `renderer/code-reader.mjs:123` (seul appel) | `REUTILISER` | Ajouter `ensureDiff()` directement dans `renderer/code-reader.mjs`. |
| Préchargement au survol | `rg "anticipate\(" renderer/` | `renderer/tiles.mjs:216`, `renderer/mosaic.mjs:438` | `REUTILISER` | Réutiliser `anticipate()` existant depuis `navigation.mjs` sur `pointerover` (90 ms) et lui passer `compactEvents: true`. |
| Affichage stale-while-revalidate IndexedDB | `renderer/read-cache.mjs:165-185`, `renderer/app.mjs:205-240` | `readCachedThread` existe déjà dans `read-cache.mjs` | `REUTILISER` | Brancher directement `readCachedThread` dans `showView()` de `renderer/app.mjs`. |
| Cache serveur `tree` 0 ms SQLite | `main/server.mjs:62-68, 179-212` | `treeHistory` existe déjà dans `server.mjs` | `REUTILISER` | Étendre le court-circuit existant dans `server.mjs` aux appels complets `api.tree()` à révision identique. |
| `sameThreadView` O(1) via `deltaDigests` | `renderer/app.mjs:165-172` | `deltaDigests` déjà calculés et transmis par `server.mjs` | `REUTILISER` | Comparer directement `deltaDigests` dans `sameThreadView`. |
| Patch DOM chirurgical de la colonne | `renderer/navigation.mjs:350-415`, `renderer/read-cache.mjs:31-73` | `applyTreeResponse` dans `read-cache.mjs`, `person()` dans `navigation.mjs` | `REUTILISER` | Enrichir le retour de `applyTreeResponse` et ajouter `patchNavigationAgents` dans `navigation.mjs`. |
| Bootstrap WS 1-RTT et compression contextuelle 16 Ko | `main/ws-transport.mjs:21-31`, `renderer/ws-client.mjs` | `attachWebSocketPortal` et `createWsTransport` existent déjà | `REUTILISER` | Étendre directement les deux modules WS existants. |
| Gestes optimistes repli dossier, lu/non lu, transmission | `renderer/navigation.mjs:1610-1645`, `renderer/conversation.mjs:1139` | `foldHere`, `showSending`, `markBranch` existent déjà | `REUTILISER` | Étendre directement les handlers existants sans nouvelle couche d'état. |
| Suite de tests et mesures Spec 367 | `test/mobile-bandwidth.test.mjs` | Suite dédiée Spec 366 existante | `CREER` | Créer `test/instant-fluidity.test.mjs` pour isoler clairement les mesures et critères SC-001 à SC-008 de la Spec 367. |

## 2. Dépendances externes
- **Nouvelles dépendances npm ajoutées** : **0** (`esbuild` est utilisé comme outil de build local optionnel lorsqu'il est présent sur la machine de build, avec repli gracieux vers `app.mjs` sans `esbuild`).

## 3. Gate avant tasks
- [x] Chaque élément du plan a fait l'objet d'une recherche dans le dépôt
- [x] 100 % des modules runtime réutilisent les fichiers existants (0 nouveau fichier runtime créé)
- [x] 0 nouvelle dépendance npm ajoutée
- [x] Statut `READY` vérifié pour générer `tasks.md`
