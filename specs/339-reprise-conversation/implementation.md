# Reprise par une nouvelle tâche

La demande reste rejouable à l’identique. La tâche d’origine reste close. Un index unique sur la première tâche de la conversation complète le contrôle sous verrou. Un repli confirmé ouvre une conversation indépendante. La nouvelle mission reçoit les permissions vérifiées à son admission.

Le maître et le worker conservent les identifiants de session sur l’hôte qui exécute la mission. La collecte à 90 jours épargne les enfants vivants et leurs sources. Les reçus des tâches reprenables restent également disponibles au-delà des sept jours habituels dans la limite de capacité globale.

Le contexte de repli entre dans la demande privée pour le rejeu. Le wrapper lit un fichier temporaire privé et ne transmet le texte au moteur que si une première consigne sur une session neuve est autorisée. La réponse de démarrage de l’enfant authentifié renseigne le statut.

## Limites de vérification

Les moteurs sont simulés. Le test distant utilise un maître et un worker dans des processus locaux isolés. Une version de Claude qui ne confirme pas son identifiant avant la première consigne ne permet pas de reprise stricte. Un moteur ACP doit annoncer le chargement. Les identifiants absents des anciennes installations ne sont pas reconstruits. Bridget vérifie la connexion configurée et ne peut pas attester un changement de titulaire effectué directement chez le fournisseur.

Le Bureau devra accepter les deux champs facultatifs dans `allowed_delegation`. Vérifier l’UUID de la source, la présence de cette source en cas de repli et les 65 536 octets UTF-8 cumulés avec la consigne. Aucune modification du Bureau ni activation de service dans ce lot.

## Contrôles ciblés

Les suites de bibliothèque ont validé 67 cas côté daemon et 19 côté transports. Les cinq scénarios de bout en bout couvrent les trois rondes de garde, la transmission des demandes d’enfant, la reprise Claude, le fil Codex avec refus et repli, ainsi que le worktree distant conservé. Deux contrôles supplémentaires vérifient la disponibilité du journal. Les essais de plafond utilisent les valeurs d’usine isolées du fichier de réglages de la machine.

Le contrôle de format porte sur les 429 fichiers Rust. Clippy couvre toutes les cibles de l’espace de travail avec les avertissements traités comme des erreurs.
