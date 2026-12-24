# Conseillers de l'utilisateur

Statut retenu le 24 décembre 2026.

## Contexte

Seul le parent d'un agent pouvait le guider en plein travail ou l'arrêter. L'utilisateur veut confier ce droit à des agents de confiance, sans leur donner ses autres pouvoirs.

## Décision

Un registre côté service associe un agent à une portée, son projet ou tous les agents. Seule une personne au terminal de contrôle l'écrit, avec la même preuve que pour un mandat. Le rôle est relu à chaque action.

Le conseiller garde son identité d'agent. Il n'est jamais assimilé à l'utilisateur et son message n'est pas marqué comme humain. La remise ajoute à son nom « conseiller de l'utilisateur ». Le journal de guidage conserve l'auteur de chaque arrêt.

La portée « projet » vise le projet de l'agent au moment de la nomination. Le conseiller et l'agent visé doivent y travailler. Un projet inconnu, différent ou contradictoire ne donne aucun droit. Un conseiller qui change de dossier n'emporte pas son rôle.

Le rôle suit l'identifiant permanent de l'agent, donc aussi ses redémarrages. Bridget ne donne jamais cet identifiant à un autre agent. Quand un agent endormi reprend sa conversation, il reçoit un nouvel identifiant : le rôle y est déplacé, sans rester sur l'ancien (voir la décision 288).

Seul Bridget écrit « l'utilisateur » ou « conseiller de l'utilisateur » dans un nom affiché. Un agent qui choisit ce nom est montré par son identifiant.

## Limites conservées

- Un sous-agent du conseiller n'hérite pas du rôle.
- La pause générale et la fréquence maximale des interruptions s'appliquent.
- `interrupt` reste refusé sur une mission. L'arrêt passe par `bridget_task_cancel`, avec les mêmes limites de fréquence. Il conserve le parent d'origine et l'espace de travail. Le conseiller ne reçoit ni résultat, ni dossier, et ne peut rien changer à une mission déjà finie.
- Un conseiller peut arrêter un agent lancé par l'utilisateur, y compris un autre conseiller. C'est l'usage demandé.
- Un message ordinaire du conseiller attend la pause du destinataire. Seul un guidage demandé entre dans le tour.
- Le sous-agent d'un autre agent ne peut pas recevoir le rôle.

## Conséquences

Une version antérieure ignore le registre : un retour en arrière suspend le rôle sans le perdre. Comme pour les autres décisions humaines, un programme hostile lancé sous le même compte reste hors de la protection.
