# Contre-revue contradictoire post-implémentation : Lot 1 (`346-temps-reel-rayonx-retention`)

- **Date** : 2026-12-26
- **Agent interrogé** : `account-claude-moicartaeapp-cartae` (`claude-opus-5-6`, effort `high`, machine `cartae`)
- **Fournisseur** : Anthropic (`claude`, distinct du producteur `gemini`)
- **Référence Bridget** : `task_id = c6ad143d-9799-49f0-b80b-a183f158c125` (`request_id = adv-code-lot1-346-20261226-r1`, acquittée avec `quality = bon`)
- **Verdict reçu** : `APPROVE_WITH_CHANGES` (validation de sécurité et des invariants, 5 points C1..C5 et 2 points N1/N4 examinés avant fusion)

## Analyse et arbitrage des points C1 à C5

| ID | Point soulevé | Vérifié comment | Retenu | Action appliquée |
|---|---|---|---|---|
| C1 | Alternance `draw()` <-> `updateRows()` dans `navigation.mjs` et rappel de `attachSidebarDnd`. | Lecture de `renderer/navigation.mjs:365-395` et `renderer/feed.mjs:21-24`. | **Oui** | Le sens `draw -> updateRows` vidait déjà `panel.replaceChildren()` + `resetRows(panel)` ; ajout de `rendered.delete(panel)` à chaque `updateRows` pour blinder également le sens inverse « filtre A -> sans filtre -> filtre A ». `changed = true` réattache systématiquement `attachSidebarDnd`. |
| C2 | `closeAllConnections()` immédiat dans `stop()` pouvait couper un `POST` déjà admis en cours de réponse. | Lecture de `main/network.mjs:75-90` et `test/network.test.mjs:35`. | **Oui** | `server.closeIdleConnections?.()` est appelé immédiatement après fermeture explicite des flux SSE/mTLS, et `closeAllConnections?.()` n'intervient qu'en filet de secours après `1 500 ms` si une connexion bloquée subsistait. |
| C3 | Sur un poste distant (`?station=beta`), `streamLive()` restait `true` si la liaison navigateur <-> portail était ouverte même quand `beta` refusait `/bureau/1/events` (`v1.4.63`) ou tombait. | Lecture de `renderer/client.mjs:153-200` et `main/peers.mjs:238-278`. | **Oui** | Sur un poste distant, `sseHealthy` n'est activé qu'à réception d'un événement du poste distant (`service-ready` ou message de `station === current.id`), et `peers.mjs` émet `peer-stream-down` dès refus ou coupure du flux mTLS, rétablissant aussitôt le sondage `poll()` normal. |
| C4 | S'assurer que `LIMIT 250` ne scanne pas 4,73 M de lignes en SQL et exclure `custody !== 'active'` sur `UPDATE jobs SET events='[]'`. | Lecture de `main/retention.mjs:193-242`. | **Oui** | La requête `steps` filtre uniquement `WHERE s.id > ? ORDER BY s.id ASC LIMIT 250` (250 lignes consécutives de l'index primaire, jamais un scan complet). Ajout de la garde `EXISTS(... coalesce(c.state,'active')='active')` sur `UPDATE jobs SET events='[]'`. |
| C5 | Cohérence du nettoyage `agent-names` / `agent-pids` avec `mcp_identity.rs`. | Lecture de `main/retention.mjs:52-128` et `crates/bridget-daemon/src/mcp_identity.rs:923-992`. | **Déjà couvert (prouvé)** | `cleanCacheFiles` calcule d'abord l'ensemble complet `keptNamePaths` et `keptProofNames` (incluant tous les PIDs hors `ESRCH`, les marqueurs récents `< cutoff` et les adresses d'agents connues), suspend toute purge de `agent-names` si un marqueur est illisible, ignore `active-*` et reste isolé dans `join(dir, 'cache')` hors profil standard. |
| N1 | Délai de lecture sur socket keep-alive réutilisé mort au réveil de veille. | Lecture de `main/peers.mjs:168`. | **Oui** | Délai abaissé à `15 s` pour une lecture sur socket réutilisé (`readOnly && reused`), déclenchant rapidement la reprise automatique sur connexion neuve (`agent: false`). |
