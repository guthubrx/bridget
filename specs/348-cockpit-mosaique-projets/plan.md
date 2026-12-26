# Plan de travail

Le point de départ est la version intégrée précédemment. Les essais de référence utilisent la même base de démonstration. La version vise les deux Mac, le service Web et le téléphone. Elle réutilise le service du poste. Aucune commande ne traverse un second poste.

1. Tester les refus et les transitions avant le raccord. Garder la navigation par lignes et son mécanisme de mise à jour ciblée. Afficher les informations de base immédiatement. Résoudre les états de livraison de façon asynchrone par dossier, en bornant la concurrence et en rejetant une réponse tardive. Aucun chargement de centaines de dépôts à l'ouverture.
2. Ajouter un réglage de marque dans le stockage du poste. Valider le propriétaire et la révision à chaque changement. Réduire une image à une miniature de 96 px maximum. Enregistrer seulement du contenu inerte validé. Réutiliser la hiérarchie et la modale des paramètres. Conserver le formulaire de dossier pour les droits, la voix et les liaisons. Une vue distante n'obtient aucun droit d'administration local.
3. Décrire la mosaïque par un arbre binaire de séparations et des feuilles à onglets. Les références combinent poste et fil. Une seule zone emploie le compositeur complet et son enregistrement avec contrôle de version. Les autres sont des projections en lecture sans acquittement, actualisées par le flux partagé. Quand une projection devient active, sauvegarder, vérifier la cible et remplacer le contenu. Aucun changement de cible sur échec. Conserver les sélections et les positions par référence. Ne pas dupliquer de fenêtre de l'application.
4. Mettre à jour les zones sur les événements du poste concerné, mutualiser les abonnements autorisés. Réserver les acquittements au fil visible. Réutiliser la file vocale par appareil et le suivi des enfants. L'extension de dictée est une fonction locale de confiance avec une session annulable.
5. Contrôler les scénarios réels et dégradés, la fermeture, les droits et la reprise. Vérifier les modules privés locaux, les tests, le rendu des quatre bandes et les preuves, puis la publication par Iris, la version chargée et la lecture entre postes.

## Constitution
Conserver les profils et les formats précédents. Évolutions additives, sans publication des paquets privés. Le mode à un seul fil garde ses gestes et ne dépend d'aucune liaison externe.

## Conditions de bascule

Conserver le contexte d'exécution par document et la navigation native protégée entre deux postes. Les tuiles non actives sont des projections en lecture, identifiées avec le poste et le fil. Chaque activation vers un autre poste revalide la cible, force l'enregistrement, conserve la disposition et reprend le document sur ce poste. Choix de sûreté tant qu'une commande tardive pourrait réutiliser un contexte mutable. Sans changement de poste, aucun rechargement de fenêtre. La destination attendue voyage dans la requête critique jusqu'au dernier service. Aucune commande ne part à l'ouverture.

Le flux de chaque appareil utilise la connexion déjà authentifiée du portail vers les seuls pairs déclarés. Le service d'origine ajoute l'identifiant du poste source. Une révocation arrête tous les abonnements. Chaque réponse porte la génération de sa zone. La lecture visuelle se limite aux alertes déjà présentes dans la fenêtre consultée du fil actif. L'écoute volontaire est distincte. La parole en cours garde une seule sortie. La dictée est une extension locale de confiance.

Réutiliser la confirmation et la file de brouillons avec verrou de version. Réconcilier une confirmation perdue par relecture à identité et contenu exacts. Pendant une pièce jointe, interdire la bascule. Permettre de garder le texte local en cas de coupure, sans renvoi. Présenter les publications du dépôt et de la branche vérifiés, préciser l'origine et l'âge. Ne jamais hériter d'une ancienne préférence locale après retrait explicite de la marque.
