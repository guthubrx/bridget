# Tâches : `340-bureau-barre-laterale-libelles` (Lot 3 — ARRÊT AVANT IMPLÉMENTATION)

> **Consigne explicite utilisateur :** Ce lot s'arrête volontairement avant la Phase 5 (`Implement`) tant que les travaux parallèles sur les groupes ne sont pas terminés. Aucune case ne doit être cochée avant l'autorisation de reprise du Lot 3.

## Phase A : Stockage et migration (`desktop.db` v2 -> v3)
- [ ] **T301** Ajouter les tables `business_projects`, `labels`, `agent_labels` et les colonnes `business_project`, `manual_label_override`, `quick_access` dans `apps/bridget-desktop/main/store.mjs` avec migration idempotente `user_version = 3` (fusionnant les doublons `Twinz`/`Tools` par nom de chaîne).
- [ ] **T302** Ajouter les méthodes CRUD sécurisées (`upsertLabel` avec détection anti-cycle, `setAgentLabels`, `removeAgentFromLabel`, `moveAgentLabel`, `setQuickAccess`, `assignRepoToBusinessProject`) et exposer les actions IPC/web correspondantes dans `apps/bridget-desktop/main/actions.mjs` et `main/server.mjs`.
- [ ] **T303** Écrire `apps/bridget-desktop/test/labels.test.mjs` : tests de migration sur base réelle simulée (604 fils, 30 répertoires), anti-cycle, multi-libellés et préservation intégrale des messages.

## Phase B : Synchronisation continue T3 sans écrasement
- [ ] **T304** Étendre `apps/bridget-desktop/main/archive.mjs` pour traduire `"Twinz / D3D"` en chaîne de libellés globaux (`source = 't3'`) et synchroniser les déplacements/épingles tant que `manual_label_override === 0`, sans jamais toucher aux lignes `source = 'manual'`.
- [ ] **T305** Ajouter les tests de non-écrasement manuel dans `apps/bridget-desktop/test/archive.test.mjs` et `test/sync.test.mjs`.

## Phase C : Barre latérale arborescente et interactions
- [ ] **T306** Refondre `apps/bridget-desktop/renderer/navigation.mjs`, `shell.css` et `desktop.css` : bascule `Dossiers` / `Projets`, filtre `Épinglés` sur l'arbre, zone `Accès rapides` masquée si vide, section `Non classés` repliée par défaut, épingles en tête de leur dossier, traits verticaux continus + raccords horizontaux (plafonnés au niveau 4), compteurs sur dossiers fermés et repères courts de répertoire (`73`, `74`, `64`).
- [ ] **T307** Ajouter le menu contextuel « Libellés… » à cases à cocher façon Gmail + « Retirer de ce dossier » distinct de « Archiver », ainsi que le glisser-déposer de déplacement entre dossiers.
- [ ] **T308** Ajouter la gestion des Projets métier multi-répertoires (`1 Projet -> N Répertoires`, `1 Répertoire -> 1 Projet`) dans `apps/bridget-desktop/renderer/settings.mjs` (rattachement de répertoires, partage Kairn).

## Phase D : Vérification complète Lot 3
- [ ] **T309** Exécuter `npm run lint`, `npm test`, `npm run e2e`, `audit_ecran.py` (mode étendu + rail réduit, clair + sombre) et vérifier sur copie de `desktop.db` réelle.
