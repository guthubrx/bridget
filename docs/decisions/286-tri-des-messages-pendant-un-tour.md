# Tri des messages entre agents pendant un tour occupé

Décision de François du 23 décembre 2026. Elle précise le choix par défaut n° 3 de la spécification 156, pris sans son arbitrage en octobre.

## Contexte

Un message ordinaire attend la fin du tour de son destinataire. Certains tours durent des heures. Mesure du 23 décembre sur 24 heures : 1 704 envois, attente médiane de 6,5 secondes, 235 envois au delà d'une heure, maximum de 21 h 42.

## Décision

1. Un blocage ou une décision entre dans le tour en cours, entre deux outils, sans le couper. L'expéditeur le déclare avec `urgent` et le justifie en une phrase. Bridget ne le devine jamais.
2. Trois urgences par heure au plus d'un agent vers un même agent. Au delà, le message devient ordinaire et le reçu le dit.
3. Un message ordinaire attend la prochaine pause, groupé, quel que soit son âge.
4. Après une heure de tour, si des messages attendent, une seule ligne indique leur nombre et leurs auteurs, puis une fois par heure. Elle ne donne pas leur contenu.

## Ce qui ne change pas

`steer` et `interrupt` restent réservés au parent et à l'humain. Une demande suivie, une sollicitation de fil partagé et une notification attendent. Un enfant en mission n'est pas dérangé par un pair. La pause, le sommeil et les informations silencieuses gardent leur effet. Aucun ancien message n'est renvoyé.

## Portée

Le service central décide à chaque remise et à chaque reprise. Le pont T3 suit la capacité que T3 publie pour le tour en cours (`supportsNonInterruptingSteer`), quel que soit le moteur. Seul `true` autorise la remise, avec un tour actif et aucune question ouverte. Si T3 ne publie pas cette capacité, le pont garde la règle précédente : Claude et Codex reçoivent, les autres attendent. Une question ouverte fait toujours attendre le message. Un pont démarré avant ce changement garde aussi cette règle jusqu'à son redémarrage, soumis à l'accord de François.

La même capacité vaut pour tout message déjà autorisé pendant un tour, comme un réveil programmé ou un message entre parent et enfant. Le guidage explicite (`steer`) ne change pas.

Une urgence entre deux projets suit la même règle : son motif hors projet est déjà exigé à l'envoi. Un parent et son enfant du même projet entrent déjà dans le tour sans la déclarer et ne consomment pas de place.

Après une coupure, si l'expéditeur n'est pas encore revenu, son urgence attend la fin du tour. Le message n'est pas perdu.

Le début du tour est relevé par le service central. Après son redémarrage, l'heure repart de la reconnexion de l'agent.

## Retour

Une version précédente ignore la mention `urgent` et remet le message comme un message ordinaire. Aucun format enregistré ne change.
