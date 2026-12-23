# Reuse-Audit : `340-bureau-barre-laterale-libelles`

Statut : **APPROVED** (prêt pour exécution complète).

| Élément proposé | Recherche existant (`rg`) | Issue | Preuve / Justification |
|---|---|---|---|
| Base SQLite locale et migrations | `apps/bridget-desktop/main/store.mjs` (`user_version=2`) | **REUTILISER** | Étendre en `user_version=3` avec migration idempotente |
| Classement import et suivi T3 | `apps/bridget-desktop/main/archive.mjs` (`classify`, `bind`) et `main/sync.mjs` | **REUTILISER** | Étendre pour les libellés globaux hiérarchiques (`source='t3'`) et suivi continu |
| Coque barre latérale & recherche | `@guthubrx/app-shell-kit` + `renderer/navigation.mjs` + `renderer/shell.css` | **REUTILISER** | Conserver le DOM rail/étendu, la recherche `⌘K` et les menus contextuels `popup()` |
| Logique DnD précis & multi-sélection | `renderer/navigation.mjs` (déjà 561 lignes, zéro DnD existant) | **CREER** | Nouveau module ciblé `renderer/sidebar-dnd.mjs` pour garder `navigation.mjs` lisible et testable (Article XIX/XX) |
| Gestion projets métier | `renderer/settings.mjs` (section `project`) + `main/links.mjs` | **REUTILISER** | Étendre la section Projet existante et le repli `kairnProject` |
| Contrôleur grammaire | `@guthubrx/grammaire-kit` + `audit_ecran.py` | **REUTILISER** | Aucun nouvel outil de contrôle |

## Arbitrages
- **Création de `apps/bridget-desktop/renderer/sidebar-dnd.mjs`** : aucun helper de drag-and-drop d'arborescence ou de multi-sélection n'existe dans `apps/bridget-desktop/renderer/` (vérifié par `rg "draggable|ondragover|shiftKey" apps/bridget-desktop/renderer/`). Isoler le calcul d'ordre, la détection 3-tiers + anti-cycle, les dossiers à ressort et la plage `Shift + clic` dans un module pur évite de faire dépasser 900 lignes à `navigation.mjs` et permet des tests unitaires directs.

## Gate avant tasks
- [x] Recherche d'existant effectuée
- [x] Zéro duplication non arbitrée
- [x] Statut : **APPROVED**
