# Modèle de données 381 : Terminaux libres

## Principe (Article XIX / XX)
**Zéro nouvelle table SQLite, zéro migration de schéma.** Toute la fonctionnalité s'appuie sur les tables existantes `projects`, `agents`, `threads`, `messages`, `jobs`, `incoming`, `files`.

## Espace système « Terminaux » dans `projects`
Créé à la demande par `store.ensureTerminalSpace(rootDir)` :
- `name` : `'Terminaux'`
- `root` : `join(dataDir, 'terminaux')` (répertoire privé mode `0700`, garanti hors dépôt Git)
- `common` : identique à `root`
- `identity` : UUID stable généré une seule fois et réutilisé à chaque ouverture
- `settings` (JSON) : `{ "bridget": true, "terminalSpace": true, "readOnly": true }`
- Helper pur : `isTerminalSpace(project) => Boolean(project?.settings?.terminalSpace)`

## Invariants de données
1. Un seul espace système `terminalSpace` existe au maximum dans `desktop.db` (recherché par `json_extract(settings, '$.terminalSpace') = 1` ou `root = rootDir`).
2. Dans cet espace, seuls des agents `kind = 'contact'` (sessions CLI vivantes rattachées par `agent_id` UUID) sont autorisés. Toute création d'agent `auto` ou `local` dans cet espace est refusée côté `store.mjs` et masquée côté UI.
3. Un déplacement depuis l'espace `terminalSpace` vers un vrai projet met à jour dans la même transaction :
   - `agents.project` (et `groupId = NULL`),
   - `threads.project` (avec `version = version + 1`) pour les fils de cet agent,
   - `jobs.project` pour les jobs de ces fils,
   - `incoming.project` (avec protection de clé primaire `OR IGNORE` / suppression doublon),
   - `files.project` pour les fichiers liés à ces fils.
4. Aucune modification de schéma dans `bridget.db` (daemon Rust) : compatibilité totale avec le rollback.
