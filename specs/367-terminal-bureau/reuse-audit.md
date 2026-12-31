# Audit de reutilisation de l'existant

## Decision
Statut: PASS

Date: 2026-12-31

Feature dir: /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20261231-terminal-bureau/specs/367-terminal-bureau

Le besoin étend le lecteur et le classement existants. Aucun stockage dupliqué.

## Synthese
| Metrique | Valeur |
|---|---:|
| Items extraits du plan | 6 |
| Items audites | 6 |
| Reutilisations deja prevues | 6 |
| Existants potentiellement pertinents | 0 |
| Duplications evidentes | 0 |
| Regles applicables | 3 |
| Specs existantes applicables | 4 |

## Reutilisations correctement identifiees
| Item du plan | Existant reutilise | Preuve | Commentaire |
|---|---|---|---|
| Présences | terminalNames | main/bridge.mjs:716 | Liste sans recherche préalable sur demande explicite |
| Classement | agent | main/service.mjs:461 et main/store.mjs:769 | Même transaction |
| Journal | contactHistory | main/contact-history.mjs:45 | Même preuve et curseurs |
| Lecture | mountContactHistory | renderer/contact-history.mjs:15 | Suivi incrémental |
| Intentions | addAgent | renderer/navigation.mjs:1108 | Garder les réglages |
| Ajout de projet | addProject | renderer/navigation.mjs:1363 | Retour à la fiche |

## Existant potentiellement pertinent non mentionne
Aucun. Le registre de rétention n'est pas un lecteur de présence.

## Duplications evidentes
Aucune.

## Memoires et regles applicables
Constitution, consignes du dépôt et grammaire du Bureau. Contrôles locaux, intégration par Iris et preuve visuelle.

## Specs livrees applicables
360 pour les missions, 364 et 365 pour les projets, 366 pour le chargement borné.

## Journal de recherche
Recherches terminalNames, agent-pids, contactHistory, projectMember, projectDialog et journal dans le Bureau, ses tests et le service. Le manifeste ne requiert aucun ajout.

## Arbitrages
Réutiliser les six parcours. Créer uniquement les contrôles locaux spécifiques de preuve et de position dans les fichiers existants. Le registre de nettoyage main/retention.mjs:75 ne valide ni le dossier ni le démarrage du processus. La pagination du lecteur main/contact-history.mjs:115 ne connaît pas la dernière question.

## Gate avant tasks
- [x] Aucune duplication evidente non arbitree
- [x] Chaque item extrait du plan a une ligne d'audit
- [x] Les regles projet applicables ont ete lues
- [x] Les specs existantes proches ont ete verifiees
- [x] Le plan.md a ete refactore ou les divergences sont justifiees
Réutiliser publicEvents, Bridge.journal, Store.writeJournal et liveStatus. Les deux vues partagent déjà ce rendu. Aucun nouveau canal.
