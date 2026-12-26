# Validation exécutable (Quickstart) : Lot 1 (`346-temps-reel-rayonx-retention`)

## Prérequis
- Node.js >= 24.0.0 (`node:sqlite` natif)
- Dossier de travail : `/Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-346-temps-reel-rayonx/apps/bridget-desktop`

## Commandes de validation ciblées

1. **Contrôle statique Oxlint (0 erreur, 0 avertissement)** :
   ```bash
   cd /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-346-temps-reel-rayonx/apps/bridget-desktop
   npm run lint
   ```

2. **Tests unitaires et contractuels (flux SSE, parité `preload.cjs`/`network.mjs`, Rayon X, rétention SQLite & caches)** :
   ```bash
   node --test test/realtime-rayonx-retention.test.mjs test/network.test.mjs test/portal.test.mjs test/store.test.mjs
   ```

3. **Suite unitaire complète du Bureau** :
   ```bash
   npm test
   ```

4. **Contrôle navigateur réel et audit grammatical d'interface (`audit_ecran.py`)** :
   - Vérification Playwright headless sur le portail web : réception instantanée (< 150 ms) d'un `chunk` et d'un changement `job` via `EventSource('./events')`, affichage du panneau « Rayon X » dans un reçu, sélecteur de rétention (`24 heures` / `7 jours (recommandé)` / `30 jours`) et bouton « Nettoyer maintenant » dans `Paramètres > Exécution`, avec `0 FAIL, 0 WARN` sur `/Users/moi/.agents/skills/grammaire-ui/scripts/audit_ecran.py`.
