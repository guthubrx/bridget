# Reprendre la conversation d’une mission close

Décision du 24 décembre 2026 pour la délégation native.

## Besoin

Un agent doit pouvoir s’arrêter au repos et retrouver sa conversation plusieurs semaines après. Une garde prolonge la vie du processus et reste limitée dans le temps et en nombre de rondes.

## Décision

Le propriétaire crée une nouvelle tâche avec `resume_task_id`. Bridget vérifie les droits actuels, la fin de la garde, la clôture de la tâche et l’arrêt de l’enfant. La nouvelle mission garde la machine, la connexion, le moteur, le modèle et le dossier d’exécution. Le routage automatique relit le choix d’origine. Un worktree est contrôlé et réutilisé sans déplacement de sa branche. Les lecteurs neutres et les vues de commit sont exclus.

Chaque reprise conserve la référence de la première tâche de sa conversation. Un index unique sur les missions encore vivantes empêche deux reprises concurrentes, même par des ancêtres distincts. Un repli confirmé ouvre une conversation distincte. Les anciennes demandes sans les champs facultatifs gardent leurs octets canoniques.

Le maître et les workers conservent les identifiants dans leur espace privé sur l’hôte d’exécution. Le nouveau processus doit obtenir la confirmation du moteur avant la consigne. Claude confirme l’identifiant demandé par `--resume`. Codex doit prendre en charge `thread/resume` et rendre le fil attendu. Le pilote ACP ne demande [session/load](https://agentclientprotocol.com/protocol/v1/session-setup) que si le moteur annonce `loadSession`. Il écarte les notifications d’historique reçues pendant le chargement.

Le reçu et le statut exposent `session_resumed`. La preuve de démarrage vient de l’instance de l’enfant. Sans preuve, la valeur reste inconnue. Un échec avant remise interdit un départ sans mémoire sauf si le propriétaire a fourni `resume_fallback_context`. Ce texte reste dans la demande privée pour le rejeu. Le wrapper le lit dans un fichier privé à usage unique et l’ajoute à la première consigne du repli après journalisation. Il ne fait partie ni des arguments ni des variables d’environnement.

## Conséquences

L’entretien conserve les identifiants 90 jours et protège ceux des missions vivantes ainsi que leurs sources. Les tâches référençables bénéficient de cette fenêtre sous réserve du plafond global de rétention. La disponibilité de l’historique dépend aussi du moteur. La nouvelle tâche a ses propres reçus, son budget et ses contrôles de permission. Les règles de garde, de sous-délégation et de continuation restent identiques.
