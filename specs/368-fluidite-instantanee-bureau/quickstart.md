# Guide rapide de validation : Spec 367

Depuis `/Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20261231-fluidite-instantanee/apps/bridget-desktop` :

1. Générer les actifs (`lucide-slim.js`, `app-bundle.css`, `vendor-bundle.js`, `app-core.mjs`) :
```bash
BRIDGET_MODULES="/Users/moi/Nextcloud/10.Scripts/77.modules-prives" npm run assets
```

2. Contrôle statique Oxlint :
```bash
npm run lint
```

3. Tests dédiés Spec 367 + Spec 366 + réseau :
```bash
node --test test/instant-fluidity.test.mjs test/mobile-bandwidth.test.mjs test/network.test.mjs test/realtime-rayonx-retention.test.mjs
```

4. Parcours navigateur Playwright complets + portable CI :
```bash
node test/board-browser.mjs
node test/code-browser.mjs
node test/piece-browser.mjs
node test/browser-journey.mjs
cd ../.. && make test-remise-portable && make test-remise-suivi
```
