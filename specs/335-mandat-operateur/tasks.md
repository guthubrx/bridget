# Vérifications

- [x] T001 Refus avant octroi et indépendance du droit historique.
- [x] T002 Identité, autorité humaine, dossier local ou distant et nouvelle vérification après attente.
- [x] T003 Application du plafond, réduction, révocation, nouvelle tentative de remise.
- [x] T004 Vérifications d'admission et de compatibilité, documentation de la commande et du retour à la version précédente.

## Correspondance vérifiée

1. Autorité et projet dans `daemon/operator_grant.rs:29` et `:60`. L'essai de `daemon/native_delegation_tests.rs:31416` vérifie le refus d'une auto-autorisation, une version absente, le contrôle du dépôt et l'absence de doublon après admission.
2. Origine distante dans `daemon.rs:12008`. L'essai de `daemon/native_delegation_tests.rs:31758` exerce le protocole aller-retour du poste d'origine sur une paire de sockets. Il retire le mandat pendant la résolution et vérifie que la réponse tardive ne le rétablit pas.
3. Plafond dans `native_permissions.rs` et garde de remise dans `daemon/operator_grant.rs:164` et `:195`. Le premier essai retire l'instantané, substitue l'hôte, réduit le mandat et vérifie le suivi d'une remise déjà admise.
4. Retour dans `storage_compatibility.rs`, contrôle `spec241_return_requires_authority_resource_and_tool_contracts`. Commande dans `cli.rs:3148`, usage dans `docs/delegation-native.fr.md` et décision 285.

CONVERGED. Les essais ne confèrent aucun droit sur un projet en service.
