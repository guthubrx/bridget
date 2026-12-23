# Spécification : Barre latérale à libellés hiérarchiques, glisser-déposer précis, multi-sélection et projets multi-répertoires (`340-bureau-barre-laterale-libelles`)

**Statut :** En exécution (`$my-specify-all go` validé par François après validation de la maquette interactive autonome `/Users/moi/Documents/Bridget Desktop/Bridget Desktop - Arborescence et Libelles.html`)  
**Dépôt :** `/Users/moi/Nextcloud/10.Scripts/64.bridget` (branche privée `br-338-bureau-unifie`, dossier `apps/bridget-desktop`)  
**Dépendances :** `339-bureau-lecture-compositeur` (déjà intégré en `5e68aab4`, système visuel `theme-kit`)

## Phase 0 : Demande initiale, reformulation et portée

- **Demande initiale :** Reproduire et dépasser le confort d'organisation de la barre latérale T3 dans Bridget Desktop : vrais dossiers de dossiers à profondeur libre (sans ruser avec des `/` dans les noms), modèle de libellés hiérarchiques façon Gmail (un agent peut porter plusieurs libellés si besoin, ex. `bridget desktop` dans `Bridget` et `Twinz`), séparation entre Projet métier (`1 Projet -> N Répertoires`) et Répertoire disque (`1 Répertoire -> 1 seul Projet`), fin du mur plat de 39 favoris en haut, arborescence graphique à traits verticaux continus et raccords horizontaux, synchro continue depuis T3 sans écraser les classements manuels, **glisser-déposer précis (fils et dossiers)** permettant de placer un fil à la position exacte voulue dans un groupe, de sortir un fil entre deux groupes racines, de réordonner et imbriquer les dossiers, et **multi-sélection** (`⌘`/`Ctrl` + clic et `Shift` + clic) avec actions par lot et création de dossier depuis la sélection.
- **Exclusions explicites :** Ne pas mélanger le travail PR 72 (`accounts/remove-fleet`, mis de côté en stash Git en attendant le feu vert serveur de `bridge1016`). Ne pas pousser `apps/bridget-desktop` sur `main`. Ne jamais toucher ni dupliquer la base de production de 18 Go pendant les tests.

## Scénarios utilisateurs et exigences

### US1 (P1) : Libellés hiérarchiques façon Gmail à profondeur libre
En tant qu'utilisateur organisant des dizaines d'agents sur plusieurs domaines (`Twinz > D3D > Voirie`, `Bridget`, `Tools`, `Sncf`, `System`), je veux de vrais dossiers imbriquables sans convention de nommage avec `/`, avec possibilité de poser plusieurs libellés sur un même agent transverse.

**Exigences fonctionnelles :**
- **FR-001 :** Les libellés (`labels`) sont globaux (indépendants d'un unique répertoire) et hiérarchiques (`parent` récursif, profondeur libre, ordre persistant `sort_order`, état replié `collapsed`, avec protection anti-cycle stricte).
- **FR-002 :** Un agent peut être rattaché à 0, 1 ou N libellés (`agent_labels`), avec traçabilité de l'origine (`source: 't3' | 'manual'`) et un ordre propre `sort_order` par dossier. Un menu « Libellés… » à cases à cocher permet d'ajouter ou retirer plusieurs libellés façon Gmail.
- **FR-003 :** Le menu contextuel distingue explicitement « Retirer de ce dossier » (enlève uniquement le libellé courant sans supprimer la conversation) de « Archiver ».

### US2 (P1) : Synchronisation continue des groupes et épingles T3 sans écraser Bridget
En tant qu'utilisateur continuant à utiliser T3 pendant la transition, je veux que les groupes T3 (`"Twinz / D3D"`) et leurs évolutions soient automatiquement traduits en vrais libellés imbriqués (`Twinz > D3D`), sans jamais détruire mes sous-dossiers niveau 3 ni mes libellés manuels posés dans Bridget.

**Exigences fonctionnelles :**
- **FR-004 :** À la frontière d'import T3 (`archive.mjs`), les noms de groupes contenant `/` sont découpés en chaîne hiérarchique de libellés globaux (`Twinz` -> `D3D`).
- **FR-005 :** La synchro continue (`sync.mjs` + `archive.mjs`) met à jour le libellé `source = 't3'` et l'état d'épingle (`agents.favorite` / `threads.favorite`) d'un fil quand il change dans T3, **uniquement** si l'utilisateur n'a pas repris manuellement ce classement dans Bridget (`manual_label_override === 0`). Les libellés `source = 'manual'` ne sont jamais supprimés ni modifiés par la synchro.
- **FR-006 :** Une migration idempotente `user_version 2 -> 3` de `desktop.db` fusionne les anciens dossiers dupliqués par répertoire (`Twinz` éclaté sur plusieurs projets, `Tools` sur 5 projets) en libellés globaux uniques, sans aucune perte de messages, réglages ou historique.

### US3 (P1) : Épingles à leur place, filtre « Épinglés » et zone « Accès rapides » manuelle
En tant qu'utilisateur ayant 39 fils épinglés, je ne veux plus qu'une liste plate « Favoris » masque toute mon arborescence.

**Exigences fonctionnelles :**
- **FR-007 :** Les agents épinglés (y compris les épingles synchronisées de T3) restent dans leur dossier/libellé, classés en tête par défaut avec une icône d'épingle discrète.
- **FR-008 :** Un bouton-filtre « Épinglés » dans la barre latérale filtre l'arborescence sur place (n'affiche que les branches contenant au moins un agent épinglé, en préservant les dossiers).
- **FR-009 :** Une petite section « Accès rapides » repliable et manuelle en haut de la barre permet d'épingler des raccourcis transverses choisis à la main ; elle reste **totalement masquée lorsqu'elle est vide**.

### US4 (P1) : Arborescence visuelle façon T3 et section « Non classés » maîtrisée
En tant qu'utilisateur naviguant rapidement entre 600+ conversations, je veux une lecture immédiate de la hiérarchie, du dépôt d'origine et de l'état de chaque agent.

**Exigences fonctionnelles :**
- **FR-010 :** L'arborescence s'affiche avec un **trait vertical continu** à chaque niveau et de **petits raccords horizontaux** vers chaque sous-dossier et chaque agent (indentation plafonnée visuellement au-delà du niveau 4 pour préserver la lisibilité en 240-310 px), chevrons SVG nets, compteurs sur les dossiers (masqués si 0), pastilles d'état à droite et repère court du répertoire à gauche (`73`, `74`, `64`, `IR`, `KR`...).
- **FR-011 :** Les agents sans libellé et non placés à la racine (ex. les 548 fils hors groupe de T3) vivent dans une section **« Non classés » repliée par défaut** en bas de la barre (regroupés par répertoire et toujours trouvables via `⌘K`).
- **FR-012 :** Une bascule segmentée en haut de la barre permet de passer entre la vue par défaut **Dossiers** (libellés hiérarchiques) et la vue **Projets** (projets métier et répertoires).

### US5 (P1) : Glisser-déposer précis (fils et dossiers) et multi-sélection
En tant qu'utilisateur réorganisant activement mes chantiers, je veux placer un fil ou un groupe exactement à la position voulue, sortir un fil entre deux groupes, déplacer un groupe dans un autre, et agir sur plusieurs fils d'un coup.

**Exigences fonctionnelles :**
- **FR-015 :** Glisser-déposer un fil (ou un lot de fils) sur la moitié supérieure ou inférieure de n'importe quel fil insère exactement **avant** ou **après** ce fil dans son dossier (ou à la racine), avec une ligne d'insertion lumineuse indiquant la position exacte avant de lâcher ; cela permet à la fois de réordonner au sein d'un groupe et de placer un fil à la position exacte (ex. avant-dernière ou dernière) d'un autre groupe sans avoir à lâcher sur l'en-tête du groupe.
- **FR-016 :** Glisser-déposer un fil sur le quart supérieur ou inférieur d'un dossier racine le sort de son groupe et le positionne **entre deux dossiers à la racine** (`agents.root_order`). Le lâcher sur « Non classés » retire ses libellés et `root_order`.
- **FR-017 :** Glisser-déposer un dossier permet de **réordonner les dossiers entre eux** (quart supérieur/inférieur) ou de **déplacer un dossier dans un autre dossier** (zone centrale, avec blocage strict anti-cycle) ou de le remonter à la racine. Rester ~450 ms sur la zone centrale d'un dossier fermé pendant un glisser l'ouvre automatiquement (dossier à ressort).
- **FR-018 :** Maintenir `Alt` / `⌥ Option` en lâchant un fil sur un dossier ou sur un fil d'un autre dossier **ajoute** le libellé cible sans retirer l'ancien (copie multi-libellé façon Gmail).
- **FR-019 :** `⌘` / `Ctrl` + clic sélectionne ou désélectionne des fils un à un ; `Shift` + clic sélectionne la plage continue visible ; `Échap` efface la sélection multiple. Dès 2 fils sélectionnés, une barre contextuelle compacte (et le menu clic droit) proposent : **Déplacer**, **+ Libellé**, **Créer un dossier avec ces fils**, **Épingler / Désépingler**, **Retirer du dossier** ; glisser un fil sélectionné déplace tout le lot en préservant son ordre relatif.

### US6 (P2) : Séparation Projet métier et Répertoire disque (`1 Projet -> N Répertoires`, `1 Répertoire -> 1 Projet`)
En tant que créateur de projets couvrant plusieurs dépôts Git (`73.parix` et `74.parix-recherche-voirie` dans `Twinz`), je veux regrouper plusieurs répertoires sous un même Projet métier sans ambiguïté d'appartenance.

**Exigences fonctionnelles :**
- **FR-013 :** Une couche légère `business_projects` regroupe 1 à N entrées de `projects` (répertoires techniques sur disque). Chaque répertoire technique appartient au plus à **un seul** Projet métier (`projects.business_project`), créé automatiquement en 1:1 à l'ouverture d'un nouveau répertoire pour zéro friction.
- **FR-014 :** L'exécution d'un agent, Git, le terminal, les fichiers locaux, Iris et les droits Bridget restent ancrés au **Répertoire disque** (`projects.root`). Le **Projet métier** porte le nom regroupé, les réglages partagés et la liaison Kairn commune (modifiable depuis les paramètres / gestion des projets et répertoires).

## Critères de réussite mesurables
- **SC-001 :** Migration idempotente `user_version 2 -> 3` testée sur une base simulant la topologie réelle (groupes dupliqués `Twinz`/`Tools` sur plusieurs projets, sous-groupes, agents non classés, messages et transferts) : 0 message perdu, fusion complète des doublons, section `Non classés` repliée par défaut.
- **SC-002 :** Test de synchro T3 continue (`archive.test.mjs` / `sync.test.mjs`) prouvant qu'un déplacement ou changement d'épingle dans T3 met à jour un rattachement `t3` sans toucher aux libellés `manual` ni aux agents avec `manual_label_override = 1`.
- **SC-003 :** Tests unitaires (`labels.test.mjs`) couvrant réordonnancement exact dans un dossier, déplacement d'un fil à une position exacte d'un autre dossier, sortie à la racine (`root_order`), réordonnancement et imbrication de dossiers avec anti-cycle, multi-libellés, actions par lot et rattachement `business_projects` (`1 -> N`).
- **SC-004 :** `npm run lint`, `npm test` (tous les tests existants + nouveaux) et parcours navigateur (`test/browser.mjs` / Playwright) verts avec 0 erreur console.
- **SC-005 :** Contrôle `grammaire-ui` (`audit_ecran.py`) à `0 FAIL` en modes étendu et rail réduit, sombre et clair, et inspection plein cadre des captures réelles après activation sur le Mac, le M1 et Cartae.
