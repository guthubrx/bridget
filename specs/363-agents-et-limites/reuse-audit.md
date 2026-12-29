# Audit de réutilisation

## Decision
Statut: PASS
Date: 2026-12-29
Feature dir: specs/363-agents-et-limites

## Synthese
Huit responsabilités examinées, huit réutilisations. Aucun second service de configuration, registre ou journal. Aucune nouvelle dépendance.
## Reutilisations correctement identifiees
| Item du plan | Existant réutilisé | Preuve | Décision |
|---|---|---|---|
| Réglages | Instance | crates/bridget-daemon/src/instance_settings.rs:1041 | Étendre la résolution existante |
| Échéance | Mission | crates/bridget-daemon/src/daemon/native_delegation.rs:9002 | Couvrir les voies de départ |
| Reprise | Ronde | crates/bridget-daemon/src/delegation_lineage.rs:836 | Vérifier origine et limites |
| Identité | Profil | apps/bridget-desktop/main/profile-addresses.mjs:48 | Conserver le dialogue |
| Interface | Paramètres | apps/bridget-desktop/renderer/settings.mjs:649 | Ajouter un onglet |
| Messages | File | apps/bridget-desktop/main/actions.mjs:404 | Garder les reçus et choix |
| Transfert | Pièces | apps/bridget-desktop/main/piece-delivery.mjs:24 | Vérifier avant copie |
| Plans | Budget | crates/bridget-daemon/src/daemon/native_graphs.rs:2357 | Réutiliser ordonnanceur et limites explicites |

## Existant potentiellement pertinent non mentionne
La vue des quotas dans apps/bridget-desktop/renderer/limits.mjs:367 reste dédiée à la consommation.
## Duplications evidentes
Aucune. Une deuxième source locale de politiques introduirait deux décisions possibles pour un départ.
## Memoires et regles applicables
Consignes du dépôt, constitution et standards synchronisés. Iris, travail isolé, contrôles de compilation, conservation des reçus, preuves et retours avant activation.
## Specs livrees applicables
347 pour le repos, 359 pour le fil direct, 361 pour les rappels, 362 pour la remise et la continuité.
## Journal de recherche
Recherches par nom et responsabilité dans le maître, le transport et le Bureau. Vérification des expressions reply_timeout, max_duration_secs, MAX_TASK_ROUNDS, MAX_GRAPH_MAP_ITEMS, safeSettings et resolve_for_project.
## Arbitrages
Étendre en place. Conserver le repère historique 347 du dépôt, sélectionner explicitement le dossier 363 dans le chantier Iris. Les scripts locaux de génération et de prérequis sont absents du dossier isolé. Contrôles de contenu par lecture et vérification automatisée locale.
## Gate avant tasks
- [x] Aucune duplication évidente non arbitrée
- [x] Chaque item extrait du plan a une ligne d'audit
- [x] Les règles projet applicables ont été lues
- [x] Les specs existantes proches ont été vérifiées
- [x] Le plan réutilise les composants identifiés sans divergence

Ajout US10. Réutiliser apps/bridget-desktop/renderer/picker.mjs:145 et renderer/subscriptions.mjs:34 pour la sélection, main/bridge.mjs:195 pour les services autorisés et main/actions.mjs:55 pour la cohérence de la file. Recherche de service_tier, authorized_service_tiers, services et effort. Aucun deuxième catalogue ni second formulaire de réglages. La désignation Fast recouvre seulement fast ou priority quand déclaré.

Durées T002. La fonction effective_deadline dans crates/bridget-daemon/src/daemon/native_delegation.rs:8964 ne porte que sur la mission. La date héritée du parent ne doit pas se décaler avec l'envoi. Conserver cette borne optionnelle sur Task et réunir les calculs des quatre voies de remise et récupération. Recherche de parent_deadline_at, deadline_from, frozen_overlap et mission_deadline_at. Pas de nouvelle table, deux lignes de catalogue conservées pour les lecteurs existants.
