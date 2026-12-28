# Conserver la version de l’attribution d’une fonction

Statut proposé, en qualification locale le 28 décembre 2026.

## Contexte

Un responsable peut perdre une fonction puis la retrouver avant le démarrage d’une demande. Le nom, le titulaire et les droits observés en fin d’attente peuvent alors être identiques à ceux du départ. Le seul contrôle de ces valeurs ne détecte pas le retrait intervenu entre-temps.

## Décision

Le registre conserve une révision par personne et par fonction. Une modification du périmètre, de la désignation ou de la qualité de titulaire, ou la suppression du lien augmente la révision dans la transaction de modification. Une correction de libellé seule conserve la révision. La suppression du lien laisse la révision en place pour empêcher sa réutilisation.

La sélection lit les droits et la révision ensemble. Le reçu de réservation conserve cette révision. Le service la compare à la reprise, avant la transmission et sous le verrou du dernier contrôle de démarrage. Un écart suspend le départ de cette demande. Le reçu initial reste consultable. Le service ne transfère aucun contenu à un successeur.

## Compatibilité et limites

Une demande antérieure sans révision est recevable uniquement si le lien existe encore, que les contrôles historiques passent et que la révision est toujours à zéro. Les changements antérieurs à la création du registre ne peuvent pas être reconstitués. Une ancienne version du moteur ignore le nouveau contrôle. Vérifier les demandes en attente avant tout retour à une telle version.

Cette protection concerne les demandes en attente. Elle n’arrête aucun travail commencé. Elle ne décide pas des règles de distribution aux groupes ni de la suppléance.
