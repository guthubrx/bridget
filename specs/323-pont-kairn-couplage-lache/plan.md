# Plan d'implementation : Spec 323 (Pont Kairn a couplage lache)

## Architecture et principe de charge cognitive minimale (Article XX)
Tout le pont reseau optionnel vers Kairn vit dans **un seul module isole** (`crates/bridget-daemon/src/kairn_bridge.rs`) sans ajouter de dependance Cargo externe ni modifier le parcours critique d'admission, de routage ou de worker. Les extensions de donnees (`RoadmapRef`) sont purement additives (`Option<RoadmapRef>` avec `skip_serializing_if = "Option::is_none"`).

## Decoupage par lot

### Lot V1-A : `roadmap_ref`, persistance, console et rapport cout/valeur (0 reseau)
1. **Protocole (`crates/bridget-transport/src/protocol.rs`)** :
   - Definir `RoadmapRef` + `RoadmapRef::validate()` (identifiants ASCII bornes + URL `https://` ou `http://127.0.0.1`/`http://localhost`).
   - Ajouter `roadmap_ref: Option<RoadmapRef>` a `AutoDelegateV2`, `DelegateGraphRequest`, `DelegateGraphStep`.
2. **MCP (`crates/bridget-daemon/src/delegation_mcp.rs`)** :
   - Ajouter `"roadmap_ref"` aux listes de champs autorises et aux schemas JSON de `bridget_auto_delegate` et `bridget_delegate_graph` (niveau graphe + niveau etape).
   - Parser et valider `roadmap_ref` via `parse_roadmap_ref`.
3. **Persistance et projection (`delegation.rs`, `native_delegation.rs`, `native_graphs.rs`, `convergence_metrics.rs`)** :
   - Ajouter `roadmap_ref: Option<RoadmapRef>` a `Task`, `NativeGraphRecord`, `NativeGraphStepRecord`.
   - Propager `roadmap_ref` lors de l'admission `AutoDelegateV2` -> `Task`, `DelegateGraph` -> `NativeGraphRecord` / `NativeGraphStepRecord`, et par heritage graphe -> etape -> sous-taches de graphe (sans jamais muter le `canonical` d'une requete sans `roadmap_ref`).
   - Exposer `roadmap_ref` dans `task_view`, `graph_view` et les listes/details d'activite (`handle_activity_list`, `handle_activity_detail`).
   - Ajouter `roadmap_project` et `roadmap_item` a `convergence_metrics_raw` (migration `ALTER TABLE` idempotente dans `convergence_metrics.rs`) et les renseigner lors de `record_convergence_metrics`.
4. **Console UI (`crates/bridget-daemon/assets/console/views/activity.js`, `styles.css`)** :
   - Afficher un badge sobre `Kairn : <item_id>` cliquable (`target="_blank" rel="noopener noreferrer"`) si `roadmap_ref.url` est une URL valide (`https://` ou `http://127.0.0.1`/`http://localhost`), sinon badge texte non cliquable. Zero `style="..."` inline (CSP stricte).
5. **Rapport cout/valeur hors-ligne (`scripts/kairn-cost-report.py`)** :
   - Script Python 3 autonome (stdlib uniquement) lisant `bridget.db` en lecture seule (`convergence_metrics_raw`) pour agreger jetons, duree, iterations et taux d'approbation par `(roadmap_project, roadmap_item)`, avec croisement optionnel sur un JSON `roadmap list` ou API Kairn.

### Lot V1-B : Emetteur asynchrone best-effort `POST /api/presence`
1. **Module `crates/bridget-daemon/src/kairn_bridge.rs`** :
   - `KairnClientConfig::load_opt_in()` : lit `ROADMAP_URL` + `ROADMAP_TOKEN` (prioritaire), sinon `~/.config/roadmap/client.json` (`url`, `token`). Valide le schema `https://` (ou `http://127.0.0.1`/`http://localhost`). Masque `token` dans `Debug`.
   - `KairnPresenceDispatcher` : canal borne `mpsc::sync_channel(64)` + thread unique `bridget-kairn-bridge` cree paresseusement uniquement si configure.
   - Deduplication (`60 s` par cle `(project_id, item_id, state, phase, iteration)` ; emission immediate sur changement d'etat/phase ou `finished`).
   - Timeout HTTP strict `2 s` via `minreq::post(...).with_timeout(2)`.
   - Coupe-circuit : 3 echecs consecutifs -> pause `60 s`, puis `120 s`, max `300 s`.
2. **Branchement non bloquant (`native_graphs.rs`, `native_delegation.rs`, `daemon.rs`)** :
   - Emettre un `KairnPresenceEvent` (via `try_send`, hors mutex) sur les graphes/taches actifs portant un `roadmap_ref` dans `tick()` et lors des transitions terminales (`completed`/`failed`/`cancelled` -> `state = "finished"`).

### Lot V2 : Cache lecture seule `GET /api/taxonomy/global`
1. **Extension de `crates/bridget-daemon/src/kairn_bridge.rs`** :
   - `KairnTaxonomyCache` : cache memoire avec TTL `900 s` (15 min), rafraichissement asynchrone en arriere-plan (timeout `2 s`), jamais bloquant pour l'appelant.
   - Retourne `KairnTaxonomySnapshot { status, fetched_at, base_url, taxonomy }`.
2. **Exposition console (`crates/bridget-daemon/src/console_ui.rs`)** :
   - Ajouter `kairn_taxonomy: Option<KairnTaxonomySnapshot>` (et `kairn_configured: bool`) dans `ConsoleStatusResponse` (`/api/status`), sans jamais bloquer la route HTTP.

## Strategie de verification
- **Unit tests `bridget-transport`** : validation `RoadmapRef` (cas valides, XSS `javascript:`, espaces, longueurs limites) et invariance du JSON canonique quand `roadmap_ref: None`.
- **Unit tests `bridget-daemon`** :
  - parsing MCP `bridget_auto_delegate` et `bridget_delegate_graph` avec/sans `roadmap_ref` ;
  - persistance/lecture `NativeGraphRecord`, `Task`, `convergence_metrics_raw` (y compris migration sur base existante sans les 2 colonnes) ;
  - serveur TCP local mock dans `kairn_bridge::tests` : preuve de `POST /api/presence` (en-tete `Bearer`, payload ferme sans secret, deduplication, `finished` immediat, coupe-circuit apres 3 erreurs HTTP 500, non-blocage sur serveur lent) ;
  - serveur TCP local mock dans `kairn_bridge::tests` : preuve de `GET /api/taxonomy/global` (cache HIT dans TTL, repli silencieux hors-ligne, statut `disabled` sans config).
- **Test script Python** : execution de `scripts/kairn-cost-report.py` sur une base SQLite temporaire de test.
- **Verification console** : build + tests existants `console_ui` / `console_activity`, puis capture Avant/Apres WebP de la console Bridget pour `roadmap attach-proof`.
