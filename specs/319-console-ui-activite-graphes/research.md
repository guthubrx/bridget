# Research & Technical Decisions: 319-console-ui-activite-graphes (révisé)

## 1. Accès aux données depuis `bridget ui` (Mac -> Master Linux `cartae`)
- **Constat vérifié en direct** :
  - `bridget graphs metrics --window 7 --json` depuis `monordinateur` retourne les métriques de `cartae` en `< 1 s`.
  - `bridget control delegations --limit 1 --json` depuis `monordinateur` retourne la vue globale des tâches actives sur `cartae` (`total_active: 8`, `halted: false`).
  - Ces deux commandes utilisent `send_control_request(...)` (`crates/bridget-daemon/src/cli.rs:7617`) sur la socket locale déjà raccordée au coordinateur `cartae`.
- **Décision** : Utiliser `send_control_request` pour toutes les requêtes d'« Activité & Graphes » (`NativeDelegationRequest::ActivityList`, `ActivityDetail`, `ActivityGraphCancel` et `WrapperToDaemon::DelegationCancel`). Lors du déploiement, déployer le coordinateur (`cartae`) et les workers ensemble via `scripts/deploy-fleet.py`, et gérer proprement un maître antérieur (`501 unsupported`) ou indisponible (`503 daemon_unavailable`).

## 2. Séparation des privilèges (Humain local vs Agent enregistré)
- **Constat vérifié** (`daemon/native_graphs.rs:2281`, `daemon.rs:14011`, `referent_control.rs:31-39`) : `require_local_control_principal` exige `ConnectionRole::Client`, `control_client_actor` (`issuer_scope == bridget-control-cli`), `!conn_names.contains_key` (aucune connexion d'agent enregistrée) et `ClientCapability::ControlStateV1`. Il ne s'agit pas d'un contrôle d'UID distinct de l'utilisateur courant (tous les processus locaux tournent sous le même compte Unix).
- **Décision** : Réutiliser `require_local_control_principal` (en rendant son message générique), ne jamais exposer ces requêtes en outil MCP, et documenter honnêtement la frontière de sécurité (refusé à toute connexion d'agent enregistrée ; les extraits bornés à 4000 car. sont volontairement accessibles au principal humain dans sa console locale selon le choix #1).

## 3. Watermark O(1) en mémoire et polling léger (abandon de SSE)
- **Constat vérifié (P0-1 & P1-1 de la contre-revue)** :
  - `check_private_auth` (`console_ui.rs:438-448`) exige l'en-tête `x-bridget-token` sur toutes les requêtes y compris `GET`. `EventSource` ne peut pas envoyer d'en-têtes personnalisés et échouerait systématiquement en `401`.
  - `native_delegations` ne possède pas de colonnes SQL `updated_at` ou `state` (tout est dans le JSON `payload`, `delegation.rs:1347-1353`).
  - `Cargo.toml` n'a pas de dépendance directe `tokio-stream` / `futures-core`.
- **Décision** :
  - Abandonner SSE. Exposer `GET /api/activity/watermark` appelé toutes les `2000 ms` par `apiRequest()` (qui transmet `X-Bridget-Token` + cookie HttpOnly) uniquement lorsque `activeView === "activity"` et `!document.hidden`.
  - Maintenir sur `DelegationStore` un `boot_nonce` + un compteur `activity_generation: AtomicU64` incrémenté à chaque écriture de graphe ou de tâche. `watermark` lit ce compteur en O(1) mémoire sans aucun scan SQL JSON et détecte les transitions multiples dans la même seconde.

## 4. Annulation sûre à deux phases et garde sous-tâche de graphe
- **Constat vérifié (P1-5 & P1-6)** :
  - `native_graphs::handle_cancel` (`native_graphs.rs:2621-2730`) mute le graphe sous verrou, collecte les tâches à annuler, relâche le verrou, puis appelle `cancel_task_for_graph`.
  - `handle_cancel` ne refusait pas un graphe déjà terminal, et `handle_delegation_cancel` n'empêche pas d'annuler directement une sous-tâche d'un graphe (ce qui pourrait déclencher un Plan B involontaire).
- **Décision** :
  - Extraire `cancel_graph_phase1(st, &mut graph, reject_terminal) -> Result<Vec<String>, Value>`. Pour `ActivityGraphCancel`, `reject_terminal = true` renvoie `graph_not_active` (HTTP 409). Hors verrou, compter `cancelled_tasks` et `cancel_errors`.
  - Sur `POST /api/activity/cancel` avec `kind=task`, vérifier via `ActivityDetail` si `graph_link.is_some()` : si oui, refuser en `409 task_in_graph` en invitant à annuler le graphe parent.

## 5. Tokens/coût sans duplication ni N+1
- **Constat vérifié (P1-7)** : `store/ledger_requests.rs:268` possède déjà `sum_task_usage_tokens` (avec lecture prioritaire `execution_usage_totals` et repli `usage_samples`).
- **Décision** : Optimiser/réutiliser `sum_task_usage_tokens` (version groupée sans N+1 conservant le repli `usage_samples`) + `estimate_tokens_cost_usd`, uniquement sur `ActivityDetail` (jamais sur `ActivityList`).

## 6. Chronologie reconstituée (mode Replay)
- **Constat vérifié (P1-8)** : `gate` (durée seule), candidats `Best-of-N` (aucun horodatage), écritures intermédiaires du tableau noir (seule la dernière écriture est conservée) et `finished_at` global du graphe ne sont pas tous datés séparément.
- **Décision** : Rattacher `gate` et verdict au `finished_at` de l'itération, dériver `finished_at` du graphe du max des `finished_at` d'étapes lorsque terminal (repli `updated_at`), marquer `estimated: true` les éléments non datés, afficher le bandeau « Chronologie reconstituée » et appliquer un tri déterministe `(ts, priority, step_id, iteration)` à seconde égale.
