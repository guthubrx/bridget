# Spécification 366 : Optimisation réseau et bas débit mobile du Bureau Bridget

**Branche** : `br-20261231-reseau-mobile-bas-debit`
**Date** : 2026-12-31
**Statut** : En cours (Paliers A + B + C complets)
**Dépendances** : Aucune spec ouverte bloquante. S'appuie sur le portail web existant (`main/web.mjs`), le service multi-postes (`main/server.mjs`, `main/peers.mjs`), le flux SSE existant (`/bureau/events`) et la boîte d'envoi hors ligne (`renderer/outbox.mjs`).

## 1. Demande initiale et Cadrage (Phase 0)

### Demande initiale de François
- Suite à l'audit comparatif approfondi entre T3Code (`/Volumes/8TB2/50-repos-archives/11.Repositories/t3code`) et Bridget Desktop (`apps/bridget-desktop`) pour une utilisation sur téléphone avec mauvaise réception, François a validé l'exécution complète des trois paliers : `$my-specify-all ont fait tout`.

### Demande reformulée
Concevoir, implémenter, mesurer et déployer dans Bridget Desktop l'ensemble des trois paliers d'allégement réseau pour l'usage mobile en bas débit et forte latence (Paliers A, B et C) :
- **Palier A (HTTP, actifs statiques, streaming, images)** :
  1. Cache HTTP conditionnel et immuable (`ETag` + `If-None-Match` -> `304`, `Cache-Control: private, max-age=31536000, immutable` sur actifs versionnés par empreinte de contenu) et empaquetage minimal des actifs statiques du Bureau (CSS, scripts tiers et graphe ESM) pour réduire drastiquement le nombre de requêtes au démarrage et tomber à ~0 octet transféré au rechargement.
  2. Compression HTTP native dans le serveur du Bureau (`zstd` > `br` > `gzip` dès 512 octets via `node:zlib` natif de Node 26), y compris sur les réponses JSON de `/bureau/api` (correction de l'appel `json(res, 200, ...)` qui omettait `req`) et pré-compression en cache mémoire borné des actifs statiques.
  3. Streaming des réponses locales par deltas de texte (`offset` + `delta`) au lieu de renvoyer tout le texte cumulé à chaque morceau, avec repli sûr vers le texte complet.
  4. Route HTTP binaire authentifiée pour les pièces et miniatures d'images (`GET /bureau/piece`) avec `ETag`, `Cache-Control: private, max-age=31536000, immutable`, `Accept-Ranges: bytes` / `206 Partial Content`, et génération de miniatures légères côté serveur (cache disque borné) pour remplacer les téléchargements pleine résolution en base64 dans du JSON.
- **Palier B (Synchronisation incrémentale, élagage, cache persistant, arrêt du polling inutile)** :
  5. Synchronisation incrémentale de l'arbre (`api.tree({ sinceRevision })`) ne transmettant que les éléments modifiés, ajoutés ou retirés (ou `{ unchanged: true }` si rien n'a changé), avec bascule transparente vers l'arbre complet si l'écart est trop grand ou le poste ancien.
  6. Synchronisation incrémentale de conversation (`api.thread({ id, deltaFrom })`) + allégement des sorties techniques brutes (`job.events[].output`) chargées à la demande via `stepDetail` + coalescence courte (50 à 80 ms) des rafales d'événements temps réel côté serveur.
  7. Cache local persistant dans le navigateur via IndexedDB pour l'arbre et les derniers fils ouverts (affichage instantané au démarrage à froid ou sortie de veille mobile, réconcilié ensuite par delta), isolé par appareil et poste, excluant les fils protégés par Silenio, et purgé à la déconnexion, tout en conservant intacte la boîte d'envoi hors ligne idempotente (`outbox.mjs`).
  8. Suppression du polling réseau redondant (`api.changes()` toutes les 15 s, `refreshChildren()` toutes les 20 s, `startTiles()` toutes les 20 s) lorsque le flux temps réel est actif et sain, et mise en sommeil complète lorsque l'onglet est masqué.
- **Palier C (WebSocket multiplexé compressé avec découpage et battement au repos)** :
  9. Canal WebSocket unique multiplexé (`GET /bureau/ws`, réutilisant `main/vendor/ws` déjà embarqué) avec compression par trame (`perMessageDeflate` dès 512 octets), portant à la fois les événements temps réel, les commandes RPC et les changements de zones observées, avec découpage des grandes trames (> 48 Ko) pour ne pas bloquer les petits messages sur lien cellulaire lent, battements cardiaques envoyés uniquement au repos (25 s d'inactivité), et repli automatique silencieux vers HTTP+SSE si WebSocket est indisponible.

**Exclusions strictes (périmètre préservé)** :
- Ne pas modifier les protocoles bas niveau inter-machines de Bridget : fédération SSH binaire (`crates/bridget-daemon/src/federation_relay.rs` BRMX v1) ni la sécurité mTLS épinglée TLS 1.3 inter-postes (`main/peers.mjs`).
- Ne jamais mettre en cache HTTP public ni dans IndexedDB des données de session, secrets, ou conversations protégées par Silenio.
- Ne jamais affaiblir les contrôles d'association d'appareil, de CSRF/Origine, de révocation immédiate, ni l'idempotence d'envoi hors ligne (`outbox.mjs`).

### Ce que cela apporte
- **Avant (mesuré sur la base réelle de François)** : un rechargement mobile transfère ~130 fichiers statiques sans cache (2,5 Mio gzip), chaque rafraîchissement d'arbre renvoie 724 Kio brut (83 Kio gzip) pour 678 agents, chaque rafraîchissement de fil renvoie 83 à 104 Kio brut, chaque token local renvoie tout le texte cumulé, chaque vignette 168 px télécharge l'original complet en base64 dans du JSON, et 3 boucles de polling tournent en continu même quand le flux temps réel fonctionne.
- **Après (objectif mesurable)** : rechargement à ~0 octet transféré (`304` / `immutable`), mise à jour d'arbre divisée par >20 (< 3 Kio compressé), mise à jour de fil divisée par >10, streaming linéaire $O(N)$ au lieu de quadratique $O(N^2)$, miniatures < 35 Kio en binaire caché au lieu de plusieurs Mo en base64, affichage immédiat au réveil mobile via IndexedDB, trafic de fond quasi nul au repos, et canal WebSocket compressé unique sans blocage de tête de ligne sur lien lent.

### Vocabulaire utile
- **Revalidation conditionnelle (`ETag` / `304 Not Modified`)** : le serveur associe une empreinte unique à chaque fichier ; si le téléphone possède déjà cette empreinte, le serveur répond « inchangé » en quelques dizaines d'octets sans renvoyer le fichier.
- **Actif immuable (`immutable`)** : fichier dont l'adresse web contient son empreinte ; le navigateur sait qu'il ne changera jamais et ne contacte même plus le serveur pour le vérifier.
- **Delta (différentiel)** : envoi des seuls éléments ajoutés, modifiés ou supprimés depuis la dernière version connue du client, au lieu de renvoyer toute la liste.
- **Coalescence** : regroupement sur une fenêtre très courte (50 ms) de plusieurs micro-notifications identiques en une seule trame réseau.
- **Multiplexage WebSocket** : utilisation d'une seule connexion persistante compressée pour transporter simultanément les événements temps réel et les requêtes de l'interface, en évitant de répéter les en-têtes HTTP à chaque appel.
- **Découpage de trames (48 Ko)** : découpage d'un gros message en petits morceaux pour permettre aux messages urgents (clics, frappes, deltas) de passer entre deux morceaux sur une connexion mobile lente.

## 2. Scénarios utilisateur (User Stories)

### US1 (P1 - Palier A) : Rechargement mobile instantané et actifs allégés
En tant qu'utilisateur sur téléphone, lorsque je recharge le Bureau ou que je reviens sur l'onglet, le navigateur réutilise son cache local immuable ou valide en `304` sans retélécharger les 160+ fichiers de l'application, et reçoit les réponses compressées en `zstd`, `br` ou `gzip`.
- **Acceptation** :
  - Premier chargement réduit le nombre de requêtes d'actifs statiques par empaquetage CSS/JS et sert les actifs compressés (`zstd`/`br`/`gzip`).
  - Second chargement transfère 0 octet pour les actifs versionnés (`immutable`) et `304` pour `index.html` si inchangé.
  - Les réponses `/bureau/api` >= 512 octets sont compressées directement par `web.mjs` selon `Accept-Encoding`.
  - Les routes sensibles (`/bureau/api`, `/bureau/session`, `/bureau/events`, `/bureau/pair`, `/bureau/logout`) gardent `Cache-Control: private, no-store`.

### US2 (P1 - Palier A) : Streaming local fluide en bas débit
En tant qu'utilisateur lisant une réponse locale (Ollama) en cours de génération, le flux temps réel ne transmet que les nouveaux caractères produits (`offset` + `delta`) au lieu de renvoyer l'intégralité du texte à chaque morceau.
- **Acceptation** :
  - Pour une réponse de 10 000 caractères émise en 100 morceaux, le volume total transmis est linéaire (~10-15 Kio) et non quadratique (~500 Kio).
  - Un client qui rejoint en cours de génération reçoit toujours le texte cumulé complet via `api.thread()`.
  - En cas d'écart d'offset ou de poste ancien envoyant `text`, le client reconstruit sans perte ni corruption.

### US3 (P1 - Palier A) : Images et miniatures binaires mises en cache
En tant qu'utilisateur consultant un fil contenant des captures d'écran sur mobile, les vignettes chargent des miniatures légères en binaire HTTP avec cache immuable, et l'agrandissement charge l'original en binaire HTTP avec support `Range` / `206`, sans surcoût base64 JSON.
- **Acceptation** :
  - `GET /bureau/piece?project=...&file=...&thumb=1` renvoie une miniature redimensionnée (<= 384 px) mise en cache disque, en binaire avec `ETag` et `Cache-Control: private, max-age=31536000, immutable`.
  - `GET /bureau/piece?project=...&file=...` renvoie l'original binaire avec `Accept-Ranges: bytes` et support `Range` (`206 Partial Content`).
  - Un appareil non associé ou révoqué reçoit `401`. Un identifiant invalide ou hors projet reçoit `400`/`404`.
  - Les postes distants sont pris en charge de manière transparente via le portail.

### US4 (P1 - Palier B) : Synchronisation incrémentale de l'arbre et des fils
En tant qu'utilisateur disposant de plusieurs centaines d'agents, les rafraîchissements de la colonne de gauche et du fil actif ne transfèrent que les deltas (`tree` avec `sinceRevision`, `thread` avec `deltaFrom`) et n'envoient plus les sorties techniques brutes (`job.events[].output`) tant qu'elles ne sont pas dépliées.
- **Acceptation** :
  - `api.tree({ sinceRevision })` renvoie `{ unchanged: true, revision }` quand rien n'a changé, ou `{ delta: true, baseRevision, revision, patch }` quand seuls quelques éléments ont bougé, ou un arbre complet en repli.
  - `api.thread({ id, deltaFrom, compactEvents: true })` renvoie `{ unchanged: true }` ou un delta (nouveaux/modifiés messages + jobs allégés) ou le fil complet en repli.
  - Déplier une étape d'outil dont la sortie a été élidée charge la sortie complète à la demande via `stepDetail`.
  - Les rafales d'événements temps réel côté serveur sont coalescées sur 50-80 ms sans retarder la fin de réponse (`job` terminal flushé immédiatement).

### US5 (P2 - Palier B) : Ouverture instantanée hors/bas débit via IndexedDB et zéro polling inutile
En tant qu'utilisateur ouvrant le Bureau sur téléphone après une mise en veille ou dans le métro, l'application affiche immédiatement le dernier arbre et le dernier fil connus depuis IndexedDB puis réconcilie par delta, et n'effectue aucun polling périodique redondant tant que le flux temps réel est vivant.
- **Acceptation** :
  - Le cache IndexedDB est cloisonné par `(outboxOwner, stationId)`, borné (1 arbre + 20 fils récents max), n'enregistre jamais les fils protégés par Silenio, et est purgé à la déconnexion ou révocation `401`.
  - Quand le flux temps réel est actif (`streamLive()`), `api.changes()`, `refreshChildren()` et le rafraîchissement des tuiles n'interrogent plus le serveur toutes les 15-20 s ; quand l'onglet est caché (`document.hidden`), les pollings sont suspendus.
  - La boîte d'envoi hors ligne (`outbox.mjs`) reste strictement inchangée dans ses garanties d'idempotence.

### US6 (P1 - Palier C) : Canal WebSocket multiplexé compressé avec découpage 48 Ko et repli HTTP/SSE
En tant qu'utilisateur sur une liaison mobile lente ou instable, le navigateur maintient un seul canal WebSocket (`/bureau/ws`) compressé (`perMessageDeflate`) pour les événements temps réel et les commandes RPC, découpe les réponses > 48 Ko en morceaux pour éviter tout blocage, n'envoie des pings qu'au repos, et bascule automatiquement sur HTTP+SSE si WebSocket échoue.
- **Acceptation** :
  - L'upgrade `GET /bureau/ws` exige SSO + `Origin === origin` + cookie d'appareil associé valide + limite de débit, et coupe la connexion immédiatement lors d'une révocation d'appareil.
  - Les commandes RPC et événements temps réel transitent sur le même socket avec la même sémantique d'erreur, de révocation et de sécurité que `/bureau/api` et `/bureau/events`.
  - Les messages > 48 Ko sont fragmentés en trames de <= 48 Ko et réassemblés sans bloquer un `ping` ou un `chunk` concurrent.
  - Les pings ne sont envoyés qu'après 25 s d'inactivité (zéro ping tant que du trafic circule).
  - Si WebSocket est refusé ou coupé, le client bascule automatiquement sur `POST ./api` + `EventSource('./events')` sans erreur visible ni perte de fonctionnalités.

## 3. Exigences fonctionnelles (FR)

- **FR-001** : `main/network.mjs` négocie `Content-Encoding` dans l'ordre `zstd`, `br`, `gzip` (en respectant les poids `q=`) dès 512 octets pour les réponses JSON et statiques compressibles, en utilisant `node:zlib` natif sans dépendance externe.
- **FR-002** : `main/web.mjs` passe `req` à `json(res, 200, {ok:true,value}, req)` sur `/bureau/api` et compresse les réponses statiques textuelles/JS/CSS/SVG/HTML/JSON avec un cache mémoire LRU borné (<= 32 Mio).
- **FR-003** : `main/web.mjs` calcule un `ETag` fort SHA-256 par actif statique, répond `304 Not Modified` sur correspondance `If-None-Match`, sert les actifs versionnés (`/bureau/a/<hash>/<file>` ou `?v=<hash>` validé) avec `Cache-Control: private, max-age=31536000, immutable`, et garde `Cache-Control: private, no-cache` + `ETag` sur les pages HTML.
- **FR-004** : `scripts/build.mjs` produit des paquets statiques consolidés (CSS bundle + scripts IIFE vendor bundle + bundle ESM applicatif ou manifeste d'empreintes) utilisés par `web.mjs` en mode portail web tout en préservant le fonctionnement natif Electron et tous les imports directs de tests.
- **FR-005** : `main/actions.mjs` et `main/service.mjs` émettent les `chunk` en format delta `{ type:'chunk', key, thread, offset, delta }` (avec repli `offset: 0, text` au reset) ; `renderer/conversation.mjs` et `renderer/tiles.mjs` reconstruisent via un helper unique qui gère deltas, resets, doublons et écarts d'offset.
- **FR-006** : `main/web.mjs` expose `GET /bureau/piece` (authentifié, `SameSite=Strict`, `Cross-Origin-Resource-Policy: same-origin`) servant les pièces en binaire avec `ETag`, `Cache-Control: private, max-age=31536000, immutable`, `Accept-Ranges: bytes` / `206 Partial Content`, et `thumb=1` générant et cachant sur disque une miniature <= 384 px (via `sips` sur macOS ou `python3`/Pillow/`ffmpeg` sur Linux, repli binaire original sinon).
- **FR-007** : `main/workspace.mjs`, `main/service.mjs`, `main/network.mjs` et `preload.cjs` exposent `pieceThumb` (lecture seule, autorisée à distance) afin que les miniatures de postes pairs soient générées sur le poste propriétaire puis servies en binaire caché par le portail.
- **FR-008** : `renderer/client.mjs` et `renderer/conversation.mjs` utilisent `GET /bureau/piece?...&thumb=1` pour les vignettes en mode navigateur et `GET /bureau/piece?...` pour la visionneuse agrandie, tout en conservant `pieceData` comme repli natif Electron.
- **FR-009** : `main/server.mjs` maintient un historique borné en mémoire des révisions d'arbre (<= 24 révisions) et répond à `api.tree({ sinceRevision })` par `{ unchanged: true, revision }`, `{ delta: true, baseRevision, revision, patch }`, ou l'arbre complet si l'écart dépasse 60 % ou si `sinceRevision` est inconnue.
- **FR-010** : `main/service.mjs`, `main/store.mjs` et `main/history.mjs` supportent `api.thread({ id, deltaFrom, compactEvents })` : élagage des champs `output`/`input` des `job.events` déjà persistés dans `steps` (marqués `hasDetail: true`, chargés à la demande via `stepDetail({ id, turn, seq })`), et réponse différentielle (`unchanged` ou `delta`) quand seuls des messages récents, brouillons ou jobs ont évolué.
- **FR-011** : `main/server.mjs` coalesce les rafales d'événements temps réel (`changed`, `chunk`, `pane-change`) sur une fenêtre de 50-60 ms par flux portail, avec vidage immédiat pour les transitions critiques (`job` terminal, `incoming`, `confirmed`, `issue`, `service-ready`).
- **FR-012** : `renderer/read-cache.mjs` stocke dans IndexedDB le dernier arbre et jusqu'à 20 fils récents par `(outboxOwner, stationId)`, ignore les fils protégés par Silenio, hydrate l'écran au démarrage à froid navigateur avant réconciliation réseau, et purge le cache à la déconnexion ou sur `401`.
- **FR-013** : `renderer/app.mjs` et `renderer/tiles.mjs` suppriment les appels périodiques toutes les 15-20 s quand le flux temps réel est vivant (`streamLive()`) et suspendent le polling lorsque `document.hidden === true`, tout en déclenchant une réconciliation delta unique à la reprise de visibilité ou au retour en ligne.
- **FR-014** : `main/web.mjs` et `main/ws-transport.mjs` exposent `GET /bureau/ws` en réutilisant `main/vendor/ws` avec `perMessageDeflate` (seuil 512 o), contrôle strict SSO + `Origin` + cookie d'appareil + quota + révocation immédiate, multiplexage événements + RPC + mise à jour dynamique des `zones`, découpage des trames > 48 Ko (`49152` octets) avec réassemblage, et battements cardiaques uniquement après 25 s d'inactivité.
- **FR-015** : `renderer/ws-client.mjs` et `renderer/client.mjs` utilisent `/bureau/ws` en priorité sur le navigateur, acheminent les événements et RPC (sauf `upload` binaire) par le tunnel unique, mettent à jour `zones` sans reconnecter, et basculent silencieusement sur `POST ./api` + `EventSource('./events')` en cas d'indisponibilité ou d'erreur WebSocket.

## 4. Critères de réussite mesurables (SC)

- **SC-001 (Rechargement statique)** : Le volume transféré d'un rechargement complet navigateur passe de ~2 500 Kio / ~130 requêtes à **< 5 Kio** (`304` + `immutable` 0 octet).
- **SC-002 (Premier chargement statique)** : Le nombre de requêtes HTTP d'actifs statiques au premier chargement est divisé par **>= 5** (<= 20 requêtes hors données utilisateur) et les actifs texte sont servis compressés (`zstd`/`br`/`gzip`).
- **SC-003 (Compression JSON)** : Une réponse `/bureau/api` de >= 512 octets est compressée directement par `web.mjs` (réduction >= 70 % sur un arbre réel).
- **SC-004 (Delta d'arbre)** : Un `refresh()` après modification d'un seul agent sur un arbre de 200+ agents transfère **< 5 %** du volume d'un `tree` complet (et < 120 octets si inchangé).
- **SC-005 (Delta de fil et élagage)** : Un `reload()` de fil après ajout d'un message transfère **< 15 %** d'un `thread` complet de 60 messages ; un fil avec sorties d'outils voit sa taille initiale réduite de **>= 40 %** tout en gardant l'accès complet au clic.
- **SC-006 (Streaming delta)** : Un flux local de 100 morceaux (10 Ko final) transfère **< 20 %** du volume de l'ancien format cumulatif.
- **SC-007 (Miniatures binaires)** : Une vignette d'image PNG/JPEG > 200 Ko est servie en miniature **< 40 Ko** en binaire HTTP avec `ETag`/`304` et `immutable`, sans base64 JSON ; une requête `Range` renvoie `206 Partial Content`.
- **SC-008 (Trafic de fond au repos)** : Avec flux temps réel actif et sans activité, le nombre de requêtes HTTP `changes`/`subagents`/`thread` émises en 60 secondes est **0** (contre >= 10 avant).
- **SC-009 (WebSocket multiplexé + 48 Ko)** : Sur `/bureau/ws`, un gros payload > 150 Ko est découpé en trames <= 48 Ko sans bloquer un `chunk` ou `ping` concurrent, aucun ping n'est envoyé pendant un échange actif, et une coupure WS bascule proprement sur HTTP+SSE.
- **SC-010 (Sécurité et non-régression)** : 0 régression sur `npm run lint`, les tests unitaires et les parcours navigateur existants (`board-browser.mjs`, `code-browser.mjs`, `piece-browser.mjs`, `browser-journey.mjs`) ; révocation d'appareil coupe immédiatement SSE et WS ; aucun fil Silenio écrit dans IndexedDB.
