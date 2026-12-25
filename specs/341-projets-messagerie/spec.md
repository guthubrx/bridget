# Projets de messagerie

Un projet de messagerie rassemble des agents d'une même activité. Le dépôt de travail et les permissions d'accès à ses fichiers restent propres à chaque agent.

- Le Bureau rattache par défaut les agents liés à T3 au projet de leur groupe. L'import couvre aussi les agents déjà présents. Un sous-groupe appartient au projet de son groupe racine vérifié. Un groupe ambigu conserve le périmètre antérieur.
- La fiche d'un agent affiche le projet effectif. Un répertoire peut fournir le projet par défaut d'un agent sans groupe vérifié.
- Le serveur et le Bureau reconnaissent un message de l'utilisateur dans son fil importé et rattaché à un projet vérifié, sans motif. Un changement effectif de destinataire ou de périmètre maintient la vérification.
- Le Bureau préserve le brouillon lors d'un refus avant remise. Les messages en attente gardent leur identifiant à la reconnexion. Un reçu déjà enregistré prime sur une nouvelle évaluation.

## Recette

Le pilote D3D et les autres agents des groupes Twinz partagent un projet même si leurs dépôts diffèrent. Comparer un message interne en ligne, le même parcours après une coupure, un message vers un autre projet et un changement de groupe avant remise. Le test doit démontrer une seule remise par identifiant et des permissions Git identiques avant et après.
