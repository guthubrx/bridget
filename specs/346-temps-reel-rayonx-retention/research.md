# Recherche et décisions techniques : Lot 1 (`346-temps-reel-rayonx-retention`)

## Décision 1 : Flux temps réel navigateur et mobile par SSE (`GET /bureau/events`)

- **Décision** : Exposer `GET /bureau/events` en `text/event-stream; charset=utf-8` dans `apps/bridget-desktop/main/web.mjs`, authentifié par le même cookie `__Secure-BridgetBureau` et l'en-tête SSO `x-authenticated-sub` que `POST /bureau/api`, et brancher `EventSource` dans `apps/bridget-desktop/renderer/client.mjs` (`web.listen`).
- **Justification** :
  1. `EventSource` est natif dans tous les navigateurs desktop et mobiles, gère les cookies `SameSite=Strict` en même origine (`./events`), traverse nativement HTTP/1.1 et HTTP/2 derrière Caddy avec `X-Accel-Buffering: no`, et ne nécessite aucune bibliothèque WebSocket externe (respect de l'Article XIX).
  2. Le serveur IPC local (`main/server.mjs:318`) produit déjà les objets d'événements `{type, key, text, thread, phase, id, ...}`. Il suffit d'un registre d'abonnés `subscribeEvents(listener, stationId)` partagé entre le flux NDJSON Electron et le flux SSE du portail web.
- **Alternatives écartées** :
  - *WebSocket (`ws`)* : imposerait une dépendance npm supplémentaire ou une implémentation RFC 6455 manuelle alors que le canal descendant seul manque (les commandes montantes passent déjà par `POST ./api` avec garde CSRF `http-guard-kit`).
  - *Long-polling* : latence de reconnexion entre chaque morceau `chunk` pendant le streaming d'une réponse.
- **Impact maintenabilité (Article XX)** : Supprime l'écart de comportement entre Electron et le navigateur (qui avait `listen: () => () => {}`), simplifie `settle()` dans `receipts.mjs` et réduit de > 90 % le bruit réseau de `poll()`.

## Décision 2 : Relais d'événements et pool Keep-Alive mTLS sur les lectures entre postes associés (`peers.mjs`)

- **Décision** :
  1. Conserver `agent: false` sur les appels modifiants (conformément à `connection.mjs:23` et `b55a3734`, afin qu'aucune action non idempotente ne touche une connexion en train de se fermer), et utiliser un `https.Agent({ keepAlive: true, maxSockets: 6, keepAliveMsecs: 30000 })` dédié par pair **uniquement sur les lectures idempotentes** (`read === true` dans `peers.mjs:153`, déjà protégées par un second essai automatique sur erreur transitoire), détruit proprement dans `close()`.
  2. Ajouter une route mTLS `GET /bureau/1/events` dans `peers.mjs` ouverte à la demande uniquement tant qu'au moins un abonné local ou navigateur observe ce poste distant (`refCount > 0`), avec reconnexion exponentielle si le pair redémarre.
- **Justification** : Élimine les poignées de main TLSv1.3 répétées sur les lectures inter-postes fréquentes tout en garantissant zéro risque de double exécution ou d'erreur `ECONNRESET` sur une écriture.
- **Alternatives écartées** : Relayer en permanence les événements de tous les pairs même sans spectateur (gaspillage réseau inutile).
- **Impact maintenabilité** : Confiné dans `peers.mjs` (~65 lignes), fermé proprement par `mesh.close()`.

## Décision 3 : Découplage `reloadThread` / `refreshTree`, mémoïsation des messages et `content-visibility`

- **Décision** :
  1. Dans `renderer/app.mjs`, scinder `reload()` pour qu'un événement ciblant un autre fil (`e.thread && e.thread !== s.f?.id`) rafraîchisse uniquement l'arbre (`refresh()`) sans appeler `api.thread()`, et préparer un descripteur par tuile (`s.panes` synchronisé avec `s.f`) pour accueillir la mosaïque du Lot 3 sans réécriture.
  2. Dans `renderer/conversation.mjs`, mémoïser le HTML produit par `display(m)` dans une `Map` bornée (max 600 entrées) indexée par une clé d'état déterministe `(threadId, m.id, m.time, m.body.length, m.summary?.length, briefFlag, jobPhase, jobEventsLen, jobEnded, playerState, silenioRev)`. `feed.mjs` (`updateRows`) existant compare déjà les signatures HTML avant de toucher au DOM : en évitant en amont l'appel `prose()` sur les messages inchangés, le coût CPU par événement passe de $O(N)$ à $O(1)$.
  3. Dans `renderer/desktop.css`, appliquer `content-visibility: auto; contain-intrinsic-size: auto 132px;` sur les articles de message terminés hors lecture audio active, et utiliser `updateRows` de `feed.mjs` pour les blocs racines de `navigation.mjs` afin de ne pas détruire les lignes inchangées de la barre latérale.
- **Justification** : Réutilise `renderer/feed.mjs` déjà éprouvé en production (`1.4.63`) au lieu d'inventer un framework de DOM virtuel. `content-visibility: auto` est accéléré nativement par Chromium/Electron et les navigateurs modernes tout en préservant `Ctrl+F` et l'accessibilité.
- **Alternatives écartées** : Virtualisation JS par hauteur estimée retirant les nœuds du DOM (casse la recherche native du navigateur, les ancres de passages `showPassage` et la sélection multi-messages).

## Décision 4 : Observabilité locale « Rayon X » (`main/tracer.mjs`)

- **Décision** : Créer un module léger `main/tracer.mjs` sans dépendance externe :
  - Anneau mémoire borné (`500` derniers événements/spans + index par `jobKey` pour conserver les jalons `emitted`, `accepted`, `firstChunk`, `finished`, `inspect` des 200 dernières missions).
  - Écriture asynchrone non bloquante en JSONL dans `<dir>/traces.jsonl` (droits `0o600`), avec rotation automatique à `2 Mio` vers `traces.jsonl.1` (plafond disque strict <= 4 Mio).
  - Zéro donnée personnelle : seuls `ts`, `kind`, `name`, `station`, `jobKey`, `phase`, `durationMs`, `ttftMs`, `dbWaitMs`, `ok`, `errorCode` sont enregistrés.
  - Exposition via la commande `diagnostics` (déclarée dans `service.mjs`, `network.mjs` et `preload.cjs`) et rendu humain dans `renderer/receipts.mjs` (bloc dépliable « Rayon X : délais et étapes ») et `renderer/settings.mjs` (section À propos / Diagnostics).
- **Justification** : Permet de mesurer avant/après chaque lot et donne à François la transparence complète inspirée du `LocalFileTracer` de T3 Code, directement intégrée aux reçus Bridget.

## Décision 5 : Optimisation mémoire SQLite respectant `checkpoint.mjs`, rétention réglable (`1 / 7 / 30 j`) et compactage incrémental (`main/retention.mjs`)

- **Décision** :
  1. **Préserver `PRAGMA synchronous=FULL` et le seuil par défaut `wal_autocheckpoint=1000`** dans `main/store.mjs` : l'audit de l'existant a montré que `main/checkpoint.mjs` (`followJournal`, vérifié par `test/sync.test.mjs:455`) déporte déjà la recopie WAL vers un `Worker` dédié (`bureau-recopie`) en exigeant `synchronous=FULL` et `wal_autocheckpoint=1000` au départ. Ajouter en revanche `PRAGMA temp_store=MEMORY;`, `PRAGMA cache_size=-32768;` (32 Mio de cache de pages en RAM au lieu de 2 Mio par défaut, crucial sur une base de 19 Gio) et `PRAGMA journal_size_limit=67108864;` (64 Mio), ainsi que `PRAGMA auto_vacuum=INCREMENTAL;` sur toute base neuve avant création des tables.
  2. Créer `main/retention.mjs` piloté par `prefs.retentionDays` (`1`, `7` par défaut, ou `30` jours) :
     - **Sorties brutes volumineuses (`steps` / `outputs`)** : pour les étapes antérieures à `now - days * 86400_000` dont le blob compressé dans `outputs` dépasse `4096` octets (hors fil actuellement en cours d'exécution), remplacer par lots de `150` lignes dans une transaction courte `steps.detail` par le condensé d'un témoin JSON `{expired: true, purgedAt, compressedBytes, retentionDays}`. Le déclencheur SQLite existant `replace_output` (`main/history.mjs:69`) supprime automatiquement les blobs `outputs` devenus orphelins ! Dans `history.mjs` (`detail()`), si `data?.expired === true`, restituer un message français explicite.
     - **Sous-agents éphémères terminés (`jobs`)** : supprimer par lots de `200` les lignes `jobs` où `kind = 'delegate'`, `phase IN ('finished','cancelled','refused','failed')`, `ended < cutoff` et qui ne sont référencées par aucun `messages.job` ni `messages.result`.
     - **Caches fichiers `~/.cache/bridget-core/agent-names` et `agent-pids`** : parcourir sans suivre de liens symboliques (`lstatSync`), vérifier `uid === process.getuid()`, ignorer les fichiers récents (`mtimeMs >= cutoff`) ou rattachés à un agent connu actif, et pour `agent-pids` vérifier par `process.kill(pid, 0)` que le processus n'existe plus (`ESRCH`) avant `unlinkSync`.
     - **Récupération disque** : exécuter `PRAGMA wal_checkpoint(PASSIVE)` puis, si `PRAGMA auto_vacuum` vaut `2` (incrémental), `PRAGMA incremental_vacuum(256)` par passe, et remonter dans le bilan `freelistPages`, `pageSize`, `reclaimableBytes` et `dbBytes` pour afficher l'état exact dans `Paramètres > Exécution`.
- **Justification** : S'appuie directement sur le schéma et le trigger `replace_output` existants de `history.mjs`, respecte tous les garde-fous du lot Kairn `BR-DESKTOP-HISTORIQUE-TAILLE` (100 % des messages/pièces/résumés intacts, transactions courtes < 50 ms) et aligne le réglage avec la maquette validée par François (`24 heures` / `7 jours (recommandé)` / `30 jours`).
