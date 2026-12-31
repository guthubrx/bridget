# Tâches d'implémentation : Spec 369 (Option C complète)

## Axe 1 : Disque, FTS5 externe et purge réelle des vieilles étapes

- [x] **T001** [P1] Migrer FTS5 vers `content='messages', content_rowid='id'` sans `role='integration'` dans `main/store.mjs`, `main/history.mjs` et ajouter `optimizeFts()` + détection `ftsLegacy` dans `main/retention.mjs`.
- [x] **T002** [P1] Étendre `main/retention.mjs` : purge réelle des `steps` techniques anciens (sous-agents > 2 j, fils archivés/inactifs > délai configurable, pré-compaction > 2 j) avec protection stricte (`note`, `assistant_message`, `checkpoint`, `compaction`, échecs, `html_render`, délégations, `step_images`), conservation de `turns.stamp` + `prunedSteps`, budget 10 % de charge (40k/200k étapes) et `incremental_vacuum` backlog continu dans `main/server.mjs`.

## Axe 2 : Réseau ultime (Code-splitting, pavés > 64 Ko, Archivés à la demande)

- [x] **T003** [P1] Ajouter le découpage paresseux (`esbuild --splitting`) dans `scripts/build.mjs`, le routage immuable `./chunk-*.mjs` dans `main/web.mjs`, et le chargement dynamique à la demande de `settings.mjs` et `overview.mjs` dans `renderer/app.mjs`.
- [x] **T004** [P1] Implémenter la troncature des messages > 64 Ko en mode `compactEvents: true` (`main/service.mjs`), la commande `messageBody` (`main/service.mjs`, `main/network.mjs`, `preload.cjs`, `main/server.mjs`, `main/peers.mjs`) et le bouton « Lire la suite » dans `renderer/conversation.mjs`.
- [x] **T005** [P1] Ajouter `excludeArchived` sur `api.tree()` (`main/store.mjs`, `main/server.mjs`), `api.archivedAgents({ offset, limit })` (`main/service.mjs`, `main/network.mjs`, `preload.cjs`, `main/server.mjs`, `main/peers.mjs`), et la section dépliable paginée « Archivés (N) » dans `renderer/navigation.mjs`.

## Axe 3 : Tableau de bord Stockage, nettoyage worktrees gouverné et classement doux « Au calme »

- [x] **T006** [P1] Créer `main/worktree-cleanup.mjs` (inspection + retrait gouverné sans `--force` des worktrees fusionnés/propres > 24 h) et l'exposer via `storageMaintenance` (`worktrees` / `cleanWorktree` / `optimizeFts`).
- [x] **T007** [P1] Enrichir le tableau de bord « Stockage et hygiène » dans `renderer/settings.mjs` (répartition réelle, alerte/action FTS5, réglages conservation/étapes/Au calme, inspecteur/nettoyage worktrees) et implémenter la section repliée « Au calme » dans `renderer/navigation.mjs`.

## Validation complète

- [x] **T008** [P1] Écrire `apps/bridget-desktop/test/storage-hygiene-369.test.mjs` couvrant SC-001 à SC-008, exécuter `npm run assets`, `npm run lint`, tous les tests unitaires/E2E, les 4 parcours Playwright et `make test-remise-portable` + `make test-remise-suivi`.
