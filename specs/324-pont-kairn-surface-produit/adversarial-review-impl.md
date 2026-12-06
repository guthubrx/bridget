# Contre-revue adverse post-implementation : Spec 324

- **Date** : 2026-12-06
- **Modele orthogonal** : `claude-sonnet-5-5-medium` via `account-antigravity-gmail-monordinateur` (task `59139f09-04be-44b3-884b-38e2e08248c9`, 30 s, acquittee).
- **Verdict global** : **AUCUN BLOQUANT**. 3 majeurs et 4 mineurs utiles verifies et corriges avant livraison.

| # | Severite | Objection | Retenue | Action appliquee |
|---|---|---|---|---|
| 1 | MAJEUR | `bridge_status_nonblocking()` appele sur le thread async dans `route_api_kairn_costs` | Oui | Deplace dans `tokio::task::spawn_blocking` avec `call_native` |
| 2 | MAJEUR | `_ => Vec::new()` masque une panne du maitre en faux etat vide « En attente d'un premier graphe lie » | Oui | Ajout de `degraded` / `degraded_reason` dans `/api/kairn/costs` et message honnete dans `usage.js` |
| 3 | MAJEUR | `app.js` appelle `/api/kairn/costs` meme quand `kairn_configured === false` | Oui | Garde `if (!(state.data && state.data.kairn_configured === false))` -> 0 requete hors Kairn |
| 4 | MINEUR | `safeKairnBase` renvoie `trimmed` au lieu de `parsed.origin` | Oui | Retourne `parsed.origin` strict |
| 5 | MINEUR | « Avec lot Kairn (N) » comptait les lots distincts au lieu des missions | Oui | Compte `kairnItemsCount` (missions portant un `roadmap_ref`) |
| 6 | MINEUR | Carte Parametres Pont Kairn affichee ouverte meme en mode autonome sans Kairn | Oui | Repliee en `<details>` discret quand `!configured`, carte complete uniquement quand `configured` |
