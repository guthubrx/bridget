# Plan technique : `340-bureau-barre-laterale-libelles`

**Dépôt :** `/Users/moi/Nextcloud/10.Scripts/64.bridget` (branche `br-338-bureau-unifie`, `apps/bridget-desktop`)  
**Objectif :** Livrer la barre latérale à libellés hiérarchiques façon Gmail, le glisser-déposer précis (fils + dossiers), la multi-sélection par lot, la synchro continue T3 non destructive et la couche Projets métier multi-répertoires.

## 1. Couche stockage et migration (`main/store.mjs`, `PRAGMA user_version = 3`)

1. **Schéma additif (zéro casse sur `projects`, `groups_local`, `custody`, `transfer.mjs`, `parcel.mjs`) :**
   - `business_projects(id TEXT PRIMARY KEY, name TEXT NOT NULL, kairn_project TEXT DEFAULT '', settings TEXT NOT NULL DEFAULT '{}', collapsed INTEGER DEFAULT 0)`
   - Colonne sur `projects` : `business_project TEXT REFERENCES business_projects` (auto-rattachée 1:1 à l'ouverture d'un nouveau répertoire ; modifiable via `assignBusinessProject`).
   - `labels(id TEXT PRIMARY KEY, name TEXT NOT NULL, parent TEXT REFERENCES labels, sort_order INTEGER NOT NULL DEFAULT 0, collapsed INTEGER DEFAULT 0)`
   - `agent_labels(agent TEXT NOT NULL REFERENCES agents ON DELETE CASCADE, label TEXT NOT NULL REFERENCES labels ON DELETE CASCADE, source TEXT NOT NULL CHECK(source IN ('t3','manual')), sort_order INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(agent, label))`
   - Colonnes sur `agents` : `manual_label_override INTEGER NOT NULL DEFAULT 0`, `quick_access INTEGER NOT NULL DEFAULT 0`, `quick_access_order INTEGER NOT NULL DEFAULT 0`, `root_order INTEGER DEFAULT NULL`.
   - Index : `by_agent_label_order ON agent_labels(label, sort_order)`, `by_label_parent ON labels(parent, sort_order)`.

2. **Migration idempotente `user_version 2 -> 3` :**
   - Ajoute les colonnes manquantes sur `projects` et `agents` en vérifiant `PRAGMA table_info(...)` (idempotente même sur une base partiellement migrée).
   - Crée un `business_projects` par `projects` sans rattachement (1:1 initial, même nom et `kairnProject` copié si défini).
   - Parcourt `groups_local` en ordre topologique (parents avant enfants) et crée/fusionne dans `labels` par `(parent, fold(name))` : ainsi les 4 dossiers `Twinz` et les 5 dossiers `Tools` de répertoires différents fusionnent en un seul libellé global chacun, en préservant la hiérarchie (`Twinz > D3D`, `Twinz > DRP`, etc.).
   - Copie chaque `agents.groupId` vers `agent_labels` (`source = 't3'` si l'agent possède un fil dans `origins` avec `source='t3'`, sinon `'manual'`), avec `sort_order` plaçant pilotes/épinglés en tête.
   - Conserve `groups_local` intacte en secours (aucune destruction de table ni de message).

3. **Méthodes Store et contrats IPC (`main/store.mjs`, `main/service.mjs`, `main/server.mjs`, `preload.cjs`) :**
   - `tree()` retourne aussi `labels`, `agentLabels`, `businessProjects` (en plus de `projects`, `groups`, `agents`, `alerts`, `jobs`, `prefs`, `view`).
   - `label(data)` : créer/renommer/replier/déplacer un libellé (vérification anti-cycle stricte sur `parent`, calcul de `sort_order`).
   - `unlabel(id)` : dissoudre un libellé (remonte ses enfants au parent, retire ses rattachements dans `agent_labels`, sans jamais supprimer d'agent ni de conversation).
   - `setAgentLabels({agents, add, remove, replace, manual})` : poser/retirer des libellés sur 1 à 100 agents (multi-sélection ou menu Gmail), marque `manual_label_override = 1` si un libellé `t3` est retiré ou remplacé, vérifie que chaque agent ciblé est modifiable (`custody === 'active'`).
   - `reorderTree({parent, items, removeFromLabel, unclassify})` : applique l'ordre exact (`sort_order` / `root_order`) pour un conteneur (`parent = null` pour la racine, ou `labelId`), gère le déplacement précis d'un lot d'agents ou d'un dossier à l'index exact, la sortie d'un groupe vers la racine (`parent = null`) ou vers `Non classés` (`unclassify = true`), avec protection anti-cycle et transaction atomique unique.
   - `setQuickAccess({agents, value})` : ajoute ou retire 1 à 100 agents des Accès rapides manuels.
   - `businessProject({id, name, kairnProject, collapsed})` et `assignBusinessProject({project, businessProject})` : créer/modifier un Projet métier et rattacher un répertoire (`1 Répertoire -> 1 Projet`).
   - Toutes ces nouvelles commandes sont ajoutées à `modifying` dans `main/server.mjs` et exposées dans `preload.cjs`. Les 5 commandes purement d'organisation visuelle (`label`, `unlabel`, `setAgentLabels`, `reorderTree`, `setQuickAccess`) sont également autorisées aux navigateurs appairés (même portée que `editThread`, avec `manual: true` forcé côté `handleRemote`, sans accès disque, shell, compte ou droits) afin que le portail web `https://bridget.cartae.app/bureau/` offre le glisser-déposer, la multi-sélection et la gestion des dossiers ; `businessProject` et `assignBusinessProject` (qui peuvent changer la liaison Kairn) restent strictement locaux au poste propriétaire.

## 2. Synchronisation T3 continue non destructive (`main/archive.mjs`, `main/sync.mjs`)

- `Archive.classifyLabel(groupName)` : découpe `"Twinz / D3D"` sur `/` et crée/retrouve la chaîne dans `labels` globaux.
- À la création d'un agent importé (`bind`), rattache son libellé `t3` dans `agent_labels` (et synchronise `favorite = !!row.pin`).
- Sur un agent déjà importé (`row.imported`), si `syncTarget` voit un changement de groupe ou d'épingle côté T3 (via `row.group` / `row.pin` détecté dans `sync.mjs` / `archive.mjs`), et si `a.manual_label_override === 0` et `writable`, met à jour uniquement le rattachement `source = 't3'` dans `agent_labels` (en préservant 100 % des entrées `source = 'manual'`) et met à jour `favorite` !
- `sync.mjs` inclut `group` et `pin` dans `entry.stamp` (ou lors de la lecture des lignes modifiées) pour répliquer les déplacements de groupe / changements d'épingle faits dans T3 sans attendre un nouveau message !

## 3. Barre latérale arborescente, DnD précis et multi-sélection (`renderer/navigation.mjs`, `renderer/sidebar-dnd.mjs`, `renderer/shell.css`, `renderer/settings.mjs`)

1. **Module dédié `renderer/sidebar-dnd.mjs` (logique pure + câblage DnD & multi-sélection) :**
   - Regroupe le calcul d'ordre mixte d'un conteneur (`containerItems`), le calcul de zone de dépôt (50/50 sur un agent, 26/48/26 sur un dossier + spring-loaded folder 450 ms + blocage cycle), la capsule fantôme (`drag-ghost`) avec compteur de lot, `Alt`/`Option` copie multi-libellé, et la gestion `⌘`/`Ctrl` + clic, `Shift` + clic (sur l'ordre DOM visible), `Échap`.
   - Justifié dans `reuse-audit.md` pour garder `navigation.mjs` lisible et testable (Article XIX/XX).

2. **Rendu de la barre latérale (`renderer/navigation.mjs`, `renderer/shell.css`, `renderer/desktop.css`) :**
   - Remplace le bloc plat « Favoris » géant par :
     - **Bascule Dossiers / Projets** + **filtre Épinglés** (garde l'arbre intact).
     - **Barre contextuelle de multi-sélection** (`hidden` si `< 2` fils sélectionnés) : `N fils sélectionnés`, `Déplacer ▾`, `+ Libellé ▾`, `Créer un dossier`, `✕`.
     - **Section Accès rapides** repliable en haut, **`hidden` quand vide**.
     - **Arborescence à traits verticaux continus + coches horizontales** (`::before`/`::after`, indentation plafonnée au niveau 4), chevrons SVG nets, petits **badges de répertoire** (`73`, `74`, `64`, `IR`, `KR`...) avec teintes douces compatibles clair/sombre, compteurs sur dossiers (masqués si 0), épingle + état en cours à droite, compteur de multi-libellé si `> 1`.
     - **Section Non classés** repliée par défaut en bas (regroupée par répertoire, zone de dépôt pour déclasser un fil).
     - **Menu contextuel unifié** (1 fil ou lot de N fils) : cases à cocher `Libellés` (façon Gmail, état indéterminé sur lot hétérogène), `Créer un dossier avec...`, `Épingler`, `Accès rapides`, `Retirer de ce dossier` (séparé d'`Archiver`).
   - En mode **rail étroit** (`.is-navrail`) et mode **recherche** (`#find`) : zéro régression, l'arborescence et la recherche restent parfaitement exploitables.

3. **Projets métier multi-répertoires (`renderer/settings.mjs` + accès rapide depuis vue Projets) :**
   - Dans `Paramètres -> Projet et liaisons` (et depuis un bouton « Projets et répertoires » en vue Projets), permettre de créer/renommer un Projet métier, y rattacher des répertoires (`1 Répertoire -> 1 Projet`) et renseigner le projet Kairn commun (utilisé par `links.mjs` en repli si le répertoire n'a pas de `kairnProject` propre).

## 4. Stratégie de vérification et livraison
- Tests unitaires Node (`test/labels.test.mjs`, `test/archive.test.mjs`, `test/sync.test.mjs`, `test/store.test.mjs`, `test/network.test.mjs`).
- `npm run lint` (`oxlint --deny-warnings`) + `npm test` + parcours navigateur (`test/browser.mjs` + test Playwright dédié sur DnD, multi-sélection et `audit_ecran.py` clair/sombre/rail).
- Contre-revue adverse (fournisseur différent via Bridget) + phase Converge + livraison sur `br-338-bureau-unifie`, assemblage et déploiement sur Cartae, Mac et M1, puis ménage Phase 9.
