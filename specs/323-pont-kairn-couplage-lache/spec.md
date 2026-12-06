# Spec 323 : Pont Kairn a couplage lache (references reciproques, presence ephemere et taxonomie)

- **Feature ID** : `323-pont-kairn-couplage-lache`
- **Chantier Kairn** : `BR-C6-PONT-KAIRN` (`spec323-lot1a-roadmap-ref-liens`, `spec323-lot1b-presence-ephemere`, `spec323-lot2-cache-taxonomie-kairn`)
- **Branche de travail** : `main` (consigne permanente du depot Bridget)
- **Statut** : Implemente et verifie (pret pour livraison)
- **Date** : 2026-12-06

## 1. Demande initiale, reformulation (Phase 0) et garde-fous

### Demande initiale
Mettre en place le pont a couplage lache entre Bridget et Kairn selon les recommandations issues de la revue adversariale commune avec l'agent `kairn`, en respectant strictement les 4 lignes rouges, apres inscription prealable dans la roadmap Kairn.

### Demande reformulee (Phase 0)
Concevoir, specifier, implementer, tester et livrer en production dans `/Users/moi/Nextcloud/10.Scripts/64.bridget` un pont a couplage lache entre Bridget et Kairn en trois increments compatibles entre eux :
1. **Lot V1-A (`roadmap_ref`, 0 reseau)** : champ optionnel type `roadmap_ref: { project_id, item_id, url? }` dans `bridget_auto_delegate` et `bridget_delegate_graph` (niveau graphe et surcharge optionnelle par etape), persistance SQLite retrocompatible (dont `convergence_metrics_raw`), exposition JSON (`/api/activity`, `bridget_task_status`, `bridget_graph_status`), badge cliquable dans la console web Bridget et script hors-ligne `scripts/kairn-cost-report.py` croisant couts reels Bridget et valeur/ETA Kairn.
2. **Lot V1-B (`POST /api/presence`, flux sortant best-effort `Bridget -> Kairn`)** : emetteur asynchrone strictement opt-in (jeton Kairn configure localement dans `~/.config/roadmap/client.json` ou variables `ROADMAP_URL`/`ROADMAP_TOKEN`), hors mutex, timeout <= 2 s, coupe-circuit silencieux et payload ferme (aucun prompt, aucun secret, aucun chemin prive), pour les seules missions et graphes portant un `roadmap_ref`.
3. **Lot V2 (Cache local lecture seule `GET /api/taxonomy/global`)** : lecteur en cache local lecture seule de la taxonomie canonique Kairn (TTL 15 min, non bloquant, repli silencieux), expose en lecture seule dans `/api/status` de la console Bridget.

### Lignes rouges inviolables (exclusions explicites)
- **LR-1 (Aucune double source de verite)** : Bridget ne modifie jamais `statut` (`sur_main`, `en_prod`), `chargeReelle`, `preuves` ni `A arbitrer` dans Kairn.
- **LR-2 (Aucune dependance bloquante)** : toute panne, lenteur ou absence de Kairn laisse 100 % des admissions, graphes et demarrages Bridget fonctionnels sans latence ni erreur.
- **LR-3 (Aucune mutation cachee du `canonical`)** : le daemon Bridget ne fetche jamais Kairn pour modifier un prompt ou une enveloppe de delegation avant admission (l'injection du `briefing` Kairn reste a la charge du coordinateur appelant).
- **LR-4 (Aucun spawn depuis Kairn, aucune exposition reseau supplementaire de Bridget, zero nouvelle dependance Cargo externe)**.

### Dependances avec les specs existantes
- Spec `314` (`convergence_metrics_raw` dans `crates/bridget-daemon/src/convergence_metrics.rs`)
- Spec `316` et `317` (graphes de missions dans `crates/bridget-daemon/src/daemon/native_graphs.rs`)
- Spec `319` (vue Activite et Graphes dans `crates/bridget-daemon/src/console_activity.rs` et `assets/console/views/activity.js`)

## 2. User Stories et criteres d'acceptation

### US-1 (P1, Lot V1-A) : Attacher un `roadmap_ref` type aux delegations et graphes et naviguer vers Kairn
En tant qu'agent coordinateur ou utilisateur, je peux associer une reference Kairn (`project_id`, `item_id`, `url` optionnelle) a un appel `bridget_auto_delegate` ou `bridget_delegate_graph` afin de relier directement chaque mission et chaque graphe a son lot roadmap.

**Criteres d'acceptation :**
1. **Validation stricte** : `project_id` (1..=64 car. `[A-Za-z0-9._-]`), `item_id` (1..=128 car. `[A-Za-z0-9._-]`), `url` optionnelle (<= 512 car., schema `https://` ou `http://127.0.0.1` / `http://localhost` uniquement, sans espace ni caractere de controle). Toute valeur hors contrat est refusee proprement avant admission (`InvalidParams`).
2. **Retrocompatibilite totale** : une delegation ou un graphe sans `roadmap_ref` produit un JSON canonique identique octet pour octet a l'existant, et les lignes SQLite historiques se relisent sans migration destructive.
3. **Heritage graphe -> etapes/taches** : si le graphe porte un `roadmap_ref`, chaque etape et chaque sous-tache de ce graphe en herite sauf surcharge explicite sur l'etape.
4. **Exposition et console** : `roadmap_ref` est expose dans `bridget_task_status`, `bridget_graph_status`, `/api/activity` et `/api/activity/detail` ; la console Bridget affiche un badge sobre cliquable vers l'URL Kairn (ou un badge texte non cliquable si aucune URL sure n'est disponible), conforme a la CSP stricte (`style-src 'self'`).
5. **Croisement cout/valeur hors-ligne** : `convergence_metrics_raw` enregistre `roadmap_project` et `roadmap_item`, et `scripts/kairn-cost-report.py` produit un resume JSON/Markdown croisant jetons, duree et iterations Bridget par `project_id / item_id` (et avec les ETA/impacts Kairn si un export ou API Kairn est fourni).

### US-2 (P1, Lot V1-B) : Emettre la presence ephemere sortante vers Kairn sans couplage dur
En tant qu'utilisateur consultant Kairn (`Tour de controle` / `RM-15-VUE-FLOTTE-MULTI`), je vois si un lot pris en charge est reellement actif dans Bridget, sans exposer Bridget sur Internet et sans impacter les performances ni la disponibilite de Bridget.

**Criteres d'acceptation :**
1. **Opt-in strict** : si ni `ROADMAP_URL`+`ROADMAP_TOKEN` ni `~/.config/roadmap/client.json` ne sont presents, aucun appel reseau ni thread de presence n'est active.
2. **Asynchrone non bloquant** : l'emission se fait dans un thread worker dedie via canal borne (`try_send`, hors mutex daemon), avec timeout HTTP strict <= 2 s.
3. **Payload ferme** : seuls les champs `{project_id, item_id, state, phase?, iteration?, max_iterations?, agent_id, graph_id?, task_id?, console_url?, observed_at}` sont emis (`state` dans `"starting" | "running" | "converging" | "idle" | "finished"`). Aucun prompt, secret, chemin local ni sortie d'outil n'est emis.
4. **Anti-spam et coupe-circuit** : deduplication par `(project_id, item_id, state, phase, iteration)` avec rafraichissement periodique <= 1 ping / 60 s (emission immediate sur transition d'etat ou `finished`). Apres 3 echecs consecutifs, le coupe-circuit suspend les envois (backoff 60 s -> 120 s -> 300 s) sans erreur visible dans les missions.

### US-3 (P2, Lot V2) : Lire la taxonomie canonique Kairn en cache lecture seule
En tant qu'operateur de Bridget, je peux consulter la taxonomie canonique Kairn mise en cache en lecture seule dans `/api/status` afin de preparer l'alignement des domaines sans dependre de la disponibilite temps reel de Kairn.

**Criteres d'acceptation :**
1. **Opt-in et lecture seule** : interroge `GET {url}/api/taxonomy/global` avec `Authorization: Bearer {token}` et timeout <= 2 s uniquement si Kairn est configure ; aucune ecriture vers Kairn.
2. **Cache borne non bloquant** : TTL 15 minutes (900 s) en memoire ; `/api/status` retourne immediatement la derniere valeur en cache (`null` si absente) et declenche au plus un rafraichissement asynchrone hors chemin critique si le cache est perime.
3. **Resilience hors-ligne** : si Kairn est injoignable ou renvoie une erreur, le dernier cache valide est conserve (ou `status: "unavailable"` sans faire echouer `/api/status`).

## 3. Exigences non fonctionnelles et mesurables
- **NFR-1 (Latence zero sur le chemin critique)** : `admit`, `tick` et `/api/status` ne font jamais d'appel reseau synchrone vers Kairn (temps ajoute < 1 ms en memoire).
- **NFR-2 (Securite)** : aucun jeton Kairn (`rdm_...`) n'est ecrit dans les logs, les erreurs, SQLite ou les reponses API ; validation stricte anti-XSS des URL `roadmap_ref`.
- **NFR-3 (Zero nouvelle dependance Cargo)** : reutilisation de `minreq`, `serde`, `serde_json`, `rusqlite` deja presents dans `Cargo.toml`.
- **NFR-4 (Tests automatises)** : tests unitaires couvrant validation `RoadmapRef`, retrocompatibilite canonical/SQLite, payload ferme + coupe-circuit sur serveur TCP local mock, cache taxonomie + repli hors-ligne, et test du script `scripts/kairn-cost-report.py`.
