# Plan technique et recherche : `339-bureau-lecture-compositeur` (Lots 1b + 2)

## Choix techniques vérifiés (sans React, CSP strict)

1. **Intégration `theme-kit` 1.4.0 et `grammaire-kit` 0.3.0 (`Lot 1b`)**
   - Mettre à jour `apps/bridget-desktop/modules.json` avec les versions `1.4.0` / `0.3.0` et les nouveaux SHA-256 produits par `77.modules-prives`, puis exécuter `npm run assets` (`scripts/build.mjs`).
   - Dans `renderer/shell.css`, `renderer/desktop.css` et `renderer/conversation.css` :
     - Peindre la toile de conversation `#appShell` et `.chat` sur `var(--canvas, var(--bg))` (au lieu de `var(--panel)` qui provoquait le gris terne `#1a1a1a`).
     - Utiliser `--surface-raised`, `--text-strong`, `--code-bg`, `--code-border`, `--code-header`, `--syn-*`, `--chip-skill-*`, `--chip-file-*`.
     - Ajouter les fondus de défilement discrets sur `.feed` et les barres de défilement fines (6 px).
     - Appliquer `.gk-prose` sur `.responseText` / `.progressNote` / `.partial` et `.gk-actions-discretes` sur `.answerActions` (tout en conservant `Écouter`, `Résumer`, `Reçu`, `Copier`, `Citer` et le lecteur audio natif).
   - Dans `renderer/app.mjs` : proposer `obsidienne-pure` comme thème sombre par défaut uniquement si aucune préférence utilisateur n'est déjà enregistrée.

2. **Moteur Markdown complet + coloration syntaxique autonome (`renderer/prose.mjs`, `Lot 1b`)**
   - Conception **100 % autonome** (zéro import d'état Bridget, uniquement `escape.mjs` ou échappement local pur) afin de permettre son extraction ultérieure en `@guthubrx/prose-kit`.
   - Zéro dépendance lourde externe : parseur CommonMark/GFM structuré en deux passes (blocs -> inline) + lexer de coloration syntaxique léger (JS/TS, Rust, Python, JSON, Bash/Shell, CSS, HTML, SQL, Diff) utilisant directement les classes `.gk-syn-*` (`--syn-*` de `theme-kit`), 0 Ko de téléchargement supplémentaire, 100 % CSP strict (`script-src 'self'`, `worker-src 'none'`).
   - Gestion complète :
     - Titres H1-H6 (`<h1>` à `<h6>`) ;
     - Listes ordonnées (`<ol start="...">`) et non ordonnées (`<ul>`) **récursivement imbriquées** (par indentation 2/4 espaces), cases à cocher (`- [x]`/`- [ ]`) ;
     - Citations (`<blockquote>`), séparateurs (`<hr>`), tableaux GFM (`<div class="gk-table-wrap"><table>...</table></div>`) ;
     - Blocs de code délimités avec en-tête `.gk-codeblock-head` (langage, icône SVG, boutons `Retour ligne` et `Copier` branchés par délégation d'événement) ;
     - Inline récursif sécurisé : code inline (`` `...` ``) protégé en premier (donc fonctionnel **à l'intérieur** de `**...**` et `*...*`), gras (`**...**`), italique (`*...*`), barré (`~~...~~`), liens `https?://` cliquables, mentions `$skill` en `.gk-chip-skill` avec icône cube, références de fichiers en `.gk-chip-file`, et nettoyage/résolution des marqueurs `![...](t3-context://v1/image/...)` / `[...](t3-context://v1/file/...)`.
   - Streaming progressif dans `conversation.mjs` (`chunk()`): rendre `prose(e.text)` avec fermeture sûre des blocs en cours (throttlé à 60 ms pour 0 clignotement).

3. **Miniatures d'images et lightbox (`renderer/conversation.mjs` + `renderer/conversation.css`, `Lot 1b`)**
   - Réutilisation directe de `api.file(id)` qui renvoie déjà `{ name, mime, src: 'data:image/...;base64,...' }` (vérifié dans `main/workspace.mjs:39-40`).
   - Cache LRU léger en mémoire dans le renderer (`imageCache`, max 60 images) pour ne jamais relire le disque à chaque re-rendu.
   - Pour les pièces `image/*` de `m.files`, afficher une bande de miniatures cliquables (`72×72` / aspect respecté) ; le clic ouvre une modale `<dialog class="imageLightbox">` (fermeture `Échap`, clic extérieur, bouton Fermer + lien vers volet droit).
   - Nettoyage automatique des références `![image.png](t3-context://v1/image/...)` et `[...](t3-context://v1/file/...)` dans `m.body` au rendu lorsque le fichier est déjà listé dans `m.files`.

4. **Mini-carte verticale de navigation (`renderer/minimap.mjs`, `Lot 1b`)**
   - Rail discret sur le bord gauche de `.chat` (`position: sticky` ou colonne fixe de 26 px) dès qu'un fil contient au moins 3 messages/tours.
   - Met à jour le trait actif au `scroll` (throttlé `requestAnimationFrame`), affiche un aperçu texte court au survol, fait défiler en douceur au clic. Masqué automatiquement sur petits écrans (`< 640 px`).

5. **Compositeur enrichi sans React (`renderer/rich-composer.mjs` + `renderer/composer.mjs`, `Lot 2`)**
   - **Bande de miniatures visuelles :** les pièces jointes `image/*` du brouillon s'affichent en miniatures `56×56` arrondies avec bouton `×` (détacher) et clic pour agrandir (même lightbox que Lot 1b).
   - **Collage et dépôt d'images :** écouteur `paste` (et `drop`) sur le compositeur qui lit les fichiers images du presse-papiers et les enregistre via la route existante `api.upload` (vérifier le nom exact dans `service.mjs:219`) sans nouveau protocole serveur si déjà existant !
   - **Saisie enrichie compatible IME macOS & dictée vocale :**
     - Stratégie hybride fiable et 100 % compatible avec les 201 tests existants (qui ciblent `#msg`!) :
       - **Vérification critique :** les tests Playwright (`test/desktop.mjs`, `test/browser.mjs`, `test/journey.mjs`) interagissent avec `#msg` (`.fill()`, `.value`). Remplacer brutalement `#msg` par un `contenteditable` sans façade casserait l'API `.value` !
       - **Solution propre et robuste (Article XX) :** garder `<textarea id="msg">` comme champ de saisie canonique (garantissant 100 % de fiabilité pour les accents composés, la dictée vocale macOS, `draft-kit` et tous les tests existants) **augmenté** par :
         1. Une **bande de jetons détectés en direct** juste au-dessus/dans le compositeur (ou superposition synchronisée) affichant immédiatement chaque `$skill` (badge violet avec icône cube + bouton retrait) et `@fichier` (puce fichier) détecté dans la saisie, et convertissant tout `![...](t3-context://v1/image/...)` collé en puce propre ;
         2. Un **menu d'autocomplétion clavier (`$`, `@`)** (`↑`/`↓`/`Entrée`/`Tab`/`Échap`) proposant les compétences (`$be-ambitious`, `$audit`, `$correction`, etc. lues depuis le poste ou la liste connue) et les fichiers du projet ;
         3. **Continuation intelligente de listes** (`Entrée` dans `- ` ou `1. ` avec `Maj+Entrée`), **collage d'images en 1 geste** (`Cmd+V` -> miniature immédiate) et **aperçu Markdown rapide** sur demande.
       - *Pourquoi cette approche bat un `contenteditable` fragile :* zéro perte de curseur pendant la dictée vocale macOS, zéro bug IME sur `ê`/`ï`, 100 % compatible CSP strict, 0 Ko de dépendance Tiptap fragile en mode portail web, et 100 % rétrocompatible avec `draft-kit` et tous les tests existants.

## Reuse-audit (`PASS`)
| Besoin | Existant trouvé | Décision | Justification |
|---|---|---|---|
| Chargement fichier/image base64 | `main/workspace.mjs:39-40` + `api.file(id)` | **REUTILISER** | Renvoie déjà `{ name, mime, src: 'data:...' }` |
| Sauvegarde d'octets collés | `main/service.mjs:219` (`upload` -> `workspace.saveBytes`) | **REUTILISER** | Aucun nouvel endpoint serveur requis |
| Thèmes & styles normatifs | `@guthubrx/theme-kit` 1.4.0 + `@guthubrx/grammaire-kit` 0.3.0 | **REUTILISER** | Synchronisés via `modules.json` et `scripts/build.mjs` |
| Rendu Markdown + coloration | `renderer/conversation.mjs:35` (`prose()` de 20 lignes) | **CREER** (`renderer/prose.mjs`) | Remplace le parseur insuffisant par un module isolé prêt pour future extraction `@guthubrx/prose-kit` |
| Minimap verticale | Aucun | **CREER** (`renderer/minimap.mjs`) | Composant autonome léger (~110 lignes) sans dépendance |
| Autocomplétion `$`/`@` + collage image | `renderer/composer.mjs` | **CREER** (`renderer/rich-composer.mjs`) | Extension propre branchée sur `#msg` et `composer.mjs` sans casser `draft-kit` ni les tests |

### Gate avant tasks
- [x] Recherche d'existant effectuée sur tous les items du plan
- [x] Zéro duplication non arbitrée
- [x] Statut : **APPROVED**
