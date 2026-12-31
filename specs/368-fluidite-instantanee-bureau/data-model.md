# Modèle de données et contrats : Spec 367

## 1. Actifs consolidés du portail web (Lot 1)
- `renderer/vendor/lucide-slim.js` : exporte `window.lucide = { icons: { <196 icônes utilisées> }, createElement(iconNode, attrs) }`.
- `renderer/vendor/app-bundle.css` : 15 feuilles CSS de `index.html` (hors `vendor/xterm.css`), chemins `url(inter*.woff2)` préservés.
- `renderer/vendor/vendor-bundle.js` : kits UI + `lucide-slim.js` (hors `xterm.js`, `fit.js`, `diff.js`).
- `renderer/vendor/app-core.mjs` (servi à `./app-core.mjs?v=<hash12>`) : bundle ESM minifié produit par `esbuild` avec externals dynamiques `./vendor/pdf.mjs`, `./vendor/pdf.worker.mjs`, `./vendor/service-controls.mjs`.
- `renderer/vendor/app-core.json` : table `{ hash12, modules: { "<file>.mjs": { prefix, exports: [...] } } }` utilisée par `web.mjs` pour servir des shims de ré-export live-binding aux tests Playwright.

## 2. Bootstrap WebSocket 1-RTT (Lot 4)
- Upgrade : `GET /bureau/ws?bootstrap=1[&station=<id>][&zones=<csv>][&sinceRevision=<rev>][&thread=<uuid>]`
- Trame serveur poussée immédiatement après `service-ready` :
```json
{
  "t": "boot",
  "stations": { "...": "..." },
  "tree": { "...": "full | delta | unchanged" },
  "thread": { "...": "thread | null" },
  "station": "<stationId>"
}
```
- Compression WS : `perMessageDeflate` avec `serverNoContextTakeover: false`, `clientNoContextTakeover: false`, `serverMaxWindowBits: 12`, `clientMaxWindowBits: 12` (~16 Kio de contexte par socket).

## 3. Patch DOM chirurgical de la colonne (Lot 3)
- `applyTreeResponse(current, response)` retourne en plus `changedCollections` et `changedAgentIds` (liste des `id` présents avant ET après sans ajout ni suppression ni changement d'ordre).
- Si `changedCollections` ne contient que `['agents']`, `agentsOrderChanged === false`, `agentsAddedOrRemoved === false`, et aucun champ global/filtre/recherche n'est actif -> `patchNavigationAgents(changedAgentIds)` remplace uniquement les boutons/lignes `[data-agent="<id>"]` concernés.
