# Checklist qualité de spécification : Spec 366

- [x] Demande initiale et reformulation Phase 0 conservées intégralement dans `spec.md`
- [x] Exclusions explicites (fédération SSH BRMX, sécurité mTLS peers, isolation Silenio, idempotence outbox) nommées
- [x] Tous les scénarios des 3 paliers (A, B, C) couverts par des User Stories avec critères d'acceptation testables
- [x] Critères de réussite SC-001 à SC-010 chiffrés et mesurables
- [x] Hypothèses techniques incertaines (Node 26 `zstd`, `ws` vendored, CSS `url()`, `sips`/Pillow, Silenio) vérifiées par preuve dans `research.md`
- [x] Aucun détail d'implémentation superflu dans les exigences fonctionnelles
- [x] Compatibilité Electron natif, anciens postes pairs et repli HTTP+SSE explicitement spécifiés
