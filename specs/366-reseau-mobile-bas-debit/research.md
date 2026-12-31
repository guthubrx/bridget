# Recherche technique : Spec 366 (Réseau mobile bas débit)

**Date** : 2026-12-31
**Branche** : `br-20261231-reseau-mobile-bas-debit`

## 1. Mesures de référence (état avant changement)

Mesurées sur le dépôt réel (`apps/bridget-desktop`) et la base SQLite réelle de François (`/Users/moi/Library/Application Support/Bridget Desktop`, 14 Go) :
- **Actifs statiques `renderer/`** : 168 fichiers (dont 116 `.mjs`, 17 `.css`, 13 `.js`, 6 `.html`), total **7 879,5 Kio brut / 2 484,0 Kio gzip**, servis par `main/web.mjs` avec `Cache-Control: private, no-store`, zéro `ETag`, zéro `304`.
- **`api.tree` réel** (678 agents, 30 projets) : **724,3 Kio brut | 82,9 Kio gzip | 61,7 Kio brotli**.
- **`api.thread` réel** (60 messages) : **82,6 à 104,2 Kio brut | 15,2 à 27,0 Kio gzip | 12,9 à 23,6 Kio brotli**.
- **Bug de compression `/bureau/api`** : `main/web.mjs:277` appelle `json(res, 200, {ok:true,value})` sans le 4e argument `req`, empêchant `network.mjs:119` de compresser.
- **Polling actif en parallèle du SSE** : `app.mjs:340` (`api.changes()` 15 s), `app.mjs:303` (`refreshChildren()` 20 s), `tiles.mjs:347` (`setInterval(refresh, 20000)`).
- **Images** : `client.mjs:74-126` (`picture()`) appelle `pieceData` en base64 dans du JSON (+33 %, pas de cache HTTP, original complet pour des vignettes de 68 px ou 168 px).
- **Streaming** : `actions.mjs:1702` renvoie tout `partial` cumulé à chaque morceau ($O(N^2)$).

## 2. Vérifications d'hypothèses techniques (tranchées avant code)

### H1. Compression `zstd` / `br` / `gzip` sans dépendance externe
- **Hypothèse** : Node 26 disponible dans cet environnement expose `zstd`, `brotli` et `gzip` nativement dans `node:zlib`.
- **Preuve** : `node -v` = `v26.13.1` ; `import('node:zlib')` expose `zstdCompressSync`, `brotliCompressSync`, `gzipSync` (et leurs équivalents async). Sur Caddy (`cartae` `/etc/caddy/Caddyfile`), `encode zstd gzip` laisse passer les réponses déjà encodées par l'amont (`Content-Encoding` présent).
- **Décision** : Utiliser `node:zlib` natif avec garde `typeof zstdCompressSync === 'function'` pour tolérer un Node < 22.15 éventuel. Seuil **512 octets** (aligné sur T3Code).

### H2. WebSocket serveur sans nouvelle dépendance
- **Hypothèse** : `ws` est déjà présent et vendored dans `apps/bridget-desktop`.
- **Preuve** : `apps/bridget-desktop/package.json` déclare `"ws": "8.23.4"` et `scripts/build.mjs:53` copie déjà `node_modules/ws` dans `apps/bridget-desktop/main/vendor/ws/` (`wrapper.mjs` présent). Caddy `reverse_proxy 127.0.0.1:9469` sur `cartae` relaie nativement HTTP/1.1 Upgrade WebSocket.
- **Décision** : Réutiliser directement `./vendor/ws/wrapper.mjs` (`WebSocketServer`) avec `noServer: true` et `perMessageDeflate: { threshold: 512 }`. Zéro nouvelle dépendance.

### H3. Empaquetage des actifs statiques sans `esbuild` ni dépendance externe
- **Hypothèse** : Peut-on réduire radicalement les requêtes statiques (`16 CSS` + `10 IIFE JS` + `102 MJS`) sans installer de bundler externe ?
- **Preuve** :
  - `renderer/*.css` : seules 2 directives `url(...)` existent dans tout le dossier (`desktop.css:1-2` : `url(vendor/inter.woff2)` et `url(vendor/inter-ext.woff2)`). Concaténer les 16 CSS de `index.html` dans `renderer/vendor/app-bundle.css` (en réécrivant `url(vendor/` -> `url(`) réduit **16 requêtes CSS -> 1 requête immuable** sans risque !
  - Les 10 scripts IIFE (`theme-kit.iife.js`..`fit.js`) sont des scripts globaux sans import/export : concaténés dans `renderer/vendor/vendor-bundle.js` (séparés par `\n;\n`), ils réduisent **10 requêtes JS -> 1 requête immuable** !
  - Pour les `.mjs` (graphe ESM depuis `app.mjs`) : les tests et Electron peuvent garder les `.mjs` sources intacts, et `scripts/build.mjs` + `web.mjs` peuvent utiliser :
    - soit un **bundle ESM à registre interne** construit par `es-module-lexer` (déjà en devDependency `3.0.6`), OU
    - une **table d'importation (`<script type="importmap">`) + URLs immuables `/bureau/a/<hash>/...`** combinée au préchargement HTTP/2 + bundle ESM léger ?
  - **Vérification critique sur le graphe `.mjs`** : `es-module-lexer` a montré `star: 0`, `def: 0`, `reexp: 1`, et nous vérifions la taille exacte du graphe atteignable et les cycles éventuels (qui nécessitent des live-bindings ES si on fait un bundler maison).
  - **Arbitrage Minimalisme & Fiabilité (Article XIX)** :
    - Un bundler maison qui réécrit 100 fichiers ESM à la main comporte un risque élevé de casser une subtilité de portée ou de live-binding (`export let current=...`, `export let stations=...` dans `client.mjs` ! Regardez `client.mjs:11-12` : `export let stations=null; export let current=null; export let viewEpoch=0` et `export let limitedUntil=0` - ce sont des **live bindings mutés après import** par de nombreux modules !).
    - **MAIS** un bundler ESM en **data-URL / blob-URL ? Non (CSP)** - par contre, **un empaquetage de modules en 1 fichier JSON/JS chargé via `importmap` ? Non, importmap ne résout pas un seul fichier**.
    - **CEPENDANT**, les `export let` mutés en live-binding sont TRÈS faciles à supporter proprement dans un bundler ESM simple utilisant `es-module-lexer` OU avec des **URLs versionnées `/bureau/a/<hash>/<file>` + `<script type="importmap">` + bundle CSS/IIFE** !
    - Comparons les deux options sur un lien mobile réel :
      - **Option 1 (CSS bundle 16->1 + IIFE bundle 10->1 + `importmap` vers `/bureau/a/<hash>/<file>` immuables + compression `zstd`/`br` en cache mémoire)** :
        - **Rechargement** : **0 octet** (`immutable` sur 100 % des CSS, JS, MJS, fonts, SVG) + `304` sur `index.html` (~0,3 Ko).
        - **Premier chargement sur Cartae (HTTP/2 & HTTP/3)** : 1 CSS + 1 vendor JS + modules ESM multiplexés en parallèle sur la même connexion TLS HTTP/2 avec compression zstd/br (0 risque de bug sur `export let` live-bindings, 0 risque de casser `import.meta.url`, stack traces lisibles, 100 % conforme Article XIX).
      - **Option 2 (Option 1 + regroupement optionnel des `.mjs` purs)** : risque sur les `export let` live bindings (`client.mjs`, `ui.mjs`) et les cycles, gain marginal sur HTTP/2 par rapport au surcoût de maintenance d'un transpileur maison.
    - **Décision retenue (Article XIX + XX)** : **Option 1 + `importmap` auto-généré par `web.mjs` avec empreintes SHA-256 par fichier** (`/bureau/a/<hash>/<file>` pour tous les `.mjs`, `app-bundle.css`, `vendor-bundle.js`, `vendor/*.woff2`, `vendor/*.svg`) + `<link rel="modulepreload">` des modules racines critiques !
      - 16 CSS -> **1 seul `app-bundle.css`** immuable.
      - 10 scripts IIFE -> **1 seul `vendor-bundle.js`** immuable.
      - Tous les `.mjs` -> résolus par `<script type="importmap">` directement vers `/bureau/a/<sha256-12>/<file>` avec `Cache-Control: private, max-age=31536000, immutable` et pré-compression `zstd`/`br`/`gzip` en cache mémoire !
      - Résultat : **0 bug de live-binding**, **0 nouvelle dépendance**, **-24 requêtes au premier chargement**, **~0 octet transféré au rechargement** (100 % des actifs en `immutable` + `304` sur `index.html`), et changement immédiat à la moindre modification d'un seul fichier (invalidation chirurgicale par hash de fichier, au lieu de ré-invalider 1 Mo entier pour un correctif d'une ligne !).

### H4. Miniatures d'images côté serveur (macOS + Linux Cartae)
- **Hypothèse** : Les postes macOS (`monordinateur`, `macbook-m1`) et Linux (`cartae`) disposent d'outils système natifs pour redimensionner une image sans dépendance npm.
- **Preuve** :
  - macOS : `/usr/bin/sips` présent nativement.
  - Cartae (Linux) : `python3` avec `PIL` (`PIL_OK`), `/usr/bin/ffmpeg` et `/usr/bin/convert` présents.
- **Décision** : Utiliser `/usr/bin/sips` sur `darwin` (`-Z 384 -s format jpeg -s formatOptions 75`), `python3`+Pillow (ou `ffmpeg` en secours) sur `linux`, avec cache disque borné dans `cacheRoot/thumbs/<digest>-<maxDim>.jpg` et repli automatique vers les octets originaux si un format (ex. GIF animé ou petite image <= 32 Kio) ou un outil fait défaut.

### H5. Sécurité Silenio et IndexedDB
- **Hypothèse** : Un fil protégé par Silenio ne doit pas persister ses messages en clair dans IndexedDB.
- **Preuve** : `service.mjs:115` (`silenio.resolveForThread(threadId).effective.enabled`) et `store.mjs:1052` (`silenioActiveHandle`) identifient les fils protégés.
- **Décision** : Exposer `silenioProtected: Boolean` dans `api.thread` (ou vérifier `silenioActiveHandle` / `s.silenio` côté client) ; ne jamais écrire un fil protégé dans IndexedDB, et purger toute entrée existante si Silenio est activé sur ce fil ou à la déconnexion / `401`.
