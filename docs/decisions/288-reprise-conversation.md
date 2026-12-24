# Reprendre la conversation d’une mission close

Décision du 24 décembre 2026 pour la délégation native.

## Besoin

Un agent doit pouvoir s’arrêter au repos et retrouver son historique plusieurs jours plus tard. Étendre la garde maintiendrait des processus ouverts et ne résoudrait pas les redémarrages.

## Décision

Le propriétaire crée une nouvelle mission avec `resume_task_id` après arrêt confirmé. Le projet, l’hôte, la connexion, le moteur, le modèle et le dossier restent fixes. La nouvelle tâche reçoit ses propres permissions et reçus. Une contrainte d’unicité protège toute la conversation. Le rôle de conseiller suit son détenteur dans la transaction d’admission. Les règles de garde, de continuation et de sous-délégation restent inchangées.

L’hôte d’exécution conserve le fil. Codex confirme son identité par `thread/resume` avec `excludeTurns`. ACP doit annoncer `loadSession` et acquitter `session/load`. Claude reçoit `--resume`. Le succès du contrôle `initialize` autorise le premier envoi, mais seul un `system/init` concordant confirme la reprise. Un écart tardif termine la mission en échec.

## Limites retenues

- Une négociation infructueuse ferme la mission avec `resume_session_missing`. Le wrapper ne démarre aucun second moteur. Le propriétaire décide ensuite d’une mission ordinaire avec résumé. Ce découpage évite de répéter une consigne après une coupure et conserve les arrêts ordinaires.
- Le worker vérifie la source de `Prepare` à `Start` en mémoire pour garder le format des reçus. Si le jeton expire au redémarrage, aucun lancement n’a lieu. Le propriétaire doit refaire la demande après vérification du reçu.
- Git peut recréer un checkout sur sa branche conservée. L’activité la plus récente du chemin détermine son nettoyage. Une sauvegarde de travail non commité reçoit une référence distincte, annoncée dans la consigne et le statut. Aucune application automatique ne risque de mélanger des versions.
- La durée de `disk_maintenance.db_retention_days` (30 jours par défaut) s’applique à la tâche, au fichier de session et à la protection de branche. Le script `post-delivery.py` lit cette durée dans le marqueur de la branche pour la préserver même après retrait du checkout. Au-delà des sept jours habituels, au plus 512 tâches bénéficient de la prolongation, descendants compris. Les sessions utilisées restent protégées. Le moteur peut perdre son historique plus tôt.
