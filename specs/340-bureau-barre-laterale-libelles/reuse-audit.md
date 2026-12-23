# Reuse-Audit : `340-bureau-barre-laterale-libelles` (Lot 3)

Statut : **APPROVED** (artefacts uniquement ; implémentation suspendue par consigne utilisateur jusqu'à fin des travaux sur les groupes).

| Élément proposé | Recherche existant (`rg`) | Issue | Preuve / Justification |
|---|---|---|---|
| Base SQLite locale | `apps/bridget-desktop/main/store.mjs` (`user_version=2`) | **REUTILISER** | Migration incrémentale vers `user_version=3` |
| Classement import T3 | `apps/bridget-desktop/main/archive.mjs` (`classify`) | **REUTILISER** | Étendre pour les libellés globaux hiérarchiques avec `source='t3'` |
| Coque barre latérale | `@guthubrx/app-shell-kit` + `renderer/navigation.mjs` | **REUTILISER** | Garder le DOM unique rail/étendu |
| Contrôleur grammaire | `@guthubrx/grammaire-kit` + `audit_ecran.py` | **REUTILISER** | Aucun nouvel outil de contrôle |

## Gate avant tasks
- [x] Recherche effectuée
- [x] Zéro duplication non arbitrée
- [x] Implémentation explicitement exclue de cette passe
