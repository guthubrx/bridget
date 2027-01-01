# Audit de reutilisation de l'existant - continuité

## Decision
Statut: PASS
Date: 2027-01-01
Feature dir: /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-20270101-continuite-missions/specs/380-continuite-missions

Le moteur possède déjà les reçus, les graphes, le transfert et la gestion du quota. Étendre ces parcours. Le lanceur refuse une seconde ouverture pendant la publication et la lecture du fil multiplie les contrôles d’annuaire.

## Synthese
| Metrique | Valeur |
|---|---:|
| Items extraits du plan | 9 |
| Items audites | 9 |
| Reutilisations deja prevues | 9 |
| Existants potentiellement pertinents | 9 |
| Duplications evidentes | 0 |
| Regles/memoires applicables | 3 |
| Specs existantes applicables | 9 |

## Reutilisations correctement identifiees
| Item du plan | Existant reutilise | Preuve | Commentaire |
|---|---|---|---|
| Connexion | Réservation unique | shared_terminal.rs:49,183 | Attendre la publication |
| Cache | Repère validé | read-cache.mjs:305 et contact-history.mjs:220 | Conserver les protections |
| Graphe | Clé et ronde | native_graphs.rs:891,11124,13258 | Adopter la ronde avant remplacement |
| Passation | Reçu du graphe | native_graphs.rs:3874 | Ne pas déclarer une remise incertaine réussie |
| Quota | Sélection et pause | native_delegation.rs:5973,20146,27508 | Préserver le verrou strict |
| Postes | Bascule contrôlée | transfer.mjs:258,375 | Refuser un second écrivain |
| Réponse attendue | Attente et interruption | waiting.mjs:39, actions.mjs:590 | Utiliser la clé déjà enregistrée |
| Préférences | Réglages | settings.mjs:39 | Désactivation et délai |
| Pièces | Copie vérifiée et dédoublonnée | workspace.mjs:494, artifact_service.rs:134, archive.mjs:493 | Original et aperçu distincts |

## Existant potentiellement pertinent non mentionne
La vue d’historique recharge aussi ses détails à la demande. Maintenir cette séparation.

## Duplications evidentes
Aucune après examen des responsabilités.

## Memoires et regles applicables
AGENTS.md, constitution et standards. Branche Iris, tests ciblés via le script du dépôt, ne jamais forcer un droit d’écriture.

## Specs livrees applicables
366, 367, 370 terminal, 371, 374 à 378. Conserver les limites réseau et les droits des contacts.

## Journal de recherche
Recherches par nom et usage sur terminalCache, shared_terminal, handoff, quota_fallback_authorized, resume_on_limit, waiting, pieceThumb, artifact_ref, recover et admission. Aucun nouveau service nécessaire.

## Arbitrages
Réutiliser les stockages et routes. Les tests de concurrence peuvent étendre les suites liées à chaque parcours.

## Gate avant tasks
- [x] Aucune duplication evidente non arbitree
- [x] Chaque item extrait du plan a une ligne d'audit
- [x] Les regles projet applicables ont ete lues
- [x] Les specs existantes proches ont ete verifiees
