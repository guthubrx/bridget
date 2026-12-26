# Garder le Bureau disponible pendant l’entretien

Le contrôle de la liste des agents a dépassé le délai du client après une mise à jour. Le poste du portail a enregistré douze secondes pour cette lecture. Pendant le même intervalle, des contrôles de connexion ont expiré. Sur le poste des conversations, le premier entretien démarre au bout de 25 secondes. La durée tracée s’arrêtait avant le calcul des bornes de l’historique.

**Résultat attendu.** Une consultation, une saisie et une demande de transfert doivent pouvoir passer entre deux tranches. Sur un historique dense, rechercher les deux bornes sans parcourir un index. Sur un témoin en lecture seule, viser moins de 250 millisecondes d’occupation continue par la lecture. Vérifier séparément le service réel depuis le portail. Une mesure locale ne garantit pas la vitesse du disque ou du réseau.

Le Bureau garde un seul écrivain, les transactions durables, les limites de conservation et les exclusions. Aucun nouveau droit de lecture ou d’envoi. Un travail qui vient de démarrer et un fil dont le poste n’est plus responsable doivent être protégés. Ne conserver ni texte, ni nom de projet, ni clé dans la mesure.

## Vérifications

- Bornes exactes sur une base vide, trouée et dense. Lecture encore possible pendant un passage manuel et automatique.
- Même sort des anciens résultats à situation identique. Un contenu partagé reste lisible par toute ligne protégée. Ne jamais retirer les réponses ou les preuves de délégation.
- Revoir le statut entre les tranches. Ne pas continuer avec une règle périmée ou après fermeture. Une interruption ne doit jamais faire sauter les lignes non traitées au redémarrage.
- Vérifier les sauvegardes et les services réellement chargés sur les trois postes. Aucun changement de format ni de schéma.
