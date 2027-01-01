# Recherche technique 381 : Terminaux CLI sans rattachement projet bloquant

## Hypothèses vérifiées avant code

### H1 : Un dossier non-Git dédié (`<dataDir>/terminaux`) permet-il d'ouvrir une liaison `bridget-desktop-link` et d'envoyer `bridget_send` ?
- **Preuve code** :
  - [desktop_link.rs](file:///Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20270101-terminaux-libres/crates/bridget-daemon/src/desktop_link.rs#L909-L912) envoie `{"projectChecked": false, "personalInbox": false, "limitScope": null}` pour un dossier hors projet Git.
  - [bridge.mjs](file:///Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20270101-terminaux-libres/apps/bridget-desktop/main/bridge.mjs#L574-L579) résout `this.projectChecked` à `false`.
  - [bridge.mjs](file:///Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20270101-terminaux-libres/apps/bridget-desktop/main/bridge.mjs#L620-L631) exige seulement `checked !== null && !this.closed` pour `bridget_send` (`false !== null` vaut `true`).
  - [bridge.mjs](file:///Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20270101-terminaux-libres/apps/bridget-desktop/main/bridge.mjs#L759-L761) lance `bridget journal <address>` avec `cwd: p.root`, qui n'a besoin que d'un dossier existant (`<dataDir>/terminaux`, créé en mode `0700`).
- **Décision** : **VALIDÉE**. Réutiliser `projects` avec un espace système unique `settings.terminalSpace = true`, `root = join(dir, 'terminaux')` (mode `0700`), `readOnly = true`, `bridget = true`. Zéro nouvelle table SQLite, compatibilité immédiate avec le portail web/téléphone, les tuiles, les favoris, la recherche et la voix.

### H2 : Pourquoi le daemon refuse-t-il aujourd'hui un `bridget_send` du Bureau vers un terminal CLI d'un autre dossier (ou distant) ?
- **Preuve code** :
  - [daemon.rs](file:///Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20270101-terminaux-libres/crates/bridget-daemon/src/daemon.rs#L14930-L14949) applique `project_scope_typed` à tout envoi qui n'est ni `native_task_exchange`, ni `desktop_thread` (T3), ni `desktop_reply`, ni `admitted_task_communication248`.
  - Or [daemon.rs](file:///Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20270101-terminaux-libres/crates/bridget-daemon/src/daemon.rs#L13751-L13773) dispose déjà de l'attestation forte `desktop_operator(st, &sender, &instance)` (`transport == "operator"`, `agent_type == "operator"`, `mode == Cli`, `host_is_attested`, absent de `managed_by_instance` et non-enfant natif).
  - Un terminal CLI lancé par l'utilisateur (`bridget codex`, `bridget claude`, etc.) s'enregistre avec `mode == Some(PresenceMode::Cli)` (ou `Tmux`), n'est pas `operator`, et n'est pas dans `managed_by_instance` (pas un enfant de mission native).
- **Décision** : Ajouter `desktop_cli_terminal_scope(st, conn_id, message, &routing_to)` dans `daemon.rs` qui exempte uniquement un `desktop_operator` attesté (`delegated_origin.is_none()`) écrivant à une présence CLI/Tmux vivante non-opérateur et non gérée (`!managed_by_instance`). Les agents IA entre eux gardent 100 % des barrières inter-projets.

### H3 : Pourquoi `contactHistory` et `directory` bloquaient-ils les terminaux hors projet ou distants ?
- **Preuve code** :
  - [contact-history.mjs](file:///Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20270101-terminaux-libres/apps/bridget-desktop/main/contact-history.mjs#L228-L243) vérifie `member = bridge.projectMember(p, hits)` ou `local?.root === p.root`, et retourne `null` (`unavailable`) sinon.
  - [bridge.mjs](file:///Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20270101-terminaux-libres/apps/bridget-desktop/main/bridge.mjs#L814-L838) dans `directory()` ne renvoie un terminal sans `communication_project` que si `row.host === localHost && terminal.root === p.root`.
  - [actions.mjs](file:///Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20270101-terminaux-libres/apps/bridget-desktop/main/actions.mjs#L879-L895) exige `q.scope` (`cross_project_reason`) dès que `recipient.external === true` sans `desktop_thread`.
- **Décision** :
  - Dans `bridge.mjs:directory()`, lorsque `p.settings?.terminalSpace === true`, reconnaître toute session CLI vivante unique (`hits.length === 1`, `mode === 'cli' || legacyTerminal(...)`, non-opérateur, `state in ['connected', 'busy']`) et la retourner avec `external: false, terminalCli: true` (local ou distant).
  - Dans `contact-history.mjs:live()`, lorsque `p.settings?.terminalSpace === true`, accepter cette même identité stricte par `agent_id` unique (`[row.host, row.connection_id, row.agent_type, row.transport, row.communication_project?.root || '']`) sans exiger `local.root === p.root`.

### H4 : Compatibilité portail web / téléphone sans nouvelle route IPC/HTTP
- **Preuve code** :
  - [server.mjs](file:///Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20270101-terminaux-libres/apps/bridget-desktop/main/server.mjs#L38) et [client.mjs](file:///Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20270101-terminaux-libres/apps/bridget-desktop/renderer/client.mjs#L35) exposent déjà l'action `agent`.
  - [service.mjs](file:///Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20270101-terminaux-libres/apps/bridget-desktop/main/service.mjs#L503-L523) gère déjà `data.terminalAttach === true`.
- **Décision** : Réutiliser `api.agent` avec `project: null` et `data: { kind: 'contact', address, name, terminalHost, terminalAttach: true, autoPlace: true }`. Aucune nouvelle route à déclarer dans `preload`, `server.mjs` ou `client.mjs`. Le téléphone bénéficie instantanément de l'ouverture en 1 clic !

### H5 : Classement ultérieur optionnel depuis l'espace « Terminaux » vers un vrai projet
- **Preuve code** :
  - [store.mjs](file:///Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20270101-terminaux-libres/apps/bridget-desktop/main/store.mjs#L837-L858) (`attachTerminal`) refuse de déplacer une fiche qui a déjà des messages ou des jobs.
- **Décision** : Si la fiche d'origine appartient à l'espace système `terminalSpace` (`Boolean(origin?.settings?.terminalSpace)`), autoriser `attachTerminal` à déplacer atomiquement la fiche et ses fils/jobs/incoming/files associés vers le projet cible choisi par l'utilisateur (sans perdre aucun message). Conserver la garde stricte pour les déplacements entre deux vrais projets.
