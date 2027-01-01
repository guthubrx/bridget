# Effets par parcours

| Parcours | Traitement | Vérification |
| --- | --- | --- |
| Perte de liaison et déconnexion demandée | Réinscription, mise à jour des sondes, journal technique seul | Perte réelle du service de test et remise suivante |
| Terminal interactif | Consigne de réponse explicite, délimiteurs conservés | Deux fournisseurs simulés, aucun collage parasite |
| Session gérée | Rappel du retour automatique | Rejeu du même message dans les deux modes |
| Envoi entre projets | Vérification du motif et avertissements inchangés | Comparaison du corps et des données de remise |
| Ancien service ou version inconnue | Règle locale de secours | Test de compatibilité |
| Demande suivie, humaine ou déléguée | Contrat actuel | Tests de non-régression |

Les règles reçues du client sont effacées avant le calcul des doublons et de nouveau remplacées à la remise. Aucun fichier persistant ni compteur supplémentaire. Le volume de règles est borné par message, sans accumulation en session. Les anciens programmes de terminal nécessitent une première reprise au repos. Une mise à jour du texte ne remplace pas leur code.
