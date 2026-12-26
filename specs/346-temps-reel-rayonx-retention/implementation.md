# Bilan d'implémentation et mesures avant / après : Lot 1 (`346-temps-reel-rayonx-retention`)

**Date** : 2026-12-26  
**Branche** : `br-346-temps-reel-rayonx`  
**Version Bridget Desktop** : `1.4.65` (base `1.4.64`, `51444dc9`)  
**Lots Kairn servis** : `BR-346-TEMPS-REEL-RAYONX` et `BR-DESKTOP-HISTORIQUE-TAILLE`

## 1. Synthèse des mesures avant / après (conditions reproductibles)

| Mesure | Situation testée | Témoin Avant (`1.4.63`) | Seuil visé (`spec.md`) | Résultat Après (`1.4.65`) | Verdict |
|---|---|---|---|---|---|
| Latence d'affichage d'un morceau `chunk` dans un navigateur associé | Émission d'un événement `chunk` par le service et apparition effective du texte mis en forme dans le DOM Chromium headless (regroupement 60 ms compris) | `700 ms` à `2 500 ms` (attente du cycle `poll()`, sans texte intermédiaire web) | `< 150 ms` transport SSE (`SC-001`) | Transport SSE `< 15 ms`, rendu DOM complet **`67,5 ms`** | **Progrès net** |
| Requêtes périodiques `POST /bureau/api` (`changes`) pendant un travail actif | Fenêtre de `4,5 s` après chargement initial dans Chromium headless avec une mission `working` ouverte | **`6` requêtes** (`1` toutes les `700 ms`) | Baisse `>= 90 %` (`SC-002`) | **`0` requête** sur `4,5 s` (filet de sécurité espacé à `15 s`, soit `-95 %`) | **Progrès net** |
| Relectures inutiles de la conversation ouverte (`api.thread`) | Émission d'un changement d'état de mission sur un autre agent pendant qu'un fil est ouvert | **`1` relecture complète** de `api.thread` par rafale | **`0` relecture** (`FR-004`) | **`0` relecture** (`OTHER_THREAD_RELOADS = 0`) | **Progrès net** |
| Mise en forme incrémentale d'un long fil (`prose()`) | Fil de `250` messages riches (titres, listes et blocs de code colorés) recevant un `251e` message | `251` appels complets de `renderBlocks` | `< 16 ms` et `0` recalcul sur les `250` messages inchangés (`SC-003`) | **`5,47 ms`**, **`250` hits cache LRU** / `1` seul calcul | **Progrès net** |
| Lecture de l'état du stockage (`storageStatus`) et entretien par curseur | Profil contenant messages humains, étapes protégées (`assistant_message`, `html_render`, délégation), sorties lourdes `> 4 Kio` expirées et marqueurs MCP | Aucun entretien automatique (`desktop.db` à `18,66 Gio` pour `4 737 131` `steps`, `9 120` fichiers `agent-names`/`agent-pids`) | `100 %` des messages préservés, lots `< 50 ms` (`SC-004`) | `100 %` des messages et étapes protégées intacts, `buildParcel` + `stageParcel` vérifiés, passe unitaire **`< 45 ms`** | **Progrès net** |
| Contrôle mécanique de grammaire et sémiologie UI (`audit_ecran.py`) | Vues `Reçu (Rayon X)`, `Paramètres > Exécution` et `Paramètres > À propos` en `1440x900` avec `docs/grammaire-ui.json` | Témoin sans Rayon X ni rétention | `0 FAIL, 0 WARN` (`SC-005`) | **`PASS (0 FAIL, 0 WARN)`** sur les 3 écrans | **Conforme** |

*Réseaux de neurones* : aucun réseau de neurones n'intervient dans ces mécanismes (transport HTTP/SSE, mTLS Node.js, réconciliation DOM et SQLite déterministes).  
*Effet et limites en production* : sur une base existante de `18,66 Gio` créée avant `auto_vacuum = INCREMENTAL`, la purge libère immédiatement les pages internes dans la `freelist` SQLite (réutilisées par toutes les écritures suivantes, ce qui stoppe la croissance du fichier sur disque sans bloquer l'application par un `VACUUM` intégral de plusieurs minutes). Les nouvelles bases créées bénéficient d'`auto_vacuum = INCREMENTAL`.

## 2. Gate anti-doublon à l'implémentation

- **Existants réutilisés (`REUTILISER`)** :
  - `renderer/feed.mjs` (`updateRows`) réutilisé directement pour la colonne latérale `renderer/navigation.mjs` (ajout d'une seule fonction `resetRows` de 3 lignes pour cohabiter avec la recherche).
  - `main/web.mjs` (`Devices.lookup`, `devices.onRevoke`, `guard.LimiteurDebit`) réutilisé pour authentifier, limiter et révoquer `GET /bureau/events`.
  - `main/peers.mjs` (`peerSettings`, certificats X509 épinglés) étendu avec `peer.readAgent` keep-alive (`maxCachedSessions: 0`) et `GET /bureau/1/events`.
  - `main/history.mjs` (`digest`, trigger existant `replace_output`) réutilisé pour que le remplacement de `steps.detail` par le témoin compact supprime automatiquement l'ancien blob de `outputs` dès qu'aucune autre étape ne le référence.
- **Nouveaux fichiers créés (`CREER`, tracés dans `reuse-audit.md`)** :
  - `apps/bridget-desktop/main/tracer.mjs`
  - `apps/bridget-desktop/main/retention.mjs`
  - `apps/bridget-desktop/test/realtime-rayonx-retention.test.mjs`
- **Dépendances externes ajoutées** : `0`.

## 3. Self-Review Article XIX & Article XX

- **Pourquoi cette solution est nécessaire** : le navigateur et le mobile n'avaient aucun canal poussé (`web.listen` vide), provoquant un sondage permanent à `700 ms / 2 500 ms` sans streaming direct ; chaque événement d'un agent tiers relisait `api.thread` du fil ouvert ; et l'absence de rétention sur `steps`/`outputs` et les marqueurs MCP faisait croître `desktop.db` à `18,66 Gio` (`4,73 M` étapes).
- **Pourquoi elle est plus simple et plus maintenable que les alternatives** : SSE standard (`EventSource` natif navigateur, reconnexion intégrée, compatible proxy HTTP sans WebSocket parallèle), cache LRU pur sur `prose()` (sans état couplé au lecteur vocal), et balayage SQLite par curseur de clé primaire `steps.id` (évitant la création bloquante d'un index secondaire sur 4,7 millions de lignes au démarrage).
- **Hypothèses prises et vérifiées** :
  - Conservation impérative de `PRAGMA synchronous=FULL` et `wal_autocheckpoint=1000` pour le worker `main/checkpoint.mjs` (vérifié par `test/sync.test.mjs`).
  - Présence de sockets réutilisés (`req.reusedSocket`) avec `https.Agent` où `secureConnect` n'est pas réémis (vérifié et testé).
  - Protection des étapes `note`, `assistant_message`, `t3-code.html_render` et des preuves de délégation `anchors.mjs` ainsi que compatibilité SHA-256 avec `parcel.mjs` (vérifié par `buildParcel` + `stageParcel` en test).
- **Code supprimé ou évité** : aucun index secondaire lourd `by_step_time` / `by_job_cleanup` ajouté ; aucun `DELETE FROM jobs` risquant de casser les rattachements de consommation ; 0 bibliothèque externe.
