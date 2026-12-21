# Autorisation directe des clients de commande

Statut retenu. La commande de contrôle humain peut lier un mandat à un seul client de commande et à son projet vérifié. Chaque émission ou remplacement a un identifiant neuf. Seul le service produit cette preuve. Elle reste distincte des observations d'une session de modèle et n'autorise jamais un accès complet au poste.

Un ancien client ne demande pas le mandat par inadvertance. Un ancien serveur ne reconnaît pas la nouvelle trame. Une version antérieure ne doit pas reprendre des missions émises avec de nouveaux types de preuve tant qu'elles sont vivantes. Une révocation arrête les admissions et les nouvelles remises. Elle ne réécrit pas les reçus et ne retire pas des effets déjà produits.

## Durée et décision concurrente

Le mandat dure jusqu'à son remplacement ou son retrait. Un nouvel octroi humain peut lever le retrait stable de l'agent. Les missions qui citaient la décision précédente ne récupèrent jamais son autorité. Une instance différente doit recevoir un autre mandat. La même instance retrouve ses droits en se reconnectant au même projet sur le même poste. La vérification avant remise conserve le délai de rattachement du parent. Après ce délai, une indisponibilité persistante bloque la remise. Un reçu déjà admis conserve son suivi.

L'hôte demandé doit correspondre à la présence primaire. Lorsque le projet est distant, le service demande la preuve au poste concerné, en dehors du verrou principal. Il relit ensuite l'identité et la décision courante. Une révocation ou une nouvelle demande pendant cette lecture rend la réponse tardive inapplicable.

## Compatibilité et retour

Toute image de retour doit annoncer et appliquer `delegation.operator_grant.v1`. Une version qui comprend seulement le JSON ne suffit pas. Contrôler `bridget formats policy --json` et le rapport de l'image avec la procédure native avant toute bascule. En l'absence d'une image compatible, le pointeur de retour reste vide. Préserver la sauvegarde, les mandats et les reçus. Corriger vers l'avant ou construire une image de secours compatible. Ne jamais effacer les contrôles ni restaurer une ancienne base pour forcer le retour.
