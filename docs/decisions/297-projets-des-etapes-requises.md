# Vérifier les projets avant le départ des étapes indépendantes

## Contexte

Un projet peut avoir plusieurs dossiers de travail. Un même commit sur deux postes ne prouve ni le rattachement au projet ni l'autorisation de travailler depuis le dossier du parent. Une première étape locale peut donc démarrer avant le refus prévisible d'une autre étape obligatoire.

## Décision

Le maître recherche d'abord un reçu pour la même clé et la même demande. Pour un nouveau groupe, il vérifie les étapes dans l'ordre des dépendances avant de réserver une seule racine. Il contrôle le dossier autorisé du parent, le poste d'origine attesté, la cible imposée et la correspondance du projet. Le vérificateur suit le producteur lorsque son placement l'impose. La préparation automatique reste réservée aux demandes qui y ont droit.

Un secours et ses descendants peuvent ne jamais être nécessaires. On contrôle leur forme et leurs autorisations au stade applicable sans exiger la disponibilité immédiate d'un poste de secours. Les contrôles de lancement restent obligatoires.

## Conséquences

Un refus nomme l'étape et la vérification à faire, sans publier la consigne ni un chemin privé. Le contrôle sous verrou ne consulte ni disque ni réseau externe. Il ne garantit pas la disponibilité future du poste ou du commit. Un échec après admission impose de rapprocher les reçus de chaque élément avant toute reprise.

## Statut

En vérification sur données fictives.
