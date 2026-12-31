# Une session, deux vues

François peut fermer la fenêtre du terminal pendant un tour et continuer dans le Bureau. La fin de la fenêtre ne retire ni la présence ni le tour. Le Bureau garde le même destinataire et le même journal. Revenir avec la commande de reprise rejoint ce fil sans le recréer ni répéter un message. La sortie explicite de la session reste possible.

Aucune autorisation ne peut être donnée automatiquement. Ne pas déplacer à chaud les sessions ouvertes avec une version antérieure. La continuité couvre la fermeture de fenêtre, sur le poste allumé.

## Utilisation

Le lancement habituel `bridget codex` conserve le fil quand on ferme la fenêtre. La commande `bridget codex resume` permet de choisir la conversation. La ligne de reprise avec son identifiant exact est également fournie au démarrage. La sortie explicite par `/quit` arrête le service de cette conversation. Pour une ancienne session, terminer le tour puis la reprendre une fois avec le nouveau lanceur.

## Vérification

Sur le Mac, le terminal de test disparaît pendant que le fournisseur local retient la première réponse. La liaison installée du Bureau remet un second message. Les deux tours se terminent dans l’ordre avant la réouverture. Le terminal retrouve le même fil et ses messages sans troisième tour. La sortie explicite retire la socket.
