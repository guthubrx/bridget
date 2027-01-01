# Contrats 381 : Terminaux libres

## 1. Contrat moteur Rust (`crates/bridget-daemon/src/daemon.rs`)
- Fonction : `desktop_cli_terminal_scope(st: &DaemonState, conn: &str, message: &bridget_core::BridgetMessage, recipient: &str) -> bool`
- Conditions cumulatives requises pour dispenser `bridget_send` de `cross_project_reason_required` :
  1. `message.delegated_origin.is_none()`
  2. La connexion émettrice est un `desktop_operator(st, &sender, &instance)` attesté avec `sender == message.from`.
  3. Le destinataire `recipient` a une route vivante `(target, target_instance)` telle que `target == recipient`.
  4. La présence `st.presences.get(&target_instance)` satisfait :
     - `matches!(presence.mode, Some(PresenceMode::Cli | PresenceMode::Tmux))`
     - `presence.agent_type != "operator"` et `presence.transport != "operator"` et `presence.transport != "t3code"`
     - `!st.managed_by_instance.contains_key(&target_instance)` (pas un enfant de mission native)
- Effet : si `true`, `project_warnings` reste vide et l'envoi est admis sans `cross_project_reason`. Si `false`, la logique `project_scope_typed` existante reste inchangée au bit près.

## 2. Contrat API Bureau (`apps/bridget-desktop/main/service.mjs`)
- Action existante `agent({ project, data })` :
  - **Ouverture directe (auto-placement)** : `project == null && data.kind === 'contact' && data.terminalAttach === true && data.autoPlace === true`
    - Vérifie la session vivante dans `bridge.terminalNames(source, null, 0)` par triple `(address, host, name)`.
    - Si `live.project` existe dans `projects` : attache dans `live.project` (active `bridget: true` si nécessaire).
    - Sinon : appelle `s.ensureTerminalSpace(terminalSpaceDir)` et attache dans l'espace « Terminaux ».
    - Retourne la fiche `agent` prête à être ouverte immédiatement par `go('agent', a.id)`.
  - **Classement explicite dans un projet** : `project != null && data.kind === 'contact' && data.terminalAttach === true`
    - Si le terminal était déjà dans l'espace « Terminaux », déplace proprement la fiche et son historique vers `project` (si `!live.project || live.project === project`).
  - **Garde de l'espace « Terminaux »** : toute demande de création d'agent `kind !== 'contact'` dans un projet ayant `settings.terminalSpace === true` est refusée proprement.

## 3. Contrat lecture et envoi Bureau (`bridge.mjs`, `contact-history.mjs`, `actions.mjs`)
- `bridge.directory(p, true, maxAge, recipient)` : lorsque `p.settings?.terminalSpace === true`, résout toute session CLI vivante unique (`hits.length === 1`, `mode === 'cli' || legacyTerminal`, non-opérateur, `state in ['connected', 'busy']`) en destinataire `{ address, host, projectHost, root, state, external: false, terminalCli: true }`.
- `contactHistory` (`contact-history.mjs:live()`) : lorsque `p.settings?.terminalSpace === true`, autorise la lecture du journal en direct pour toute session CLI vivante unique (locale ou distante) sans exiger `local.root === p.root`.

## 4. Contrat UI (`renderer/navigation.mjs`)
- Clic principal sur un terminal « À classer » (`terminalCard`) : appelle directement l'ouverture en 1 clic (`openTerminalNow(id)`) sans aucune fenêtre modale, puis ouvre la conversation (`go('agent', a.id)`).
- Menu contextuel (`...` / clic droit) sur un `terminalCard` ou sur un agent appartenant à l'espace « Terminaux » : propose **« Classer dans un projet… »** (qui ouvre la boîte `fileTerminal` uniquement sur demande explicite).
- Dans l'arborescence de la barre de gauche, l'espace « Terminaux » ne propose pas « Ajouter un agent » ni de création de profil autonome.
