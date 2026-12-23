# Spécification : Barre latérale à libellés hiérarchiques et projets multi-répertoires (`340-bureau-barre-laterale-libelles`)

**Statut :** Draft (artefacts SpecKit uniquement, arrêt demandé avant implémentation)  
**Dépôt :** `/Users/moi/Nextcloud/10.Scripts/64.bridget` (branche `br-338-bureau-unifie`, dossier `apps/bridget-desktop`)  
**Lot couvert :** Lot 3 (spécification, plan, audit existant, tâches et analyse uniquement — implémentation reportée après fin des travaux parallèles sur les groupes)  
**Dépendances :** `339-bureau-lecture-compositeur` (système visuel `theme-kit` 1.4.0), travaux parallèles en cours sur les groupes  

## Phase 0 : Demande initiale, reformulation et portée

- **Demande initiale :** Reproduire et dépasser le confort d'organisation de la barre latérale T3 dans Bridget Desktop : vrais dossiers de dossiers à profondeur libre (sans ruser avec des `/` dans les noms), modèle de libellés hiérarchiques façon Gmail (un agent peut porter plusieurs libellés si besoin, ex. `bridget desktop` dans `Twinz` et `Tools`), séparation entre Projet métier (1 à N répertoires) et Répertoire disque (1 répertoire appartient à 1 seul projet), fin du mur plat de 39 favoris en haut, arborescence graphique à traits verticaux et raccords horizontaux, et synchro continue depuis T3 sans écraser les classements manuels.
- **Portée explicite de cette passe :** Produire les artefacts SpecKit complets et prêts à exécuter (`spec.md`, `plan.md`, `research.md`, `data-model.md`, `reuse-audit.md`, `tasks.md`, analyse) et **s'arrêter strictement avant l'implémentation**.

## Scénarios utilisateurs et exigences

### US1 (P1) : Libellés hiérarchiques façon Gmail à profondeur libre
En tant qu'utilisateur organisant des dizaines d'agents sur plusieurs domaines (`Twinz > D3D > Voirie`, `Tools`, `Sncf`, `System`), je veux de vrais dossiers imbriquables sans convention de nommage avec `/`, avec possibilité de poser plusieurs libellés sur un même agent transverse.

**Exigences fonctionnelles :**
- **FR-001 :** Les libellés (`labels`) sont globaux (indépendants d'un unique répertoire) et hiérarchiques (`parent_id` récursif, profondeur libre, avec protection anti-cycle).
- **FR-002 :** Un agent peut être rattaché à 0, 1 ou N libellés (`agent_labels`), avec traçabilité de l'origine (`source: 't3' | 'manual'`). Par défaut, glisser-déposer un agent d'un libellé à un autre déplace son rattachement ; un menu « Libellés… » à cases à cocher permet d'ajouter/retirer plusieurs libellés façon Gmail.
- **FR-003 :** Le menu contextuel distingue explicitement « Retirer de ce dossier » (enlève uniquement le libellé courant) de « Archiver » / « Supprimer ».

### US2 (P1) : Synchronisation continue des groupes et épingles T3 sans écraser Bridget
En tant qu'utilisateur continuant à utiliser T3 pendant la transition, je veux que les groupes T3 (`"Twinz / D3D"`) et leurs évolutions soient automatiquement traduits en vrais libellés imbriqués (`Twinz > D3D`), sans jamais détruire mes sous-dossiers niveau 3 ni mes libellés manuels posés dans Bridget.

**Exigences fonctionnelles :**
- **FR-004 :** À la frontière d'import T3 (`archive.mjs`), les noms de groupes contenant `/` sont découpés en chaîne hiérarchique de libellés (`Twinz` -> `D3D`).
- **FR-005 :** La synchro continue met à jour le libellé `source = 't3'` et l'état d'épingle d'un fil quand il change dans T3, **uniquement** si l'utilisateur n'a pas repris manuellement ce classement dans Bridget (`manual_label_override`). Les libellés `source = 'manual'` ne sont jamais supprimés par la synchro.
- **FR-006 :** Une migration idempotente de `desktop.db` fusionne les anciens dossiers dupliqués par répertoire (`Twinz` éclaté sur 4 projets, `Tools` sur 5 projets) en libellés globaux uniques, sans aucune perte de messages, réglages ou historique.

### US3 (P1) : Épingles à leur place, filtre « Épinglés » et zone « Accès rapides » manuelle
En tant qu'utilisateur ayant 39 fils épinglés, je ne veux plus qu'une liste plate « Favoris » masque toute mon arborescence.

**Exigences fonctionnelles :**
- **FR-007 :** Les agents épinglés (y compris les épingles synchronisées de T3) restent dans leur dossier/libellé, simplement triés en tête avec une icône d'épingle discrète.
- **FR-008 :** Un filtre rapide « Épinglés » dans la barre latérale filtre l'arborescence sur place (n'affiche que les branches contenant au moins un agent épinglé, en gardant les dossiers).
- **FR-009 :** Une petite section « Accès rapides » repliable et manuelle en haut de la barre permet d'épingler 3 à 5 raccourcis transverses choisis à la main ; elle reste **totalement masquée lorsqu'elle est vide**.

### US4 (P1) : Arborescence visuelle soignée et section « Non classés » maîtrisée
En tant qu'utilisateur naviguant rapidement entre 600+ conversations, je veux une lecture immédiate de la hiérarchie, du dépôt d'origine et de l'état de chaque agent.

**Exigences fonctionnelles :**
- **FR-010 :** L'arborescence s'affiche avec un **trait vertical continu** à chaque niveau et de **petits raccords horizontaux** vers chaque sous-dossier et chaque agent (indentation plafonnée visuellement au-delà du niveau 4 pour préserver la lisibilité en 260-300 px), avec compteurs sur les dossiers fermés, pastilles d'état à droite et repère court du répertoire à gauche (`73`, `74`, `64`...).
- **FR-011 :** Les agents sans libellé (ex. les 548 fils hors groupe de T3) vivent dans une section **« Non classés » repliée par défaut** en bas de la barre (regroupés par projet/répertoire et toujours accessibles instantanément via `⌘K`).
- **FR-012 :** Une bascule discrète en haut de la barre permet de passer entre la vue par défaut **Dossiers (Libellés)** et la vue **Projets / Répertoires**.

### US5 (P2) : Séparation Projet métier et Répertoire disque (`1 Projet -> N Répertoires`, `1 Répertoire -> 1 Projet`)
En tant que créateur de projets couvrant plusieurs dépôts Git (`73.parix` et `74.parix-recherche-voirie` dans `Twinz`), je veux regrouper plusieurs répertoires sous un même Projet métier sans ambiguïté d'appartenance.

**Exigences fonctionnelles :**
- **FR-013 :** Une couche légère `business_projects` regroupe 1 à N entrées de `projects` (répertoires techniques sur disque). Chaque répertoire technique appartient au plus à **un seul** Projet métier (`business_project_id` nullable ou unique par répertoire, créé automatiquement 1:1 à l'ouverture d'un nouveau répertoire pour zéro friction).
- **FR-014 :** L'exécution d'un agent, Git, le terminal, les fichiers locaux, Iris et les droits Bridget restent ancrés au **Répertoire disque** (`projects.root`). Le **Projet métier** porte le nom regroupé, les réglages partagés et la liaison Kairn commune.

## Critères de réussite mesurables (à vérifier lors de l'implémentation future)
- **SC-001 :** Migration idempotente testée sur une copie de `desktop.db` réelle (604 fils, 30 répertoires) : 0 message perdu, fusion complète des doublons `Twinz` et `Tools`, section `Non classés` repliée par défaut.
- **SC-002 :** Test de synchro T3 continue prouvant qu'un déplacement dans T3 met à jour un rattachement `t3` sans toucher aux libellés `manual`.
- **SC-003 :** Contrôle `grammaire-ui` (`audit_ecran.py`) à `0 FAIL` en modes étendu et rail réduit, sombre et clair.
