# Voir une application en cours de travail et reprendre la main

Depuis un fil ouvert sur un autre ordinateur, je veux essayer l'application que l'agent vient de lancer, suivre ce qu'il teste et reprendre la page pour me connecter. Je veux pouvoir lui montrer l'erreur constatée sans ressaisir le diagnostic, recopier un mot de passe ou préparer une liaison réseau.

## Parcours vérifiables

1. Le bouton Navigateur de la conversation ouvre une zone. Un serveur de développement éligible apparaît avec son vrai poste et son port. Un lien local dans une réponse peut mener au même résultat. Aucun balayage des ports. Un service arrêté, un port repris ou une machine absente ne mène jamais silencieusement ailleurs.
2. En direct, la page s'exécute sur l'appareil en cours. Les ressources, les requêtes HTTP et la connexion WebSocket du projet transitent par les postes associés. La cadence visée est celle du rafraîchissement local à 60 images par seconde. La vérifier sur une animation réelle et distinguer le chargement du débit de rendu.
3. En mode partagé, un vrai navigateur sur le poste choisi garde la page et la session. Je vois la page, peux bouger la souris, cliquer, faire défiler, taper et reprendre ou rendre la main à l'agent. Un seul acteur à la fois. Une action en attente n'est jamais rejouée après une coupure ou un changement de contrôle. Les commandes de l'agent s'arrêtent avant une saisie privée.
4. Capturer une zone ou ajouter l'erreur choisie au brouillon du bon agent demande un geste. Pas d'envoi implicite. En cas de brouillon occupé ou d'autre destinataire, signaler le refus et permettre une copie. Les paramètres sensibles et les secrets sont retirés des diagnostics.
5. Le navigateur se place comme un autre document de la mosaïque, avec onglets et adaptation au téléphone. Retrouver les dispositions nommées d'un même projet ou libellé du poste depuis les appareils associés. La restauration n'ouvre ni tunnel, ni connexion à un site, ni droit de pilotage.

## Frontières

Le poste responsable ne sert qu'une application locale admissible du propriétaire. La page n'a aucun accès au profil de navigation personnel, au cookie du Bureau, aux commandes natives ni à la messagerie. Un hôte de calcul dédié peut présenter ses applications sans devenir une autre porte d'entrée aux conversations. Les sessions ne sont ni des points d'accès publics, ni des relais Internet génériques, ni des ports de débogage à distance exposés.
