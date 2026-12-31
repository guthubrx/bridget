# Guide rapide de validation : Spec 366

Depuis le worktree `/Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20261231-reseau-mobile-bas-debit/apps/bridget-desktop` :

1. Générer les actifs (dont `app-bundle.css` et `vendor-bundle.js`) :
```bash
BRIDGET_MODULES="/Users/moi/Nextcloud/10.Scripts/77.modules-prives" npm run assets
```

2. Contrôle statique Oxlint :
```bash
npm run lint
```

3. Tests unitaires réseau, deltas, WebSocket, cache et pièces :
```bash
node --test test/mobile-bandwidth.test.mjs test/network.test.mjs test/realtime-rayonx-retention.test.mjs test/pieces.test.mjs test/portal.test.mjs
```

4. Parcours navigateur Playwright (mosaïque, pièces, navigation, cache & WebSocket) :
```bash
node test/board-browser.mjs
node test/piece-browser.mjs
node test/code-browser.mjs
node test/browser-journey.mjs
```

5. Mesure reproductible avant/après (octets transférés, rechargement `304`/`immutable`, `treeDiff`, `threadDelta`, streaming delta, miniature binaire, fragmentation WS 48 Ko) :
```bash
node test/mobile-bandwidth.test.mjs
```
