# Checklist qualité de spécification : Spec 367

- [x] Demande initiale et cadrage `$be-ambitious` (Phase 0) repris intégralement dans `spec.md`
- [x] Exclusions explicites (pas de Service Worker, pas de troncature de la recherche colonne, Silenio exclu d'IndexedDB, `script-src 'self';` intact) nommées
- [x] Tous les 5 lots couverts par des User Stories et exigences fonctionnelles FR-001 à FR-011
- [x] Critères de réussite SC-001 à SC-008 mesurables avant/après
- [x] Hypothèses techniques (Lucide 196 icônes, `esbuild` + shims live-binding Playwright, `diff.js` lazy, cache `tree` serveur par `view`) prouvées dans `research.md`
- [x] Compatibilité Electron natif, CI portable sans `esbuild`, et repli HTTP+SSE préservés
