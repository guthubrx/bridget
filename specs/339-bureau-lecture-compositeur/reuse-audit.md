# Reuse-Audit : `339-bureau-lecture-compositeur`

Statut : **APPROVED**

| Élément proposé | Recherche existant (`rg`) | Issue | Preuve / Justification |
|---|---|---|---|
| Jetons CSS lecture/code/syntaxe | `apps/bridget-desktop/modules.json` -> `theme-kit` | **REUTILISER** | Évolué en `1.4.0` dans `77.modules-prives` (`029-lecture-themes-grammaire`) |
| Styles prose et actions discrètes | `apps/bridget-desktop/modules.json` -> `grammaire-kit` | **REUTILISER** | Évolué en `0.3.0` dans `77.modules-prives` (`029-lecture-themes-grammaire`) |
| Lecture data-URI des images | `main/workspace.mjs:39-40` (`api.file`) | **REUTILISER** | Déjà implémenté avec détection MIME `.png/.jpg/.webp/.gif` |
| Envoi d'octets d'image collée | `main/service.mjs:219` (`upload`) | **REUTILISER** | Déjà exposé pour le mode navigateur et Electron |
| Moteur Markdown + coloration syntaxique | `renderer/conversation.mjs:21-43` (`prose`) | **CREER** (`renderer/prose.mjs`) | L'existant de 20 lignes échoue sur italique, imbrications, listes numérotées, tableaux, `hr`, code coloré |
| Minimap verticale de tours | `rg minimap` -> 0 résultat | **CREER** (`renderer/minimap.mjs`) | Nouveau repère de navigation autonome |
| Contrôleur compositeur enrichi (`$`, `@`, collage image, miniatures) | `renderer/composer.mjs` | **CREER** (`renderer/rich-composer.mjs`) | Étend `composer.mjs` tout en préservant `#msg`, `draft-kit` et la compatibilité IME/dictée vocale |

## Gate avant tasks
- [x] Recherche effectuée avant génération des tâches
- [x] Aucune duplication non arbitrée
- [x] Aucune dépendance externe superflue ajoutée
