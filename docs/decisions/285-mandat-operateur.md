# Autorisation directe des clients de commande

Statut retenu. La commande de contrôle humain peut lier un mandat à un seul client de commande et à son projet vérifié. Chaque émission ou remplacement a un identifiant neuf. Seul le service produit cette preuve. Elle reste distincte des observations d'une session de modèle et n'autorise un accès complet au poste que par la décision décrite plus bas.

Un ancien client ne demande pas le mandat par inadvertance. Un ancien serveur ne reconnaît pas la nouvelle trame. Une version antérieure ne doit pas reprendre des missions émises avec de nouveaux types de preuve tant qu'elles sont vivantes. Une révocation arrête les admissions et les nouvelles remises. Elle ne réécrit pas les reçus et ne retire pas des effets déjà produits.

## Durée et décision concurrente

Le mandat dure jusqu'à son remplacement ou son retrait. Un nouvel octroi humain peut lever le retrait stable de l'agent. Les missions qui citaient la décision précédente ne récupèrent jamais son autorité. Une instance différente doit recevoir un autre mandat. La même instance retrouve ses droits en se reconnectant au même projet sur le même poste. La vérification avant remise conserve le délai de rattachement du parent. Après ce délai, une indisponibilité persistante bloque la remise. Un reçu déjà admis conserve son suivi.

L'hôte demandé doit correspondre à la présence primaire. Lorsque le projet est distant, le service demande la preuve au poste concerné, en dehors du verrou principal. Il relit ensuite l'identité et la décision courante. Une révocation ou une nouvelle demande pendant cette lecture rend la réponse tardive inapplicable.

## Compatibilité et retour

Toute image de retour doit annoncer et appliquer `delegation.operator_grant.v1`. Une version qui comprend seulement le JSON ne suffit pas. Contrôler `bridget formats policy --json` et le rapport de l'image avec la procédure native avant toute bascule. En l'absence d'une image compatible, le pointeur de retour reste vide. Préserver la sauvegarde, les mandats et les reçus. Corriger vers l'avant ou construire une image de secours compatible. Ne jamais effacer les contrôles ni restaurer une ancienne base pour forcer le retour.

## Accès complet d'un poste (24 décembre 2026)

Décision de l'utilisateur. Les agents lancés depuis Bridget Desktop doivent travailler comme ceux d'un agent de modèle en accès complet. Le mandat borné au projet ne le permettait pas : il refusait à Claude, Antigravity et Cursor toute modification.

`bridget desktop-access full` donne cet accès à tous les projets que Bridget Desktop ouvre sur ce poste, y compris les futurs. `bridget desktop-access off` le retire. La commande exige un terminal interactif et le rôle de contrôle humain. Bridget Desktop, un agent ou un fil ne peut pas l'émettre.

Le service écrit alors un mandat par projet, quand Bridget Desktop annonce ce projet. Il a la politique exacte `access: full` et suit les contrôles ordinaires : identité du client, projet reconnu, vérification avant remise et retrait. Une simple lecture n'écrit jamais de mandat. Une mission demandée en lecture reste en lecture.

Une décision prise pour un seul client l'emporte toujours : son retrait ou son droit limité n'est ni remplacé ni élargi par l'accès du poste, même sous une autre instance. Un client absent peut être retiré.

Le nom du poste est déclaré par le client. Il ne prouve rien. Le service demande donc au poste annoncé de retrouver la clé privée remise à ce client lors de son enregistrement. La commande dépose de même une clé, le temps de la décision. Seule une empreinte circule. Une autre machine de la flotte ne peut ni prendre cette décision à la place du poste, ni en profiter.

Un travail déjà commencé continue quand Bridget Desktop est fermé ou quand le service redémarre. Seul un retrait l'arrête, y compris pendant une pause ou une attente de quota.

Un dossier sans Git est reconnu par son chemin réel, pour un client de commande seulement.

Conséquence assumée : tout programme du même compte, sur ce poste, qui utilise la liaison de Bridget Desktop peut lancer un agent avec cet accès. Un tel programme possède déjà les droits de ce compte. Sans cette décision humaine, rien ne change pour les autres utilisateurs.

Une version antérieure ne connaît pas cette politique. Elle refuse ces mandats au lieu de les élargir. Elle ne connaît pas non plus `off` : avant un retour volontaire à une version antérieure, terminer les travaux lancés depuis Bridget Desktop, puis retirer l'accès. Sinon il redevient actif avec la version suivante, et l'ancienne version peut refuser de démarrer avec un tel travail en cours sur sa machine.
