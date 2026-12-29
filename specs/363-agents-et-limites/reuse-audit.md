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

T009. Réutiliser la configuration d’instance et le contrôle de session de la console privée (crates/bridget-daemon/src/instance_settings.rs:1041 et console_admin.rs:6041). Les mutations ordinaires et full_restore réécrivent le document entier (instance_settings.rs:1680,1962). Un ancien écrivain ne conserve pas un champ inconnu. Isoler la section des limites dans un document privé adjacent, seul détenteur des nouvelles valeurs. Ne pas dupliquer les budgets déjà réglés. Utiliser fsutil pour la lecture bornée et le remplacement atomique et le verrou de fichier pour deux processus. Recherche LimitScope, LimitMode, effective_limit, full_restore, mission_caps et resolve_for_project. Aucun deuxième service ni dépendance.

T010. Réutiliser la liaison du projet, la vérification des adresses personnelles et la négociation du Bureau. Les consultations passent par desktop_link et la lecture autorisée du poste associé. Les changements utilisent la session locale de la console, déjà employée par la gestion des abonnements. La commande de confirmation reste hors des commandes ordinaires de pair à pair. Les essais de deux postes isolés couvrent le retrait du droit, le changement de cible, la perte de réponse et les confirmations concurrentes.

T013. Deux contrôles distincts portent le même plafond de vingt messages. Le Bureau charge toutes les lignes dans Waiting.full et le navigateur conserve une liste locale dans stageOutbox. Conserver les clés de dépôt et l’ordre du journal. Séparer la capacité d’enregistrement de la pagination des lectures. Maintenir le cas de refus certain avec une limite volontaire.
