# Audit de réutilisation de l'existant (Spec 381)

**Statut** : `PASS`
**Date** : 2027-01-01

## Inventaire des éléments du plan vs existant

| Élément proposé | Recherche existant (`rg`) | Verdict | Justification |
|---|---|---|---|
| Exemption inter-projets Bureau -> terminal CLI (`desktop_cli_terminal_scope`) | `daemon.rs:13751` (`desktop_operator`), `daemon.rs:13776` (`desktop_thread_scope`), `daemon.rs:14930` | `REUTILISER` | Réutilise `desktop_operator` et le même point d'accroche que `desktop_thread` dans `daemon.rs`. Aucune duplication de logique de présence. |
| Espace système « Terminaux » (`ensureTerminalSpace`) | `store.mjs:121` (`projects`), `store.mjs:428` (`project`) | `REUTILISER` | Réutilise la table `projects` avec `settings.terminalSpace = true`. Zéro nouvelle table ni migration. |
| Ouverture en 1 clic (`autoPlace: true`) | `service.mjs:503` (`agent` + `terminalAttach`), `server.mjs:38`, `client.mjs:35` | `REUTILISER` | Étend le chemin `agent` + `terminalAttach` déjà exposé sur Electron, HTTP et WebSocket mobile. Zéro nouvelle route IPC/API. |
| Déplacement depuis « Terminaux » vers un projet | `store.mjs:837` (`attachTerminal`) | `REUTILISER` | Étend `attachTerminal` uniquement lorsque le projet source a `settings.terminalSpace === true`. |
| Résolution destinataire CLI dans « Terminaux » | `bridge.mjs:814` (`directory`), `bridge.mjs:879` (`terminalNames`) | `REUTILISER` | Étend `directory` pour l'espace `terminalSpace` en réutilisant `rosterRows` et `legacyTerminal`. |
| Lecture journal en direct dans « Terminaux » | `contact-history.mjs:225` (`contactHistory`) | `REUTILISER` | Étend `live()` dans `contactHistory` pour autoriser les sessions CLI vivantes dans l'espace `terminalSpace`. |
| Clic 1 geste sur `terminalCard` + menu « Classer dans un projet… » | `navigation.mjs:533` (`fileTerminal`), `navigation.mjs:1078`, `navigation.mjs:2061` | `REUTILISER` | Remplace le clic principal `terminalCard` par `openTerminalNow` et conserve `fileTerminal` pour le classement optionnel. |
| Nouvelle dépendance externe | `package.json`, `Cargo.toml` | `AUCUNE` | Zéro dépendance ajoutée. |

## Arbitrages
Aucun doublon détecté. Toutes les briques étendent directement les modules existants.

## Gate avant tasks
- [x] Recherche d'existant effectuée pour chaque service, helper, table, route et composant du plan
- [x] Zéro duplication évidente non arbitrée
- [x] `AGENTS.md`, `.specify/memory/constitution.md` et `.specify/memory/standards.md` consultés
- [x] Aucun arbitrage utilisateur bloquant requis
