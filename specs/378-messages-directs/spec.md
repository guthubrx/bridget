# Échanges directs entre agents

Réduire le coût de lecture des messages ordinaires sous le témoin de 49,7 jetons ajoutés en moyenne sur le même corpus de 24 heures. Viser moins de 40 jetons. Chaque agent distingue un autre agent de François, agit si demandé et évite les accusés inutiles. Le texte, les droits et les reçus restent intacts. Conserver intégralement les demandes suivies, réponses, délégations et échanges hors projet. Ne réveiller personne pour mesurer.

## Rejeu et limites

Sur 124 remises du 31 décembre au 1er janvier autour de 11 h 49 (Paris), le corps seul représente 91 574 jetons avec o200k_base. Le format précédent en demandait 103 163 avec le corps, le nouveau 96 452 et le témoin 97 734. Les 118 messages simples bénéficient du changement. Les six autres gardent leur contexte. Les instructions de connexion, les anciens processus, le coût des réponses et les autres fournisseurs sortent de cette mesure. Aucun envoi réel, aucune inférence.

Pour mesurer les temps, exécuter le relevé SQL en lecture seule avec les paramètres Unix @debut inclus et @fin exclu. La sélection porte sur la date d'émission. Elle diffère du rejeu filtré par date de reçu. Les horloges ont une précision d'une seconde. Une fin par délai dépassé reste séparée d'une réponse. Une remise incertaine peut coexister avec une réponse prouvée.
