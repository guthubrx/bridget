# Plan d'architecture : Spec 366 (Réseau mobile bas débit)

**Date** : 2026-12-31
**Branche** : `br-20261231-reseau-mobile-bas-debit`
**Spécification** : `/Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20261231-reseau-mobile-bas-debit/specs/366-reseau-mobile-bas-debit/spec.md`

## 1. Vérification Constitution

- **Article I (Langue)** : Tous les artefacts SpecKit sont en français.
- **Article XVI (Worktrees)** : Travail isolé dans `.worktrees/br-20261231-reseau-mobile-bas-debit`.
- **Article XVIII (Complexité)** :
  - Streaming `chunk` passe de $O(N^2)$ octets transmis à $O(N)$.
  - `treeDiff` construit des maps $O(N)$ par clé (jamais de boucle imbriquée $O(N^2)$).
  - `threadDelta` utilise des requêtes SQL indexées (`by_thread`, `by_job_thread`) et des Maps $O(M)$.
  - Cache mémoire de compression borné (LRU <= 32 Mio) et historique `tree` borné (<= 24 révisions).
- **Article XIX (Minimalisme)** :
  - Zéro nouvelle dépendance npm (`node:zlib` natif Node 26, `main/vendor/ws` déjà embarqué, `sips`/Pillow système, IndexedDB navigateur natif).
  - Réutilisation directe de `main/network.mjs`, `main/web.mjs`, `main/server.mjs`, `main/service.mjs`, `main/workspace.mjs`, `main/history.mjs`, `renderer/client.mjs`, `renderer/app.mjs`, `renderer/tiles.mjs`, `renderer/conversation.mjs`, `renderer/story.mjs`.
  - Seulement 4 petits modules cohérents ajoutés lorsque la responsabilité est nouvelle et isolable pour tests unitaires :
    1. `main/ws-transport.mjs` (protocole WS multiplexé + découpage 48 Ko + battement au repos côté serveur)
    2. `main/sync-delta.mjs` (fonctions pures `diffTree`, `diffThread`, coalescence d'événements - partagé/testable sans démarrer SQLite)
    3. `renderer/ws-client.mjs` (client WS multiplexé + réassemblage 48 Ko + battement au repos + repli)
    4. `renderer/read-cache.mjs` (cache IndexedDB lecture seule + `applyTreeResponse` / `applyThreadResponse` / `applyChunkDelta`)
- **Article XX (Explicabilité)** : Protocole WS versionné (`v: 1`), invariants documentés dans `data-model.md`, repli automatique testable sur chaque mécanisme.
- **Article XXII (Optimisation mesurée)** : Banc de mesure reproductible avant/après (octets transférés sur rechargement, `treeDiff`, `threadDelta`, `chunk` delta, miniature binaire, trafic au repos 60 s, fragmentation WS 48 Ko).

## 2. Architecture par palier

### Palier A : Compression HTTP, cache immuable, actifs consolidés, streaming delta, images binaires
1. **`apps/bridget-desktop/main/network.mjs`** :
   - Remplacer `acceptsGzip` par `negotiateEncoding(acceptEncoding)` supportant `zstd` > `br` > `gzip` avec respect des `q=0` et priorités.
   - Ajouter `compressBuffer(raw, encoding, { staticAsset })` (seuil 512 octets, `zstdCompressSync` / `brotliCompressSync` / `gzipSync`).
   - Mettre à jour `json(res, status, body, req)` pour utiliser `negotiateEncoding` dès 512 octets.
   - Exporter `allowedRemote` avec `pieceThumb` ajouté (et parité `preload.cjs`).
2. **`apps/bridget-desktop/scripts/build.mjs`** :
   - Générer `renderer/vendor/app-bundle.css` (concaténation ordonnée des 16 feuilles CSS de `index.html`, avec réécriture `url(vendor/` -> `url(`) et `renderer/vendor/vendor-bundle.js` (concaténation ordonnée des 10 scripts IIFE de `index.html`).
   - Conserver les fichiers sources intacts pour Electron natif et tests unitaires.
3. **`apps/bridget-desktop/main/web.mjs`** :
   - Indexer à la demande les actifs de `renderer/` (empreinte SHA-256 tronquée à 12 hex + `ETag` fort + cache LRU de versions compressées <= 32 Mio).
   - Supporter le paramètre de version `?v=<hash12>` sur les actifs statiques : si `v` correspond à l'empreinte actuelle du fichier, servir avec `Cache-Control: private, max-age=31536000, immutable` ; sinon servir avec `Cache-Control: private, no-cache` + `ETag` (zéro rupture de chemins relatifs `import.meta.url` ni `url(vendor/inter.woff2)`).
   - Sur `index.html` servi par `web.mjs` :
     - Remplacer les 16 `<link rel="stylesheet">` par le seul `<link rel="stylesheet" href="vendor/app-bundle.css?v=<hash>">` (si présent sur disque, repli gracieux sinon).
     - Remplacer les 10 `<script src="vendor/...js">` par `<script src="vendor/vendor-bundle.js?v=<hash>">` (si présent).
     - Injecter un `<script type="importmap">` mappant chaque `./<mod>.mjs` et `./vendor/<mod>.mjs` de `renderer/` vers `./<mod>.mjs?v=<hash>`, pointer `src="app.mjs?v=<hash>"`, et ajouter l'empreinte CSP exacte `'sha256-<hash-importmap>'` dans `script-src` de `index.html` (zéro `'unsafe-inline'`).
     - Servir `index.html` avec `ETag` + `Cache-Control: private, no-cache` + gestion `If-None-Match` -> `304`.
   - Corriger `json(res, 200, {ok:true,value}, req)` sur `/bureau/api` (et `session` / `session-policy`).
   - Ajouter `GET /bureau/piece?project=<uuid>&file=<uuid>&station=<id>&thumb=1&w=384` :
     - Authentification complète (`devices.lookup` + SSO), validation stricte UUID, lecture locale ou via RPC `pieceThumb`/`pieceData` si poste distant.
     - `ETag`, `If-None-Match` -> `304`, `Cache-Control: private, max-age=31536000, immutable`, `Accept-Ranges: bytes`, support `Range: bytes=start-end` -> `206 Partial Content`.
   - Mettre à jour CSP pour autoriser WebSocket même origine (`connect-src 'self' wss://<host>` et `ws:` sur hôte local de test) et `peers.mjs` pour exclure les deltas du cache de consultation hors ligne `copies` et autoriser `pieceThumb` en lecture.
4. **`apps/bridget-desktop/main/workspace.mjs` + `main/service.mjs`** :
   - Ajouter `workspace.pieceBinary(p, id, { thumb, maxDim })` et `workspace.pieceThumb(p, id, maxDim)` avec génération de miniature via `sips` (macOS) ou `python3`+PIL / `ffmpeg` (Linux), cache disque borné dans `cacheRoot/thumbs/`, et fallback binaire original.
   - Exposer `commands.pieceThumb` dans `service.mjs`, `network.mjs`, `preload.cjs`.
5. **`apps/bridget-desktop/main/actions.mjs` + `main/service.mjs` + `renderer/conversation.mjs` + `renderer/tiles.mjs`** :
   - Émettre les `chunk` en `{ type:'chunk', key, thread, offset, delta }` (avec repli `offset: 0, text` au premier bloc ou reset).
   - Reconstruire dans `service.mjs` (`partials`) et côté client via `applyChunkDelta`.
6. **`apps/bridget-desktop/renderer/client.mjs` + `renderer/conversation.mjs`** :
   - Ajouter `pictureUrl(id, file, { thumb })` en mode navigateur pointant vers `./piece?project=...&file=...&station=...` (`&thumb=1` pour vignettes, sans `thumb` pour lightbox), et conserver `picture()` base64 pour Electron natif et `pdfBytes()` (qui peut aussi utiliser `./piece` binaire en mode navigateur !).

### Palier B : `treeDiff`, `threadDelta`, élagage `output`, coalescence, IndexedDB, arrêt du polling
7. **`apps/bridget-desktop/main/sync-delta.mjs`** :
   - `diffTree(prevTree, nextTree)` : calcule un patch minimal par collection indexée (`projects`, `businessProjects`, `groups`, `labels`, `agents`, `snoozed`, `alerts`, `jobs`, `recent`, `agentLabels`) + champs scalaires modifiés. Retourne `null` si la taille du patch >= 60 % du complet.
   - `diffThread(prevThread, nextThread)` / `buildThreadDelta(thread, deltaFrom)` : calcule les messages ajoutés/modifiés/retirés et métadonnées/jobs changés par rapport au curseur `deltaFrom`.
   - `createEventCoalescer(send, { delayMs: 55 })` : regroupe les `changed` redondants et concatène les `chunk` deltas consécutifs sur 55 ms, avec flush immédiat sur événement critique (`job` terminal, `incoming`, `confirmed`, `issue`, `service-ready`, `peer-stream-down`).
8. **`apps/bridget-desktop/main/server.mjs` + `main/service.mjs` + `main/history.mjs`** :
   - Maintenir un cache borné (24 entrées max) des derniers snapshots d'arbre par révision dans `server.mjs` pour servir `api.tree({ sinceRevision })` en `{ unchanged: true, revision }` ou `{ delta: true, baseRevision, revision, patch }`.
   - Dans `service.mjs` (`thread()`), supporter `compactEvents: true` (omettre `output`/`input` des `job.events` déjà persistés dans `steps`, en posant `hasDetail: true`) et `deltaFrom` pour renvoyer `{ unchanged: true }` ou `{ delta: true, ... }`.
   - Étendre `history.mjs` (`detail()`) pour accepter `{ id, turn, seq, offset }` en plus de `{ id, event, offset }` afin de charger à la demande la sortie d'une étape élidée.
   - Ajouter `silenioProtected: Boolean` dans la réponse de `thread()`.
   - Brancher `createEventCoalescer` sur les flux temps réel du portail (`subscribePortal`).
9. **`apps/bridget-desktop/renderer/story.mjs` + `renderer/conversation.mjs`** :
   - Quand un événement `job.events` a `hasDetail: true` sans `output` inline, rendre un `<details class="publicStep" data-step-turn="..." data-step-seq="...">` dont l'ouverture (`toggle`) charge le détail complet à la demande via `api.stepDetail({ id, turn, seq })`.
10. **`apps/bridget-desktop/renderer/read-cache.mjs`** :
    - `applyTreeResponse(state, resp)`, `applyThreadResponse(before, resp)`, `applyChunkDelta(prev, ev)`.
    - Cache IndexedDB asynchrone `bridget-bureau-cache-v1` (stores `trees`, `threads`), cloisonné par `owner:station`, borné (20 threads LRU max, TTL 7 jours), filtrant les fils `silenioProtected || silenioActiveHandle`, purgé sur `logout` / `401`.
11. **`apps/bridget-desktop/renderer/app.mjs` + `renderer/tiles.mjs`** :
    - Au démarrage navigateur (`start()`), hydrater immédiatement `s` depuis IndexedDB si disponible (affichage instantané), puis réconcilier par `api.tree({ sinceRevision })`.
    - Utiliser `sinceRevision` sur `refresh()` et `deltaFrom` + `compactEvents: true` sur `reload()` et `tiles.mjs` `read()`.
    - Couper le polling `api.changes()` (15 s), `refreshChildren()` (20 s) et `startTiles()` (20 s) lorsque `streamLive()` est vrai ou `document.hidden === true` ; réconciliation delta unique au retour de visibilité (`visibilitychange`) ou reconnexion (`online`).

### Palier C : WebSocket multiplexé compressé + découpage 48 Ko + battements au repos
12. **`apps/bridget-desktop/main/ws-transport.mjs`** :
    - Protocole v1 sur `WebSocketServer({ noServer: true, maxPayload: 18*1024*1024, perMessageDeflate: { threshold: 512, zlibDeflateOptions: { level: 3 } } })`.
    - Découpage automatique des trames > `49152` octets en `{ t:'part', mid, idx, total, data }` (fenêtre de 4 morceaux avec `{ t:'ack', mid, idx }` ou envoi cadencé sur `bufferedAmount`, jamais bloquant pour `ev`/`ping`/`pong`).
    - Réassemblage des trames entrantes fragmentées avec plafond mémoire 18 Mio.
    - Suivi `lastActivityAt` : répond `{ t:'pong', ts }` aux `{ t:'ping', ts }` en revérifiant l'association de l'appareil ; timeout mort après 90 s sans activité ni pong.
    - Multiplexage :
      - `{ t:'req', id, name, params, station }` -> mêmes limites de débit (`navigation`/`appels`) et double contrôle d'appareil que `POST /bureau/api` -> `{ t:'res', id, ok, value|error, status }`.
      - `{ t:'zones', station, zones }` -> réabonnement dynamique aux zones sans reconnecter.
      - Événements du portail -> `{ t:'ev', data }`.
13. **`apps/bridget-desktop/main/web.mjs`** :
    - Brancher `server.on('upgrade', ...)` sur `/bureau/ws` avec vérification stricte SSO + `Origin === origin` + `devices.lookup` + `limit('flux', id, 40)` + enregistrement dans `deviceClosers` pour fermeture immédiate sur révocation.
14. **`apps/bridget-desktop/renderer/ws-client.mjs` + `renderer/client.mjs`** :
    - Connexion WebSocket prioritaire en mode navigateur vers `./ws?station=...&zones=...`, mise à jour `zones` en place via `{ t:'zones' }`.
    - Acheminement des appels RPC par WS (avec timeout, suivi `id`, et repli transparent vers `POST ./api` pour les lectures ou si WS non ouvert ; `upload` binaire reste sur `POST ./upload`).
    - Battements cardiaques uniquement après 25 s d'inactivité réelle (`lastActivityAt`), suspendus quand `document.hidden`.
    - Repli automatique immédiat sur `EventSource('./events')` + `POST ./api` si l'upgrade WS échoue ou se ferme prématurément, avec retentative WS espacée (60 s).

## 3. Compatibilité et retour arrière
- **Electron natif (`!browser`)** : continue de fonctionner par IPC / socket Unix ; bénéficie de `treeDiff`, `threadDelta`, `compactEvents` et `chunk` delta de façon rétrocompatible.
- **Postes pairs anciens** : si un pair distant ne comprend pas `sinceRevision`, `deltaFrom`, `compactEvents` ou `pieceThumb`, le serveur distant ignore les champs inconnus ou répond en erreur capturée -> repli transparent vers le format complet (`tree`, `thread`, `pieceData`).
- **Navigateurs / proxys sans WebSocket ou sans `zstd`** : négociation `Accept-Encoding` (`br` -> `gzip` -> identité) et repli WS -> HTTP+SSE automatiques.
- **Rollback déploiement** : identique au mécanisme existant (`1.4.151-avant-1.4.152` + sauvegarde SQLite).
