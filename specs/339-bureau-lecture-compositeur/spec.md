# Spécification : Lecture enrichie, esthétique haute précision et compositeur riche sans React (`339-bureau-lecture-compositeur`)

**Statut :** Draft  
**Dépôt :** `/Users/moi/Nextcloud/10.Scripts/64.bridget` (branche `br-338-bureau-unifie`, dossier `apps/bridget-desktop`)  
**Lots couverts :** Lot 1b (lecture, Markdown, coloration syntaxique, thème profond, miniatures d'images, minimap) + Lot 2 (compositeur enrichi sans React)  
**Dépendances :** `77.modules-prives` spec `029-lecture-themes-grammaire` (`theme-kit` 1.4.0, `grammaire-kit` 0.3.0)  

## Phase 0 : Demande initiale, reformulation et portée

- **Demande initiale :** Combler l'écart visuel et de confort entre Bridget Desktop et T3 Code (rendu Markdown complet, coloration syntaxique, fond sombre profond à haut contraste, miniatures d'images au lieu de `![image.png](t3-context://...)`, badges de compétences `$be-ambitious`, minimap verticale, compositeur enrichi) tout en restant sur l'architecture Rust + HTML/CSS/JS léger (sans React) et en conservant tous les atouts propres à Bridget (`Écouter`, `Résumer`, `Reçu`, routage multi-machines, portail web).
- **Exclusions :** Ne pas introduire React ni de bundler SPA lourd. Ne pas modifier les fichiers de la barre latérale couverts par le Lot 3 (`340-bureau-barre-laterale-libelles`). Préserver intacts les fichiers préexistants non committés sur les comptes/limites dans le worktree.

## Scénarios utilisateurs et exigences

### US1 (P1 - Lot 1b) : Système visuel profond et pied de message sobre
En tant qu'utilisateur quotidien, je veux un mode sombre noir profond (`Obsidienne Pure` par défaut ou sélectionnable via `theme-kit` 1.4.0) et un mode clair net, avec des fondus de défilement et des actions de bas de message discrètes qui préservent `Écouter`, `Résumer` et `Reçu`.

**Exigences fonctionnelles :**
- **FR-001 :** Bridget Desktop synchronise `@guthubrx/theme-kit` 1.4.0 et `@guthubrx/grammaire-kit` 0.3.0 (via `modules.json` et `scripts/build.mjs`), peint la toile de conversation sur `var(--canvas)` (au lieu de `var(--panel)` qui rendait le fond gris terne) et propose `obsidienne-pure` dans le sélecteur de thèmes (et comme thème sombre par défaut pour un profil vierge, tout en conservant les préférences existantes).
- **FR-002 :** Le pied de chaque réponse assistant adopte `.gk-actions-discretes` : actions fantômes sobres au repos (`Écouter`, `Résumer`, `Reçu`, `Copier`, `Citer`, heure tabulaire), sans gros boutons encadrés lourds.
- **FR-003 :** La zone de conversation affiche un fondu subtil en haut et en bas du défilement et des barres de défilement fines (6 px).

### US2 (P1 - Lot 1b) : Rendu Markdown complet, coloration syntaxique et jetons sémantiques
En tant que lecteur de longues réponses techniques, je veux que toute la syntaxe Markdown standard soit rendue proprement (titres H1 à H6, italique, gras contenant du code, listes imbriquées, listes numérotées, séparateurs, tableaux, citations, cases à cocher, blocs de code colorés) aussi bien à l'affichage final qu'en streaming.

**Exigences fonctionnelles :**
- **FR-004 :** Un module autonome `renderer/prose.mjs` (conçu sans dépendance aux états internes de Bridget pour extraction future vers `@guthubrx/prose-kit`) remplace le parseur regex de 20 lignes de `conversation.mjs` et gère :
  - Titres `#` à `######` distincts (`<h1>` à `<h6>`) ;
  - Italique (`*...*`, `_..._`), gras (`**...**`), barré (`~~...~~`), code inline (`` `...` ``) y compris **imbriqués** (ex. `**titre avec `code` dedans**`) ;
  - Listes à puces imbriquées sur 3+ niveaux et listes numérotées (`1.`, `2.` y compris attribut `start` conservé) avec sous-listes mixtes ;
  - Séparateurs horizontaux (`---`, `***`), citations (`>`), tableaux GFM (`| ... |`), cases à cocher (`- [x]`, `- [ ]`) ;
  - Liens web sécurisés (`https?://` uniquement, échappement XSS strict, zéro HTML brut exécuté) ;
  - Blocs de code délimités (```` ```lang ````) avec en-tête (langage, icône, bouton **Copier** interactif, bascule **Retour ligne**) et coloration syntaxique utilisant les jetons CSS `--syn-*` (JS/TS, Rust, Python, JSON, Bash/Shell, HTML/CSS, SQL, Diff) ;
  - Enrichissement sémantique inline : mentions `$nom-skill` rendues en puce `.gk-chip-skill` avec icône cube, références de fichiers cliquables ou chemins de code reconnus en `.gk-chip-file` ;
  - Mise en forme progressive pendant le streaming (`chunk()`), sans clignotement ni réinitialisation des blocs ouverts.
- **FR-005 :** Le rendu des messages utilisateur (`div.mine`) applique également le formatage inline sûr (mentions `$skill`, code inline, gras, liens) tout en gardant les sauts de ligne volontaires.

### US3 (P1 - Lot 1b) : Miniatures d'images et résolution des références `t3-context://`
En tant qu'utilisateur consultant des fils synchronisés depuis T3 ou joignant des captures, je ne veux plus jamais voir `![image.png](t3-context://v1/image/...)` en texte brut.

**Exigences fonctionnelles :**
- **FR-006 :** Dans les messages (utilisateur ou assistant), les marqueurs `![nom](t3-context://v1/image/...)` et `[nom](t3-context://v1/file/...)` sont retirés du texte brut affiché lorsqu'ils correspondent aux pièces jointes du message (`m.files`), ou remplacés par une puce propre s'ils sont orphelins.
- **FR-007 :** Les pièces jointes de type `image/*` présentes dans `m.files` s'affichent sous forme de **miniatures visuelles cliquables** (chargées paresseusement via `api.file(id)` avec cache mémoire dans le renderer), ouvrant une **visionneuse agrandie (lightbox)** au clic (fermeture par `Échap`, clic extérieur ou bouton Fermer). Les autres pièces restent des puces cliquables ouvrant le volet droit.

### US4 (P2 - Lot 1b) : Mini-carte verticale de navigation (minimap)
En tant que lecteur de fils longs (20 à 200 tours), je veux un repère visuel vertical discret sur le bord gauche du fil pour savoir où je suis et sauter rapidement à un tour précédent.

**Exigences fonctionnelles :**
- **FR-008 :** Un module dédié `renderer/minimap.mjs` affiche un rail vertical discret sur le bord gauche du fil dès que la conversation compte au moins 3 tours (masqué sur mobile/très petit écran).
- **FR-009 :** Chaque trait représente un échange ; le trait actif suit automatiquement le défilement (`scroll`), le survol affiche une infobulle avec l'extrait du tour, et le clic fait défiler en douceur jusqu'au message correspondant.

### US5 (P1 - Lot 2) : Compositeur enrichi sans React
En tant qu'auteur de messages dans Bridget Desktop, je veux coller des images en miniatures visuelles, saisir des mentions `$skill` et `@fichier` avec autocomplétion et jetons colorés, et bénéficier d'une saisie fluide respectant les accents composés et la dictée vocale macOS.

**Exigences fonctionnelles :**
- **FR-010 :** Le compositeur affiche une **bande de miniatures visuelles** (`56×56`, bouton `×` pour détacher, clic pour agrandir) pour toutes les pièces jointes images du brouillon. Le collage d'image (`Cmd+V` depuis le presse-papiers) et le glisser-déposer ajoutent directement l'image au brouillon (via un nouvel endpoint/action IPC ou méthode existante `workspace.saveBytes` sécurisée).
- **FR-011 :** Un éditeur enrichi léger et sans React (`renderer/rich-composer.mjs`, basé sur `contenteditable` structuré ou contrôleur de jetons compatible IME macOS `compositionstart`/`compositionend`, avec synchronisation bidirectionnelle vers le texte canonique du brouillon pour compatibilité 100 % avec `draft-kit` et l'envoi) :
  - Rend les jetons `$skill` (badge violet avec icône cube) et `@fichier` (puce fichier) directement visibles dans la saisie ;
  - Déclenche un menu d'autocomplétion clavier (`↑`/`↓`/`Entrée`/`Échap`) dès qu'on tape `$` (liste des skills disponibles du poste) ou `@` (fichiers récents/du projet) ;
  - Décode automatiquement tout collage contenant `![image.png](t3-context://v1/image/...)` en puce lisible sans exposer l'URI brute ;
  - Préserve intégralement les raccourcis existants (`Entrée` pour envoyer, `Maj+Entrée` nouvelle ligne, historique, sauvegarde automatique `draft-kit`, compatibilité lecture seule / hors ligne / mode portail web) et respecte `compositionstart`/`compositionend` (accents composés et dictée vocale macOS).

## Critères de réussite mesurables
- **SC-001 :** Tests unitaires Node (`npm test`) passent à 100 %, incluant une nouvelle suite complète `test/prose.test.mjs` (tous les cas Markdown, XSS, imbrications, `t3-context://`, coloration syntaxique, `$skill`) et `test/composer-rich.test.mjs`.
- **SC-002 :** `npm run lint` (`oxlint --deny-warnings`) et `npm run assets` passent avec 0 erreur, 0 avertissement.
- **SC-003 :** Les tests navigateur Playwright existants + nouveaux contrôles (rendu Markdown réel, lightbox image, copier bloc de code, minimap, collage/jeton `$skill`, composition IME) passent à 100 %.
- **SC-004 :** `audit_ecran.py` (`grammaire-ui`) retourne `0 FAIL` en modes sombre et clair, et les 4 bandes zoomées ne montrent aucun défaut visuel.
