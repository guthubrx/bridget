# Vérification croisée du plan et des tâches

État du 31 décembre 2026. Relecture locale, sans contre-revue indépendante. L’annuaire n’a pas donné de correspondant joignable depuis cette session. La branche de travail de 369 et ses tests ont été consultés directement.

| Objection | Décision vérifiable |
|---|---|
| Les requêtes HTTP baissent mais le canal permanent peut transporter tout le journal. | R1, R6, R7 et T003 mesurent les appels logiques et les deux liaisons, maintien du lien séparé. |
| Le relais peut télécharger l’original avant de fabriquer une miniature. | R2 à R4 et T010 à T012 vérifient la taille au départ même si le pair est ancien. |
| La réduction des ressources initiales peut cacher des dépendances communes chargées immédiatement. | R1 compte les imports réellement chargés en plus de la taille du cœur. |
| Les unités des curseurs existants et les octets transmis diffèrent. | R5 et R9 distinguent découpage, mesure UTF-8 et positions. T008 et T015 vérifient les limites. |
| Une commande visible dans un terminal privé n’est pas automatiquement publiable. | FR-05, T004, T005 et T007 exigent une preuve par client et un repli explicite sans accès brut. |
| Une purge peut contredire une promesse de reprise intégrale. | SC-01 et R8 portent sur les données encore présentes et autorisées. Les autres sont signalées sans réimportation. |

La vérification de cohérence relie les 12 exigences, les six critères de réussite et les dix scénarios de réseau aux tâches. Les références de fichiers et les liens internes ont été contrôlés. Les essais de départ ne remplacent ni les mesures comparatives du candidat ni la lecture du résultat sur les postes.
