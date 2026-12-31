# Spec 369 : Hygiène disque, réseau ultime et classement doux du Bureau (Option C)

**Branche** : `br-20261231-hygiene-stockage-totale`
**Lot Kairn** : `br-20261231-hygiene-stockage-totale` (parent `BR-C10-BUREAU`)
**Date** : 31 décembre 2026

## Objectif

Porter Bridget Desktop au meilleur niveau sur les trois axes validés avec François (Option C complète) :
1. **Axe 1 (Disque et SQLite)** : supprimer le doublon FTS5 (`search_content`, 1,39 Gio) via table externe `content='messages'`, exclure les enveloppes techniques `role='integration'` de l'index trigrammes tout en gardant 100 % des messages humains, réponses et fils archivés recherchables, et introduire la purge réelle des vieilles étapes techniques `steps` (sous-agents > 2 j, fils archivés/inactifs > délai, sorties pré-compaction > 2 j) à 10 % de charge avec `incremental_vacuum` continu et anti-réimportation par conservation de `turns.stamp`.
2. **Axe 2 (Réseau ultime)** : découper le cœur web (`esbuild --splitting`) pour charger les écrans secondaires lourds (`settings`, `overview`, `history`, `branches`) à la demande (< 300 Ko brotli de bundles au 1er chargement), tronquer à la volée les pavés texte > 64 Ko avec bouton « Lire la suite » (`api.messageBody`), et proposer une section « Archivés » dépliable et paginée à la demande (`excludeArchived` + `api.archivedAgents`).
3. **Axe 3 (Hygiène produit)** : enrichir les Paramètres avec un tableau de bord clair « Stockage et hygiène » (répartition réelle, bouton « Optimiser l'index », réglages de conservation), ajouter le nettoyage gouverné des worktrees Git fusionnés et propres (gardes strictes sans `--force`), et proposer un classement doux optionnel « Au calme » pour les fils temporaires inactifs (en protégeant strictement agents permanents, pilotes, épinglés, accès rapides et veille).

## Invariants absolus (zéro régression)

- Ne jamais supprimer ni altérer `messages`, `threads`, `agents`, `projects`, `turns` (`turns.stamp` intact), `files`, `spoken_briefs`, `pronunciations`, `silenio_*` ni `jobs`.
- Ne jamais supprimer une étape `steps` protégée : `note`, `assistant_message`, `checkpoint`, `compaction`, statuts `failed`/`interrupted`/`rolled_back`, visuels `t3-code.html_render`, délégations Bridget (`anchors.mjs`), ni aucune étape référencée par `step_images`.
- Conserver `script-src 'self';` strict et la compatibilité totale avec les tests Playwright et la suite portable CI (`make test-remise-portable`).
- Ne jamais supprimer un worktree sale, non fusionné, principal ou modifié depuis moins de 24 h.
- Ne jamais auto-classer un agent permanent (`lifetime='persistent'`), pilote, épinglé, en accès rapide, en veille, avec brouillon ou non lu.

## Critères de réussite mesurables

- **SC-001 (FTS5 externe)** : sur une base neuve ou après `optimizeFts`, `search` utilise `content='messages', content_rowid='id'` (table `search_content` absente), exclut `role='integration'`, et retrouve 100 % des messages `user`/`assistant` (archivés compris).
- **SC-002 (Purge réelle `steps` + anti-réimportation)** : les vieilles étapes techniques non protégées des sous-agents (> 2 j), fils archivés/inactifs (> délai) et sorties pré-compaction (> 2 j) sont supprimées ou expirées ; `outputs` libéré par trigger ; `turns.stamp` intact + compteur `prunedSteps` ; étapes protégées et `step_images` intacts.
- **SC-003 (Budget charge 10 % + vacuum)** : `runRetention` progresse par tranches bornées sans bloquer, traite jusqu'à 40 000 (auto) / 200 000 (manuel) étapes par passage et libère les pages `freelist` via `incremental_vacuum`.
- **SC-004 (Code-splitting web)** : les écrans secondaires (`settings`, `overview`, `history`) sont générés en morceaux immuables séparés chargés au clic ; les bundles initiaux pèsent < 310 Ko brotli (gain mesurable vs 386 Ko en `1.4.156`).
- **SC-005 (Pavés > 64 Ko)** : en mode `compactEvents: true`, un message de 120 Ko arrive tronqué à 64 Ko avec `bodyTruncated: true`, et « Lire la suite » charge le texte intégral via `api.messageBody`.
- **SC-006 (Archivés à la demande)** : `api.tree({ excludeArchived: true })` exclut les agents sans fil actif ayant des archives, retourne `archivedAgentsCount`, et `api.archivedAgents({ offset, limit })` les pagine proprement ; la section « Archivés » apparaît dépliable dans la colonne.
- **SC-007 (Nettoyage worktrees gouverné)** : liste les worktrees fusionnés/propres vs conservés (avec raison explicite), refuse tout worktree sale ou non fusionné, et retire proprement un worktree éligible sans `--force`.
- **SC-008 (Classement doux « Au calme » + UI Stockage)** : les fils temporaires inactifs > `autoSettleDays` sont regroupés dans « Au calme », jamais les permanents/pilotes/épinglés ; le tableau de bord Stockage affiche la répartition réelle, l'alerte FTS5 legacy et les actions.
