# Modèle de données et contrats réseau : Spec 366

## 1. Contrats HTTP (Palier A)

### Actifs statiques versionnés
- Route : `GET /bureau/<relpath>?v=<hash12>` (où `<hash12>` = 12 premiers caractères hex du SHA-256 du fichier).
- En-têtes :
  - `ETag: "<hash16>"`
  - `Cache-Control: private, max-age=31536000, immutable` (uniquement si `v === <hash12>` courant ; sinon `private, no-cache`)
  - `Vary: Accept-Encoding`
  - `Content-Encoding: zstd | br | gzip` (si taille >= 512 o et gain > 0)
- Si `If-None-Match` correspond à `ETag` : `304 Not Modified` (corps vide).
- Sur `index.html` : `<script type="importmap">` autorisé via empreinte CSP exacte `'sha256-...'` dans `script-src` (zéro `'unsafe-inline'`).

### Pièces binaires et miniatures
- Route : `GET /bureau/piece?project=<uuid>&file=<uuid>[&station=<id>][&thumb=1][&w=384]`
- Authentification : SSO (`X-Authenticated-Sub` si `requireSSO`) + cookie `__Secure-BridgetBureau` associé valide.
- En-têtes :
  - `Content-Type: image/jpeg | image/png | image/webp | image/gif | application/pdf | ...`
  - `ETag: "<digest>"` (original) ou `"thumb-<w>-<digest>"` (miniature)
  - `Cache-Control: private, max-age=31536000, immutable`
  - `Accept-Ranges: bytes`
  - `Cross-Origin-Resource-Policy: same-origin`
- `Range: bytes=<start>-<end>` -> `206 Partial Content` + `Content-Range: bytes <start>-<end>/<total>` + `Content-Length`.
- RPC distant associé : `pieceThumb({ id: projectId, file: fileId, maxDim: 384 })` -> `{ name, mime, size, digest, width, data: base64, original: boolean }`.

## 2. Contrats de synchronisation incrémentale (Palier B)

### Streaming `chunk` delta
```json
{ "type": "chunk", "key": "<jobKey>", "thread": "<threadId>", "offset": 124, "delta": "suite du texte" }
```
Ou reset / premier bloc compatible anciens clients :
```json
{ "type": "chunk", "key": "<jobKey>", "thread": "<threadId>", "offset": 0, "text": "texte initial" }
```

### Arbre incrémental (`api.tree({ sinceRevision })`)
- Inchangé :
```json
{ "unchanged": true, "revision": "<rev>" }
```
- Différentiel :
```json
{
  "delta": true,
  "baseRevision": "<oldRev>",
  "revision": "<newRev>",
  "patch": {
    "collections": {
      "agents": { "upsert": [/* objets modifiés */], "remove": ["<id>"], "order": ["<id>", ...] }
    },
    "fields": { "prefs": { ... } }
  }
}
```
- Repli complet : objet `tree` standard (sans `delta: true`).

### Fil incrémental (`api.thread({ id, deltaFrom, compactEvents })`)
`deltaFrom` :
```json
{ "lastMessageId": 420, "messageCount": 60, "prefixDigest": "<sha256-16>", "version": 3, "jobsDigest": "<sha256-16>", "metaDigest": "<sha256-16>" }
```
- Inchangé :
```json
{ "unchanged": true, "id": "<threadId>", "hostStation": "<stationId>", "treeRevision": "<rev>" }
```
- Différentiel :
```json
{
  "delta": true,
  "id": "<threadId>",
  "hostStation": "<stationId>",
  "treeRevision": "<rev>",
  "prefixDigest": "<sha256-16>",
  "jobsDigest": "<sha256-16>",
  "metaDigest": "<sha256-16>",
  "appendedMessages": [/* messages avec id > lastMessageId */],
  "jobs": [/* si jobsDigest changé */],
  "meta": { /* champs de tête si metaDigest changé */ }
}
```
- Événement `job.events` allégé (`compactEvents: true`) :
```json
{ "type": "command", "kind": "command", "text": "npm test", "seq": 12, "time": 1735640000000, "failed": false, "hasDetail": true }
```
Chargement à la demande : `api.stepDetail({ id: threadId, turn: jobKey, seq: 12, offset: 0 })`.

## 3. Cache persistant IndexedDB (`renderer/read-cache.mjs`)
- Base : `bridget-bureau-cache-v1` (version 1).
- Store `trees` : clé `owner + ':' + station`, valeur `{ key, owner, station, savedAt, revision, data }`.
- Store `threads` : clé `owner + ':' + station + ':' + threadId`, valeur `{ key, owner, station, threadId, savedAt, data }`.
- Règles de rétention : max 20 threads par `(owner, station)`, TTL 7 jours, exclusion stricte si `data.silenioProtected || data.silenioActiveHandle || data.archived`, purge complète sur `logout` ou `401`.

## 4. Protocole WebSocket multiplexé v1 (`GET /bureau/ws`, Palier C)

- Connexion : `wss://<origin>/bureau/ws?station=<id>&zones=<csv>` (ou `ws://` en test local).
- Trames JSON UTF-8 (compressées via `perMessageDeflate` dès 512 octets) :
  - Client -> Serveur :
    - `{ "t": "req", "id": "<reqId>", "name": "<rpc>", "params": {}, "station": "" }`
    - `{ "t": "zones", "station": "<id>", "zones": ["..."] }`
    - `{ "t": "ping", "ts": 1735640000000 }` (envoyé uniquement après 25 s d'inactivité)
    - `{ "t": "ack", "mid": "<msgId>", "idx": 3 }` (accusé de fenêtre de 4 morceaux)
  - Serveur -> Client :
    - `{ "t": "res", "id": "<reqId>", "ok": true, "value": ... }`
    - `{ "t": "res", "id": "<reqId>", "ok": false, "status": 400, "error": "..." }`
    - `{ "t": "ev", "data": { "type": "...", ... } }`
    - `{ "t": "pong", "ts": 1735640000000 }`
  - Bidirectionnel (fragmentation des trames > 48 KiB = 49 152 octets) :
    - `{ "t": "part", "mid": "<msgId>", "idx": 0, "total": 5, "data": "<tranche <= 48 Ko>" }`
    - Réassemblé en JSON puis dispatché comme une trame normale. Les trames `ev`, `ping`, `pong`, `ack` ne sont jamais bloquées derrière une rafale de `part`.
