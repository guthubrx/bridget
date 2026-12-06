# Contre-revue adverse : Spec 325 (Poste Couts, Jetons et Limites)

- **Relecteur orthogonal** : `claude-mac` (`claude-haiku-5-5`, fournisseur Anthropic distinct du developpeur principal)
- **Tache Bridget** : `787a556e-9321-4b45-b86e-737f907aacf1`
- **Verdict initial** : `A CORRIGER` (1 bloquant, 8 importants, 7 mineurs ; Auth, CSP, tirets, rollback et echappement HTML OK)

## Constats traites

1. **[Bloquant] Erreur affichee comme `$0.00`** : corrige. Quand `analyticsData.degraded && !analytics`, `renderUsageAnalyticsPanel` n'affiche ni le heros `$0.00` ni les totaux/barres, mais un bloc explicite `Donnees indisponibles : <raison>` avec un bouton `Reessayer`.
2. **[Important] Anciennes donnees visibles pendant le changement de fenetre** : corrige. `analyticsLoadedWindow` est passe au rendu ; tant que `analyticsLoading && analyticsLoadedWindow !== windowDays`, l'etat de chargement s'affiche sans melanger deux fenetres.
3. **[Important] Double comptage des sessions sous filtre machine/fournisseur** : corrige. `query_usage_analytics` calcule desormais les ensembles distincts d'agents dans SQLite pour `sessions_by_provider`, `sessions_by_machine` et `sessions_by_machine_provider`, repris directement cote JS.
4. **[Important] Modeles inconnus factures au tarif GPT par defaut** : corrige. `estimate_tokens_cost_breakdown` ne tarife que les familles explicitement reconnues (`opus`, `sonnet`, `haiku`, `claude`, `fable`, `gpt`, `codex`, `sol`, `o3`, `o4`, `gemini`, `neon`, `carbon`, `hydrogen`, `frontier`, `astra`, `mini`, `nano`, `flash`, `light`) et renvoie `priced: false` pour tout modele inconnu (et GLM/gclaude).
5. **[Important] Tarifs et facteur rapide x2 documentes** : constante `FAST_TIER_MULTIPLIER = 2.0` et grille indicative publique 2026 documentees dans le code et dans l'infobulle `Estimation API`.
6. **[Important] Conservation stricte des sommes sans derive d'arrondi** : les totaux USD dans `query_usage_analytics` sont desormais sommes a partir des buckets arrondis (`round_usd4`), garantissant `sum(buckets) == totals` a l'exactitude pres.
7. **[Important] Multiplicateur d'abonnement sous filtre machine** : masque automatiquement lorsque `machineFilter !== "all"` (les forfaits etant partages sur toute la flotte) et taux indicatif `EUR_TO_USD_INDICATIVE = 1.08` extrait en constante.
8. **[Important] Onglet `Lot Kairn` sous filtre actif et couleur** : fournisseur neutre `"other"` (au lieu de `"antigravity"` en dur) et note claire affichant que les totaux Kairn couvrent toute la flotte sur la fenetre choisie quand un filtre est actif.
9. **[Mineurs #10-#14]** : infobulle explicite sur `Entree hors cache`, unite `session(s)` ajoutee dans la liste fournisseurs, validation `^https?://` sur `kairnItemUrl`, correspondance par jetons exacts sur le nom de machine (`has_pk_tok`) et `ORDER BY rowid ASC` deterministe sur `native_delegations`.
