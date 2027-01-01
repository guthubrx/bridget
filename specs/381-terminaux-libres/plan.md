# Plan d'implémentation 381 : Terminaux libres

## Résumé d'architecture
Relier la barre de gauche du Bureau Bridget (Mac + navigateur/téléphone) aux sessions CLI déjà lancées par l'utilisateur (`bridget codex`, `bridget claude`, etc.) en réutilisant intégralement l'infrastructure existante (zéro nouvelle table, zéro nouvelle route IPC/HTTP, zéro second écran de conversation).

## Composants touchés
1. **Moteur Rust (`crates/bridget-daemon/src/daemon.rs` + tests `daemon_presence_tests.rs`)** :
   - Ajouter `desktop_cli_terminal_scope` et l'intégrer dans la condition d'exemption inter-projets aux côtés de `desktop_thread`.
   - Ajouter 3 tests Rust : envoi `desktop_operator` -> terminal CLI autre projet (accepté), envoi `desktop_operator` -> terminal CLI sans projet (accepté), envoi agent IA ordinaire -> terminal CLI autre projet (toujours refusé par `cross_project_reason_required`).
2. **Stockage Desktop (`apps/bridget-desktop/main/store.mjs`)** :
   - Ajouter `isTerminalSpace(p)` et `Store.prototype.ensureTerminalSpace(dir)`.
   - Refuser `kind !== 'contact'` dans un espace `terminalSpace`.
   - Autoriser `attachTerminal` à déplacer une fiche (et ses fils/messages/jobs/incoming/files) depuis l'espace `terminalSpace` vers un projet cible sans perte de données.
3. **Liaison & Historique (`apps/bridget-desktop/main/bridge.mjs`, `apps/bridget-desktop/main/contact-history.mjs`, `apps/bridget-desktop/main/service.mjs`)** :
   - `service.mjs` : supporter `autoPlace: true` dans `agent` (rattachement silencieux au projet connu ou création/utilisation de l'espace « Terminaux »). Exclure l'espace `terminalSpace` comme projet de classement dans `terminalNames` si besoin (un vrai dossier ne correspond jamais à `<dataDir>/terminaux`).
   - `bridge.mjs` : dans `directory()`, résoudre les sessions CLI vivantes (locales et distantes) pour l'espace `terminalSpace` avec `external: false`. Dans `terminalNames()`, garantir que le choix automatique `r.project` ignore l'espace `terminalSpace`.
   - `contact-history.mjs` : dans `live()`, autoriser la lecture du journal en direct pour les sessions CLI vivantes de l'espace `terminalSpace` (locales et distantes) avec vérification stricte d'unicité `agent_id`.
4. **Interface barre de gauche (`apps/bridget-desktop/renderer/navigation.mjs`)** :
   - Clic sur `terminalCard` -> ouverture directe en 1 clic (`openTerminalNow`) sans modale.
   - Menu contextuel sur `terminalCard` et sur les agents dans l'espace « Terminaux » -> action optionnelle « Classer dans un projet… » (`fileTerminal`, liste des projets filtrée sans l'espace « Terminaux »).
   - Masquer le bouton « Ajouter un agent » sur l'espace « Terminaux ».
   - Incrémenter la version dans `apps/bridget-desktop/package.json` et `package-lock.json` (`1.4.192` ou suivant `main`).
5. **Tests & Vérifications** :
   - Tests Rust ciblés (`desktop_cli_terminal_scope` + tests `desktop_thread` / `cross_project`).
   - Tests Node Desktop (`apps/bridget-desktop/test/terminaux-libres.test.mjs`) + suite existante (`node --test`) + `oxlint`.
   - Preuve visuelle navigateur réel (`playwright` headless) vérifiant le clic sur un terminal « À classer » -> ouverture directe sans modale -> conversation interactive visible (sans défaut visuel).

## Conformité Constitution (Articles XIX & XX)
- Réutilisation maximale : zéro nouvelle table SQLite, zéro nouvelle route serveur/IPC, zéro second écran de chat.
- Charge cognitive réduite pour l'utilisateur : 1 clic au lieu d'une modale obligatoire ; le concept « Terminaux » apparaît uniquement si un terminal hors projet est ouvert.
- Sécurité préservée : identité stricte par UUID, aucune délégation/mandat dans « Terminaux », barrières inter-projets IA inchangées.
