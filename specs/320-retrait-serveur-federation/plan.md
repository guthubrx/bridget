# Plan 320 : retrait d'un serveur de la fédération

## Choix

- **Une commande maître unique** : `bridget fleet remove-machine <id> [--apply --confirm <id> --expect-sha <sha>]`, sortie JSON. La console l'appelle localement sur le maître, ou par SSH (`BRIDGET_HOME=$HOME/.cache/bridget-core`) depuis un autre poste, comme elle lit déjà le registre maître.
- **Réutilisation** : écriture gardée du registre de la console (verrou `project-preparation.lock`, empreinte, validation `AgentRegistry::from_json`, sauvegarde, écriture atomique) ; `heavy_work::write_policy_atomic` ; `bridget federate remove`.
- **Calcul pur** du retrait sur le JSON (`plan_registry_removal`), testable sans daemon.
- **Prise en compte** : le daemon relit le registre à chaque admission ; aucun redémarrage n'est nécessaire.

## Fichiers

- `crates/bridget-daemon/src/fleet_remove.rs` : calcul, aperçu, application, CLI.
- `crates/bridget-daemon/src/cli.rs` : sous-commande `fleet`.
- `crates/bridget-daemon/src/heavy_work.rs` : garde maître exposée.
- `crates/bridget-daemon/src/console_admin.rs`, `console_ui.rs` : routes `POST /api/machines/remove/preview` et `/apply`, champ `in_federation`.
- `crates/bridget-daemon/assets/console/views/machines.js`, `app.js` : bouton, aperçu, confirmation.

## Complexité

O(C + A + M) sur les connexions, agents et machines du registre, une passe chacun ; une recherche des références restantes en O(taille du JSON).
