# Modèle de données : Lot 1 (`346-temps-reel-rayonx-retention`)

## 1. Paramètres SQLite (`apps/bridget-desktop/main/store.mjs`)

- **Nouvelles bases** (avant création de la première table) :
  - `PRAGMA auto_vacuum=INCREMENTAL;`
- **Toutes les bases à l'ouverture** :
  - `PRAGMA foreign_keys=ON;`
  - `PRAGMA journal_mode=WAL;`
  - `PRAGMA busy_timeout=3000;`
  - `PRAGMA synchronous=FULL;` (conservé pour respecter le contrat de durabilité de `main/checkpoint.mjs` et `test/sync.test.mjs:455`, la recopie WAL étant déjà déportée en `Worker` par `followJournal`)
  - `PRAGMA temp_store=MEMORY;`
  - `PRAGMA cache_size=-32768;` (cache de pages porté de 2 Mio à 32 Mio pour accélérer les lectures d'index sur 19 Gio)
  - `PRAGMA journal_size_limit=67108864;` (64 Mio max pour le fichier `-wal` après recopie)
- **Index partiel d'entretien ajouté (idempotent)** :
  - `CREATE INDEX IF NOT EXISTS by_step_time ON steps(time);` (évite tout balayage complet de `steps` lors de la recherche des étapes antérieures au seuil de rétention)
  - `CREATE INDEX IF NOT EXISTS by_job_cleanup ON jobs(kind, phase, ended) WHERE kind='delegate';` (cible instantanément les sous-agents éphémères terminés éligibles)

## 2. Préférences utilisateur (`prefs` clé `'prefs'`)

Extension rétrocompatible dans `safeSettings` (`main/service.mjs`) :
- `retentionDays` : entier parmi `{1, 7, 30}`, valeur par défaut `7`.

État du dernier passage conservé dans `prefs` clé `'retention:last'` :
```json
{
  "ranAt": 1798272000000,
  "retentionDays": 7,
  "expiredSteps": 420,
  "freedOutputBytes": 18450944,
  "purgedDelegateJobs": 85,
  "purgedAgentNames": 3100,
  "purgedAgentPids": 1400,
  "vacuumedPages": 256,
  "dbBytes": 19327352832,
  "reclaimableBytes": 18450944,
  "autoVacuumMode": 0,
  "durationMs": 38
}
```

## 3. Témoin compact d'étape expirée (`outputs` / `steps`)

Lorsqu'une sortie brute de `steps` dépasse `4096` octets compressés et franchit l'âge `retentionDays`, son blob dans `outputs` est remplacé par un témoin unique partagé par taille/date ou par étape :
```json
{
  "expired": true,
  "retentionDays": 7,
  "purgedAt": 1798272000000,
  "compressedBytes": 65536,
  "notice": "Sortie technique brute purgée automatiquement selon votre règle de conservation (7 jours). Les messages et réponses de la conversation sont intégralement conservés."
}
```
Invariant strict : aucune ligne de `messages`, `threads`, `agents`, `projects`, `business_projects`, `labels`, `files`, `spoken_briefs`, `pronunciations` ou `silenio_*` n'est jamais modifiée ni supprimée par la rétention.

## 4. Traces de performance « Rayon X » (`<dir>/traces.jsonl` + anneau mémoire)

Enregistrement JSONL (1 ligne = 1 événement, sans aucun contenu de message ni secret) :
```json
{
  "ts": 1798272001234,
  "kind": "rpc",
  "name": "thread",
  "station": "monordinateur",
  "remote": false,
  "durationMs": 4.2,
  "checkpointWaitMs": 0,
  "ok": true
}
```
Jalons agrégés par mission (`jobTrace` en mémoire et persistés à la transition de phase dans `traces.jsonl` avec `kind: "job"`) :
- `key` : identifiant de `jobs.key`
- `station` : identifiant du poste
- `createdAt`, `emittedAt`, `acceptedAt`, `firstChunkAt`, `finishedAt`
- `ttftMs` : `firstChunkAt - emittedAt` (si streaming observé)
- `totalMs` : `finishedAt - (emittedAt || createdAt)`
- `inspectCount`, `lastInspectMs`, `peerLatencyMs`
