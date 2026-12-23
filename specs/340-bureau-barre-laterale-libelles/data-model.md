# Modèle de données : `340-bureau-barre-laterale-libelles` (`PRAGMA user_version = 3`)

## Nouvelles tables SQLite (`apps/bridget-desktop/main/store.mjs`)

```sql
CREATE TABLE IF NOT EXISTS business_projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kairn_project TEXT NOT NULL DEFAULT '',
  settings TEXT NOT NULL DEFAULT '{}',
  collapsed INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS labels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  parent TEXT REFERENCES labels,
  sort_order INTEGER NOT NULL DEFAULT 0,
  collapsed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS by_label_parent ON labels(parent, sort_order);

CREATE TABLE IF NOT EXISTS agent_labels (
  agent TEXT NOT NULL REFERENCES agents ON DELETE CASCADE,
  label TEXT NOT NULL REFERENCES labels ON DELETE CASCADE,
  source TEXT NOT NULL CHECK(source IN ('t3', 'manual')),
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(agent, label)
);
CREATE INDEX IF NOT EXISTS by_agent_label_order ON agent_labels(label, sort_order);
```

## Colonnes additives sur tables existantes

- `projects`:
  - `business_project TEXT REFERENCES business_projects` (relation `N Répertoires -> 1 Projet métier`, `1 Répertoire -> au plus 1 Projet métier`).
- `agents`:
  - `manual_label_override INTEGER NOT NULL DEFAULT 0` (vaut `1` dès que l'utilisateur déplace, retire ou reclassifie un libellé `t3` dans Bridget ; empêche la synchro T3 d'écraser ce choix).
  - `quick_access INTEGER NOT NULL DEFAULT 0` (raccourci manuel en haut de la barre latérale).
  - `quick_access_order INTEGER NOT NULL DEFAULT 0`.
  - `root_order INTEGER DEFAULT NULL` (non nul lorsqu'un fil a été sorti de son groupe par glisser-déposer et placé explicitement entre deux dossiers racines).

## Règles d'invariant

1. **Anti-cycle sur `labels.parent`** : toute création ou déplacement de libellé vérifie en remontant la chaîne `parent` qu'on ne rencontre jamais `id` (profondeur bornée à 24).
2. **Unicité de nom par parent (insensible à la casse/accents)** : lors de la migration `groups_local -> labels` et de la synchro T3 (`classifyLabel`), deux groupes de même chaîne (`Twinz` sur `73.parix` et `Twinz` sur `64.bridget`) fusionnent dans le même `labels.id`.
3. **Ordre unifié par conteneur (`parent = null` ou `labelId`)** : `labels.sort_order`, `agent_labels.sort_order` et `agents.root_order` partagent une numérotation pas de 10 (`10, 20, 30...`) renumérotée atomiquement à chaque `reorderTree`.
4. **Coexistence synchro T3 (`source = 't3'`) et manuel (`source = 'manual'`)** :
   - La synchro T3 ne modifie/remplace que les lignes `source = 't3'` des agents dont `manual_label_override = 0` et `custody = 'active'`.
   - Les lignes `source = 'manual'` ne sont jamais touchées par la synchro T3.
