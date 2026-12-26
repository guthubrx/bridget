# Contrats d'interfaces : Lot 1 (`346-temps-reel-rayonx-retention`)

## 1. Flux SSE Portail Web : `GET /bureau/events`

- **Authentification** : identique à `POST /bureau/api` (`x-authenticated-sub` si `requireSSO` + cookie `__Secure-BridgetBureau` valide dans `Devices.lookup`). Retourne `401` ou `403` si absent/expiré.
- **Paramètre optionnel** : `?station=<stationId>` (poste local par défaut, ou identifiant d'un pair associé déclaré dans `config.peers`).
- **En-têtes de réponse** :
  - `Content-Type: text/event-stream; charset=utf-8`
  - `Cache-Control: private, no-cache, no-store`
  - `X-Accel-Buffering: no`
- **Format des trames** :
  - À l'ouverture : `data: {"type":"service-ready","station":"<id>","revision":"<uuid>"}\n\n`
  - À chaque événement du poste ciblé : `data: <JSON de l'événement avec champ station>\n\n`
  - Toutes les 20 s sans trafic : `: keepalive\n\n`
  - Sur révocation de l'appareil (`devices.revoke(id)`) : fermeture immédiate de la réponse HTTP.
  - Garde mémoire : fermeture du flux si `res.writableLength > 4 * 1024 * 1024`.

## 2. Flux mTLS inter-postes : `GET /bureau/1/events` (`peers.mjs`)

- **Authentification** : mTLS TLSv1.3 strict (`req.socket.authorized` + empreinte `fingerprint256` connue dans `fingerprints`).
- **Cycle de vie** : ouvert uniquement lorsqu'au moins un client (fenêtre ou navigateur associé) écoute les événements de ce pair (`refCount > 0`) ; fermé dès que le dernier abonné se déconnecte.
- **Format** : lignes NDJSON (`application/x-ndjson`), chaque ligne étant relayée aux abonnés locaux/web avec `station: fromPeerId`.

## 3. Nouvelles commandes RPC (`service.mjs`, `network.mjs`, `preload.cjs`)

Les deux commandes sont exposées dans `preload.cjs` (`methods`) **et** autorisées dans `main/network.mjs` (`remote`), garantissant la parité totale entre fenêtre Mac et navigateur/mobile :

### `diagnostics({ key?, limit? })`
- **Entrée** : `key` (optionnel, clé de job pour obtenir son détail Rayon X), `limit` (optionnel, entier `1..200`, défaut `60`).
- **Sortie** :
  ```json
  {
    "station": "monordinateur",
    "now": 1798272005000,
    "summary": {
      "rpcCount": 142,
      "rpcP50Ms": 2.1,
      "rpcP95Ms": 14.8,
      "peerP50Ms": 11.4,
      "slowestRecent": [{ "name": "tree", "durationMs": 18.4, "ts": 1798272001000 }]
    },
    "job": {
      "key": "...",
      "emittedAt": 1798271990000,
      "acceptedAt": 1798271990180,
      "firstChunkAt": 1798271991420,
      "finishedAt": 1798271995200,
      "admissionMs": 180,
      "ttftMs": 1420,
      "totalMs": 5200,
      "inspectCount": 1
    },
    "recent": [ ... ]
  }
  ```

### `storageMaintenance({ action, retentionDays? })`
- **Entrée** :
  - `action` : `'status'` | `'run'`
  - `retentionDays` (optionnel sur `'run'` ou via `settings`) : `1` | `7` | `30`
- **Sortie** :
  ```json
  {
    "retentionDays": 7,
    "dbBytes": 19327352832,
    "walBytes": 1048576,
    "reclaimableBytes": 18450944,
    "autoVacuumMode": 0,
    "eligibleSteps": 0,
    "eligibleDelegateJobs": 0,
    "cacheFiles": { "agentNames": 120, "agentPids": 45 },
    "lastRun": { ... }
  }
  ```
