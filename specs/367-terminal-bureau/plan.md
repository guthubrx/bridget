# Plan et contraintes

1. Étendre le répertoire du poste et la commande agent. Vérifier de nouveau identité, poste et projet à la validation. Ne déplacer que le contact vide sans travail. Réutiliser la transaction du magasin et les liaisons existantes.
2. Étendre le lecteur de contact et ses curseurs. Conserver la priorité à la mission. Pour un terminal local non attribué, vérifier l'instance active et son dossier avant et après lecture. La liste ne donne aucun droit. Afficher les textes humains et les réponses en suivant le journal.
3. Étendre la navigation et la fenêtre de projet. Proposer le rattachement avant la création, conserver les réglages existants et utiliser les icônes du Bureau.
4. Tester une session sans projet, une identité changeante, le fil et son actualisation sur deux postes isolés. Vérifier le paquet activé. Aucun changement de service central, de schéma partagé ni de dépendance.
5. Corréler le début de tour et les événements au reçu courant, puis présenter le même état dans chaque vue.

## Analyse et convergence

La comparaison de la demande, des quatre parcours, des contrats et des tests a précisé le cas des fiches non vides. Le déplacement se limite à une fiche vide et isolée. Aucun transfert de travail entre dossiers. La demande additionnelle sur le temps du tour complète la lecture, sans redémarrage automatique.

| Parcours | Mise en oeuvre dans le Bureau | Contrôle |
|---|---|---|
| US1 | main/bridge.mjs:719, main/store.mjs:771 et main/service.mjs:478 | test/bridge.test.mjs:1572, deux rattachements et refus après ajout d'un message |
| US2 | main/contact-history.mjs:53 et 153, renderer/contact-history.mjs:66 | test/contact-history.test.mjs:132 et lecture paginée sur un terminal local |
| US3 | renderer/navigation.mjs:439, 446, 476 et 1173 | Parcours Web isolé sur deux postes avec choix de création puis retour à la session |
| US4 | main/bridge.mjs:1300, main/store.mjs:1207, renderer/message-state.mjs:15 et renderer/conversation.mjs:220 | test/bridge.test.mjs:1600 et test/message-state.test.mjs:43, même composant dans les tuiles |

Les contrôles de périmètre et de lecture ne remplacent pas un diagnostic du transport si une demande n'arrive jamais à la session. Le suivi du Bureau ne la réémet pas.
