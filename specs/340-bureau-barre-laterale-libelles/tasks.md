# Tâches : `340-bureau-barre-laterale-libelles`

**Branche :** `br-338-bureau-unifie` (`apps/bridget-desktop`)  
**Référence visuelle validée :** `/Users/moi/Documents/Bridget Desktop/Bridget Desktop - Arborescence et Libelles.html`

## Phase A : Stockage, migration v2 -> v3 et commandes IPC
- [x] **T301** Implémenter les tables `business_projects`, `labels`, `agent_labels`, les colonnes additives (`projects.business_project`, `agents.manual_label_override`, `agents.quick_access`, `agents.quick_access_order`, `agents.root_order`) et la migration idempotente `user_version = 3` (fusion des doublons `groups_local` entre répertoires, auto-création `business_projects` 1:1) dans `apps/bridget-desktop/main/store.mjs`.
- [x] **T302** Ajouter dans `apps/bridget-desktop/main/store.mjs`, `main/service.mjs`, `main/server.mjs`, `main/links.mjs` et `preload.cjs` les méthodes et commandes sécurisées (`label`, `unlabel`, `setAgentLabels`, `reorderTree`, `setQuickAccess`, `businessProject`, `assignBusinessProject`, repli Kairn depuis `business_projects`, exposition dans `tree()`).
- [x] **T303** Écrire `apps/bridget-desktop/test/labels.test.mjs` : tests de migration idempotente sur topologie réelle simulée (604 fils, 30 répertoires, doublons `Twinz`/`Tools`), anti-cycle, multi-libellés, `reorderTree` (exact position, sortie racine, imbrication dossier), `quick_access`, garde `custody` et `business_projects` (`1 -> N`).

## Phase B : Synchronisation continue T3 non destructive
- [x] **T304** Étendre `apps/bridget-desktop/main/archive.mjs` et `main/sync.mjs` pour traduire `"Twinz / D3D"` en chaîne de libellés globaux (`source = 't3'`) et répliquer les changements de groupe/épingle T3 sur les agents avec `manual_label_override === 0`, sans jamais toucher aux libellés `source = 'manual'`.
- [x] **T305** Ajouter les tests de non-écrasement manuel et de suivi continu des groupes/épingles dans `apps/bridget-desktop/test/archive.test.mjs` et `apps/bridget-desktop/test/sync.test.mjs`.

## Phase C : Barre latérale arborescente, DnD précis et multi-sélection
- [x] **T306** Créer `apps/bridget-desktop/renderer/sidebar-dnd.mjs` (ordre mixte par conteneur, calcul de dépôt 50/50 sur fils et 3-tiers 26/48/26 sur dossiers, dossier à ressort 450 ms, anti-cycle, `Alt` copie multi-libellé, capsule fantôme, sélection `⌘`/`Ctrl` + `Shift` + `Échap`) avec tests unitaires dédiés.
- [x] **T307** Refondre `apps/bridget-desktop/renderer/navigation.mjs`, `renderer/shell.css`, `renderer/desktop.css` et `renderer/ui.mjs` : bascule `Dossiers` / `Projets`, filtre `Épinglés` sur l'arbre, barre contextuelle de multi-sélection (`Déplacer ▾`, `+ Libellé ▾`, `Créer un dossier`), zone `Accès rapides` masquée si vide, traits verticaux continus + raccords horizontaux (plafonnés au niveau 4), chevrons SVG, badges courts de répertoire (`73`, `74`, `64`...), compteurs (masqués si 0), section `Non classés` repliée par défaut, menu contextuel unifié (1 fil ou lot, cases à cocher façon Gmail + « Retirer de ce dossier » distinct d'« Archiver »).
- [x] **T308** Ajouter la gestion des Projets métier multi-répertoires (`1 Projet -> N Répertoires`, `1 Répertoire -> 1 Projet`, Kairn commun) dans `apps/bridget-desktop/renderer/settings.mjs` et un accès direct depuis la barre/vue Projets.

## Phase D : Vérification complète, audit et livraison
- [x] **T309** Exécuter `npm run lint`, `npm test` (tous les tests existants + nouveaux), tests navigateur (`test/browser.mjs` et scénarios DnD/multi-sélection dans Chrome headless) et `audit_ecran.py` (mode étendu + rail, sombre + clair).
- [x] **T310** Exécuter Converge, contre-revue adverse (fournisseur différent), commit + push vérifié sur `github/br-338-bureau-unifie`, assemblage et déploiement du Bureau sur Cartae, Mac principal et M1 avec vérification visuelle sur données réelles + mise à jour Kairn et ménage Phase 9.
