# Plan technique et modèle de données : `340-bureau-barre-laterale-libelles` (Lot 3 — SpecKit uniquement)

**Portée :** Plan, recherche, modèle de données, audit de réutilisation et tâches uniquement. **Aucune implémentation dans cette passe** (en attente de fin des travaux parallèles sur les groupes).

## Architecture cible
1. **Couche stockage (`apps/bridget-desktop/main/store.mjs` + migration `PRAGMA user_version = 3`)**
   - `business_projects(id TEXT PRIMARY KEY, name TEXT NOT NULL, kairn_project TEXT, settings TEXT NOT NULL DEFAULT '{}', collapsed INTEGER DEFAULT 0)`
   - Colonne `business_project TEXT REFERENCES business_projects` sur `projects` (`1 Projet métier -> N Répertoires`, `1 Répertoire -> au plus 1 Projet métier`). Création automatique 1:1 à l'ouverture d'un nouveau répertoire.
   - `labels(id TEXT PRIMARY KEY, name TEXT NOT NULL, parent TEXT REFERENCES labels, sort_order INTEGER DEFAULT 0, collapsed INTEGER DEFAULT 0)` (libellés globaux hiérarchiques, contrainte anti-cycle applicative).
   - `agent_labels(agent TEXT NOT NULL REFERENCES agents ON DELETE CASCADE, label TEXT NOT NULL REFERENCES labels ON DELETE CASCADE, source TEXT NOT NULL CHECK(source IN ('t3','manual')), PRIMARY KEY(agent, label))`
   - Colonnes sur `agents` : `manual_label_override INTEGER DEFAULT 0`, `quick_access INTEGER DEFAULT 0`, `quick_access_order INTEGER DEFAULT 0`.
   - **Migration idempotente `user_version 2 -> 3` :**
     - Convertit chaque `groups_local` existant en `labels` globaux en fusionnant les chaînes de noms identiques (`Twinz`, `Twinz > D3D`, `Tools`, etc.) entre répertoires ;
     - Copie `agents.groupId` dans `agent_labels` (`source = 't3'` si le fil vient de `origins`, sinon `'manual'`) ;
     - Conserve les tables legacy en lecture de secours le temps d'une version pour rollback sûr, sans jamais supprimer un message ni un réglage.

2. **Synchronisation T3 continue (`apps/bridget-desktop/main/archive.mjs`)**
   - Découpe `"Twinz / D3D"` en chaîne de libellés globaux `Twinz` -> `D3D` (création idempotente à la demande).
   - À chaque passage de synchro : si `manual_label_override === 0`, met à jour l'entrée `source = 't3'` dans `agent_labels` et l'épingle (`agents.favorite` / `threads.favorite`) ; ne touche jamais aux lignes `source = 'manual'`.
   - Dès que l'utilisateur déplace ou coche/décoche manuellement un libellé dans Bridget Desktop, `manual_label_override = 1` protège son classement.

3. **Rendu barre latérale (`apps/bridget-desktop/renderer/navigation.mjs`, `shell.css`, `desktop.css`)**
   - Utilise les jetons `theme-kit` 1.4.0 (`--canvas`, `--sidebar`, `--border`, `--text-strong`, `--muted`).
   - En-tête de barre : bascule segmentée `Dossiers` (défaut) / `Projets` + bouton filtre `Épinglés` (conserve la structure en arbre).
   - Section `Accès rapides` en haut : **masquée (`hidden`) quand vide**, alimentée uniquement par action manuelle « Ajouter aux accès rapides ».
   - Arborescence en traits verticaux continus + petits raccords horizontaux (`::before`/`::after` CSS purs, indentation plafonnée visuellement au niveau 4), compteur discret sur les dossiers fermés, repère court de répertoire (`73`, `74`, `64`) à gauche des agents, épingle et pastille d'état à droite.
   - Section `Non classés` repliée par défaut en bas (regroupée par Projet/Répertoire).
   - Menu contextuel d'un agent dans un libellé : `Libellés…` (cases à cocher multi-libellés façon Gmail), `Retirer de ce dossier`, `Ajouter aux accès rapides`, `Épingler`, séparés visuellement de `Archiver`.

## Reuse-audit (`PASS`)
| Besoin | Existant trouvé | Décision | Justification |
|---|---|---|---|
| Base SQLite + transactions | `main/store.mjs` (`PRAGMA user_version=2`) | **REUTILISER** | Incrémenter vers `user_version=3` avec migration idempotente |
| Import groupes T3 | `main/archive.mjs` (`classify()`) | **REUTILISER** | Étendre pour résoudre les libellés globaux avec `source='t3'` |
| Rendu barre latérale & rail | `renderer/navigation.mjs` + `app-shell-kit` | **REUTILISER** | Conserver le DOM unique rail/étendu d'`app-shell-kit` |
| Contrôleur de grammaire | `@guthubrx/grammaire-kit` + `audit_ecran.py` | **REUTILISER** | Contrôler 0 compteur `(0)` et 0 doublon d'action |

### Gate avant tasks
- [x] Recherche d'existant effectuée
- [x] Zéro duplication non arbitrée
- [x] Statut : **APPROVED** (artefacts uniquement ; implémentation bloquée volontairement par consigne utilisateur jusqu'à fin des travaux groupes)
