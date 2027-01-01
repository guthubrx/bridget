# Continuité des missions, 1er janvier 2027

État In Progress. Demande de François. Dépendances 366, 367, 370 (terminal), 371, 374, 375, 376, 377, 378 et 379.

## Besoin et cadrage

« Que le Bureau et un terminal iTerm ne soient que deux fenêtres sur l’agent », « ne passer que les références des images », « c’est un hand off », « on fait tout ». François veut retrouver immédiatement le même travail, laisser les agents avancer la nuit et obtenir une réponse même quand un correspondant est occupé.

Faire d’iTerm et du Bureau deux vues du même agent. Après une coupure, reprendre uniquement le travail restant, avec un seul transfert de contexte si la session change. Pour les images, transmettre une référence vérifiable et permettre l’accès à l’original, avec ou sans Kairn. Cartae coordonne les affectations. Le reçu indique ce qui a été accepté ou terminé. Le graphe indique quelles étapes dépendent de ce résultat.

## Histoires et critères

- US1 P1. En fermant ou rouvrant une fenêtre, je retrouve le fil et son activité sans doublon. FR01. Une ouverture concurrente rejoint la même session, une fermeture volontaire reste respectée. FR02. Afficher la vue récente autorisée puis uniquement les nouveautés. Ne jamais montrer un cache révoqué. Les anciens échanges restent consultables.
- US2 P1. Après une coupure de Cartae ou d’un poste, je retrouve les travaux acquis. FR03. Le reçu et le graphe distinguent une étape terminée, vivante, certainement absente ou incertaine. Ne jamais répéter une action sensible incertaine. FR04. Reprendre les étapes interrompues admissibles et leurs dépendances, y compris si la coupure survient pendant une reprise. Un arrêt explicite interdit la relance de l’ancien tour. Un message suivant reste indépendant.
- US3 P1. La nuit, la mission continue avec les comptes et les postes autorisés. FR05. À quota épuisé chercher un autre compte du même fournisseur avant un autre fournisseur compatible. Sans capacité immédiate, reprendre à la date fiable de renouvellement, sauf annulation. FR06. Cartae ne réaffecte une étape à un poste compatible que si la première exécution est exclue et les pièces accessibles. FR07. Passer objectif, décisions, résultats, pièces et suites une seule fois au remplaçant. Aucun rappel de cette mémoire dans les tours ordinaires.
- US4 P1. Je règle la durée acceptable sans réponse à une sollicitation. FR08. Réglage désactivable, délais de 10 à 50 minutes. Informer puis solliciter l’agent occupé sur une demande avec réponse attendue. Une information simple, une réponse déjà reçue, un arrêt ou une autorisation à donner ne déclenchent rien. FR09. À défaut de réponse, interrompre seulement au point sûr, rappeler le contact en attente et reprendre le travail précédent. Conserver un motif vérifiable en cas de blocage. Éviter les boucles et les doubles envois.
- US5 P1. Le destinataire reçoit une référence légère exploitable sans Kairn. FR10. Garder une version autorisée de l’original, mutualiser les doublons dans le projet et accepter une référence Kairn existante sans synchronisation imposée. FR11. Distinguer visuellement aperçu et original. Toute analyse détaillée accède à l’original vérifié ou signale son absence. Aucun agrandissement artificiel, aucune réécriture du journal privé du fournisseur.
- US6 P1. Je vois si l’agent travaille, se reconnecte, attend un quota, une réponse ou un contrôle. FR12. Éprouver les interruptions successives sur les trois moteurs, deux postes et deux vues, en conservant les preuves et les droits.

Cibles à mesurer séparément sur jeu contrôlé, avec médiane et 95e centile. Affichage local autorisé en moins de 200 ms, raccordement local à chaud en moins de 1 s, décision de reprise en moins de 2 s après retour du serveur. Aucun original volumineux avant ouverture, aucun départ en double ou après arrêt volontaire. La réussite exige aussi le résultat final de chaque mission admissible, au-delà de sa prise en charge.
