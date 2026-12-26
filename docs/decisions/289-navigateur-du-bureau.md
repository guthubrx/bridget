# Navigateur du Bureau

**Décision adoptée.** Un projet doit pouvoir être testé depuis un autre appareil. Copier l'adresse d'un serveur sur la boucle locale ne suffit pas à autoriser une connexion. Le serveur d'un projet peut disparaître et son port être repris par une autre application.

Nous utilisons les connexions authentifiées entre postes. Le mode direct vérifie le processus, sa date de création, son dossier, son écoute et sa connexion, puis délègue le rendu à un cadre d'origine opaque avec un canal dédié. Le mode partagé démarre un navigateur isolé sur le poste, avec une seule destination locale vérifiée ou un accès HTTPS public filtré. Il conserve la main dans le service émetteur. Le site et l'agent ne reçoivent ni le canal de contrôle du navigateur ni l'identité du portail. Les gestes sont numérotés et ne sont jamais rejoués.

Le service d'une machine de calcul peut exposer ses seules applications aux postes admis. Cette association est asymétrique. Elle ne donne aucun accès aux conversations ou aux droits de gestion des autres postes. Un agent de ce poste peut contrôler une page confiée localement. Un poste complet peut aussi relayer la commande de son agent au poste de la page. Les dispositions partagées restent attachées au poste de travail et excluent les données de navigation.

Le chargement initial vérifie plusieurs fois l'identité du processus. Le rendu direct privilégie ensuite la fluidité sur l'appareil. Les services non reconnus, les destinations réseau privées saisies à la main et les composants nécessitant des droits natifs restent hors périmètre. Une ancienne disposition locale peut être ouverte et enregistrée sur le poste pour la retrouver ailleurs.
