# Spec 324 : Pont Kairn surface produit (automatisation agents, filtres Activite, couts par lot et etat Parametres)

- **Feature ID** : `324-pont-kairn-surface-produit`
- **Chantier Kairn** : `BR-C7-PONT-KAIRN-UI` (`spec324-lot1-skills-roadmap-ref`, `spec324-lot2-api-couts-et-etat-pont`, `spec324-lot3-console-filtres-couts-parametres`)
- **Branche de travail** : `main` (consigne permanente du depot Bridget)
- **Statut** : Implemente et verifie (pret pour livraison)
- **Date** : 2026-12-06

## 1. Objectif et garde-fous

Passer du socle technique livre dans la Spec 323 (build `438`) a une surface produit visible et exploitable au quotidien dans Bridget et par les agents, sans jamais rompre l'independance des deux outils :

1. **Lot 1 (Skills globales `roadmap` et `bridget`)** : tout agent ayant fait un `roadmap claim` transmet automatiquement `roadmap_ref: { project_id, item_id, url }` dans ses appels `bridget_auto_delegate` et `bridget_delegate_graph`.
2. **Lot 2 (API backend Bridget)** :
   - Ajouter la section `by_roadmap_item` dans `convergence_metrics::query_metrics_report` (agregee par `(roadmap_project, roadmap_item)` avec etapes, approbation, iterations, duree, jetons facturables, cache read, cout indicatif USD).
   - Exposer `GET /api/kairn/costs` dans la console web Bridget (appelant `NativeDelegationRequest::GraphMetrics` sur le maitre via socket, 0 nouveau variant protocole, 0 dependance bloquante).
   - Exposer `kairn_bridge` (telemetrie non sensible : `configured`, `base_url`, `presence_sent_count`, `presence_error_count`, `circuit_open_until`, `taxonomy_status`, `taxonomy_fetched_at`, `taxonomy_families_count`) dans `/api/settings` et `/api/status` (zero secret).
3. **Lot 3 (Console web Bridget, conforme `grammaire-ui` et CSP stricte)** :
   - **Activite & Graphes (`activity.js`)** : filtre sobre par lot/projet Kairn (affiche uniquement si au moins un element de la liste porte un `roadmap_ref` ou si Kairn est configure ; aucun controle fantome chez un utilisateur sans Kairn).
   - **Energie & Routage (`usage.js`)** : section **Couts reels par lot Kairn** (tableau clair : projet, lot cliquable si URL sure, etapes OK/total, iterations, duree, jetons, cout indicatif USD ; masquee proprement si Kairn n'est pas configure et aucune donnee n'existe).
   - **Parametres (`settings.js`)** : carte lecture seule **Pont Kairn** (statut humain `Actif` / `Desactive` / `En pause`, URL sans jeton, fraicheur du cache taxonomie, compteurs presence, bouton rafraichir si actif).

### Garde-fous inviolables
- Les 4 lignes rouges de la Spec 323 restent strictes.
- Zero pollution visuelle chez un utilisateur qui utilise Bridget sans Kairn.
- Zero `style="..."` inline dans le HTML genere par le nouveau code (CSP stricte `style-src 'self'`).
- Controle mecanique `/Users/moi/.agents/skills/grammaire-ui/scripts/audit_ecran.py` (0 FAIL) + inspection visuelle des 4 bandes zoomees.
- Zero copie de secret vers `cartae` sans accord explicite de Francois.

## 2. Criteres d'acceptation
- **AC-1** : `/Users/moi/.agents/skills/roadmap/SKILL.md` et `/Users/moi/.agents/skills/bridget/SKILL.md` documentent et prescrivent la transmission automatique de `roadmap_ref` apres `roadmap claim` (avec liens symboliques Codex/Claude/Gemini intacts).
- **AC-2** : `query_metrics_report` renvoie `by_roadmap_item` avec cout indicatif USD et totaux exacts (teste par test unitaire Rust).
- **AC-3** : `GET /api/kairn/costs` exige l'authentification console privee (401/403 sans session) et renvoie 200 avec `kairn_configured`, `items`, `window_days` (teste par test d'integration `console_ui_tests.rs`).
- **AC-4** : `/api/settings` et `/api/status` exposent `kairn_bridge` sans jamais inclure de jeton (`rdm_...`).
- **AC-5** : Les 3 vues console (`activity.js`, `usage.js`, `settings.js`) rendent proprement en etat vide/desactive et en etat charge, sans erreur JS/CSP, et passent `audit_ecran.py` + 4 bandes zoomees.
