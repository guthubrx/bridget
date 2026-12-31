# Audit de réutilisation de l'existant (`reuse-audit.md`) : Spec 366

**Statut** : `READY`
**Date** : 2026-12-31
**Plan audité** : `/Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20261231-reseau-mobile-bas-debit/specs/366-reseau-mobile-bas-debit/plan.md`

## 1. Inventaire des éléments du plan vs existant

| Élément proposé | Recherche effectuée (`rg` / lecture) | Existant trouvé (`fichier:ligne`) | Décision | Justification |
|---|---|---|---|---|
| Négociation compression HTTP (`zstd`/`br`/`gzip`) | `rg "zstd\|brotli\|acceptsGzip"` | `main/network.mjs:109-133` (`acceptsGzip`, `json`) | `REUTILISER` | Étendre directement `network.mjs` avec `negotiateEncoding` et `compressBuffer` sur `node:zlib` natif (Node 26). |
| Cache HTTP `ETag`/`304`/`immutable` + route `/bureau/a/<hash>/` + `/bureau/piece` | `rg "ETag\|If-None-Match\|Accept-Ranges"` | `main/web.mjs:106-308` (`createPortal`, `handle`) | `REUTILISER` | Étendre directement `main/web.mjs` sans créer de second serveur HTTP. |
| Empaquetage CSS et scripts IIFE | `scripts/build.mjs:1-135` | `scripts/build.mjs` génère déjà `renderer/vendor/*` | `REUTILISER` | Ajouter la génération de `renderer/vendor/app-bundle.css` et `renderer/vendor/vendor-bundle.js` dans `scripts/build.mjs`. |
| Streaming `chunk` par delta | `rg "type:'chunk'\|partialText"` | `main/actions.mjs:1702`, `main/service.mjs:136`, `renderer/conversation.mjs:606`, `renderer/tiles.mjs:258` | `REUTILISER` | Faire évoluer les 4 points existants avec un helper unique `applyChunkDelta`. |
| Miniatures serveur et lecture binaire de pièces | `rg "pieceData\|pieceThumb"` | `main/workspace.mjs:347-357`, `main/service.mjs:667`, `main/network.mjs:17`, `preload.cjs:7` | `REUTILISER` | Ajouter `pieceThumb` / `pieceBinary` dans `workspace.mjs`, brancher dans `service.mjs`/`network.mjs`/`preload.cjs`, et servir par `GET /bureau/piece` dans `web.mjs`. |
| Chargement d'images navigateur | `rg "picture\("` | `renderer/client.mjs:116-125`, `renderer/conversation.mjs:143` | `REUTILISER` | Étendre `picture(id, file, opts)` dans `client.mjs` pour renvoyer `./piece?...` en mode navigateur et conserver `pieceData` en natif. |
| Élagage `job.events[].output` et détail à la demande | `rg "stepDetail\|job\.events"` | `main/history.mjs:204-224`, `main/service.mjs:178-187`, `renderer/story.mjs:96` | `REUTILISER` | Étendre `history.detail` pour accepter `{ id, turn, seq }` et `story.mjs`/`conversation.mjs` pour charger à l'ouverture de `<details>`. |
| Diff d'arbre (`treeDiff`), diff de fil (`threadDelta`), coalescence événements | `rg "treeDiff\|threadDelta\|sinceRevision\|deltaFrom\|coalesc"` | Aucun équivalent existant | `CREER` | Nouveau module pur `main/sync-delta.mjs` (0 dépendance, testable unitairement, consommé par `server.mjs` et `service.mjs`). |
| Cache lecture IndexedDB + fusion deltas client | `rg "indexedDB"` | `renderer/vault-browser.mjs:7` (`bridget-coffre`, strictement réservé aux clés non exportables du coffre) ; `renderer/outbox.mjs` (`localStorage`, strictement réservé aux envois hors ligne) | `CREER` | Nouveau module `renderer/read-cache.mjs` avec base dédiée `bridget-bureau-cache-v1` pour ne jamais mêler clés cryptographiques du coffre ni file d'envoi hors ligne. |
| Arrêt du polling redondant | `rg "api\.changes\|refreshChildren\|setInterval"` | `renderer/app.mjs:303-355`, `renderer/tiles.mjs:341-348` | `REUTILISER` | Adapter directement les boucles existantes dans `app.mjs` et `tiles.mjs`. |
| Dépendance WebSocket serveur | `apps/bridget-desktop/package.json`, `main/vendor/ws/` | `main/vendor/ws/wrapper.mjs` déjà vendored (`ws@8.23.4`, utilisé par `main/followed-turn.mjs:11` et `main/browser-ports.mjs:8`) | `REUTILISER` | Zéro nouvelle dépendance npm ; importer `WebSocketServer` depuis `./vendor/ws/wrapper.mjs`. |
| Protocole WebSocket multiplexé 48 Ko + battement au repos (serveur) | `rg "WebSocketServer\|perMessageDeflate"` | Aucun serveur WS portail existant (`followed-turn.mjs` et `browser-ports.mjs` sont uniquement clients) | `CREER` | Nouveau module dédié `main/ws-transport.mjs` branché dans `main/web.mjs` via `server.on('upgrade')`. |
| Client WebSocket multiplexé 48 Ko + repli HTTP/SSE (navigateur) | `rg "listenWebEvents\|EventSource"` | `renderer/client.mjs:438-516` (`listenWebEvents`, `post`) | `CREER` + `REUTILISER` | Nouveau module `renderer/ws-client.mjs` encapsulant le protocole WS/48 Ko/idle-ping, branché dans `renderer/client.mjs` qui conserve le repli natif HTTP+SSE. |

## 2. Dépendances externes
- **Nouvelles dépendances npm ajoutées** : **0** (`node:zlib` natif Node 26, `ws@8.23.4` déjà vendored, `sips`/Pillow système, IndexedDB natif navigateur).

## 3. Arbitrages
- Aucun doublon non arbitré. La séparation de `bridget-bureau-cache-v1` (cache de lecture jetable) vs `bridget-coffre` (`renderer/vault-browser.mjs:7`, clés crypto non exportables) et `localStorage` (`renderer/outbox.mjs`, file d'envoi critique) est imposée par l'isolation de sécurité.

## 4. Gate avant tasks
- [x] Chaque nouveau fichier/module/endpoint/dépendance du plan a fait l'objet d'une recherche `rg` dans le dépôt
- [x] Toutes les réutilisations prioritaires (`network.mjs`, `web.mjs`, `scripts/build.mjs`, `vendor/ws`, `workspace.mjs`, `history.mjs`, `client.mjs`, `app.mjs`, `tiles.mjs`) sont intégrées au plan
- [x] Zéro duplication non justifiée, zéro nouvelle dépendance npm inutile
- [x] Statut `READY` vérifié pour passer à `tasks.md`
