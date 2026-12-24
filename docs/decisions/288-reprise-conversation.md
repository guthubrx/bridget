# Reprendre la conversation d’une mission close

Décision du 24 décembre 2026 pour la délégation native.

## Besoin

Un agent doit pouvoir s’arrêter au repos et retrouver sa conversation plusieurs semaines après. Une garde prolonge la vie du processus et reste limitée dans le temps et en nombre de rondes.

## Décision

Le propriétaire crée une nouvelle tâche avec `resume_task_id`. Bridget vérifie les droits actuels, la fin de la garde, la clôture de la tâche et l’arrêt de l’enfant. La nouvelle mission garde la machine, la connexion, le moteur, le modèle et le dossier d’exécution. Le routage automatique relit le choix d’origine. Un worktree est contrôlé et réutilisé sans déplacement de sa branche. Les lecteurs neutres et les vues de commit sont exclus.

Chaque reprise conserve la référence de la première tâche de sa conversation. Un index unique sur les missions encore vivantes empêche deux reprises concurrentes, même par des ancêtres distincts. Un repli confirmé ouvre une conversation distincte. Les anciennes demandes sans les champs facultatifs gardent leurs octets canoniques.

Le maître et les workers conservent les identifiants dans leur espace privé sur l’hôte d’exécution. Le moteur doit accepter la demande de reprise avant de recevoir la consigne. Codex doit prendre en charge `thread/resume` et rendre le fil attendu. Le pilote ACP ne demande [session/load](https://agentclientprotocol.com/protocol/v1/session-setup) que si le moteur annonce `loadSession`. Il écarte les notifications d’historique reçues pendant le chargement.

Avec Claude Code 2.1.358 en mode stream-json, `--resume` sur une session absente provoque une erreur avant la première consigne. Pour une session existante, la réponse réussie à la requête `initialize` portant l’identifiant `bridget-resume` autorise cet envoi. Le premier `system/init` peut arriver après la consigne. Seul un identifiant conforme dans cette trame confirme la reprise, y compris si elle arrive avant l’accusé. Les événements de hooks ne prouvent rien. En cas d’identifiant différent, l’enfant signale `resume_session_missing`, s’arrête et ne rejoue jamais la consigne sur un autre fil.

La négociation dispose de 20 secondes, lancement compris. Ce plafond laisse 10 secondes sur les 30 prévues pour la confirmation du démarrage distant. La durée est réduite si le bail natif expire plus tôt, avec deux secondes réservées à l’enregistrement. La reprise ordinaire hors mission conserve son comportement asynchrone.

Le reçu et le statut exposent `session_resumed`. La preuve de démarrage vient de l’instance de l’enfant. Sans preuve, la valeur reste inconnue. Un échec avant remise interdit un départ sans mémoire sauf si le propriétaire a fourni `resume_fallback_context`. Ce texte reste dans la demande privée pour le rejeu. Le wrapper le lit dans un fichier privé à usage unique et l’ajoute à la première consigne du repli après journalisation. Il ne fait partie ni des arguments ni des variables d’environnement.

## Redémarrage et espace de travail

Avant la première connexion, le bail de lancement et le lien de délégation identifient l’enfant. Une relance enregistre la nouvelle instance avant de traiter ses événements. Le refus de reprise est conservé sur la machine d’exécution et retransmis en cas de coupure. Une confirmation authentifiée peut compléter le résultat après sa réception. L’émission initiale est enregistrée avant la remise. Après cet enregistrement, ni le maître ni le worker ne fournissent de nouveau le contexte de repli.

Le rôle de conseiller suit l’agent à l’admission, même en cas de repli. La révocation et l’attribution sont atomiques. Une fois la nouvelle conversation créée, réveiller un ancêtre ne déplace plus ce rôle.

Le projet et le répertoire d’exécution restent ceux de la mission source. Le HEAD courant du projet sert au contrôle du parent. Il peut avoir avancé indépendamment du dossier partagé ou de la branche du worktree. Le nettoyage peut retirer une extraction propre. Un marqueur privé dans le répertoire Git commun protège la branche pendant 90 jours. La reprise rétablit l’extraction au même chemin sur la branche existante, sans forcer une branche occupée.

## Conséquences

L’entretien conserve les identifiants 90 jours et protège ceux des missions vivantes ainsi que leurs sources. Les tâches référençables bénéficient de cette fenêtre sous réserve du plafond global de rétention. La disponibilité de l’historique dépend aussi du moteur. La nouvelle tâche a ses propres reçus, son budget et ses contrôles de permission. Les règles de garde, de sous-délégation et de continuation restent identiques.
