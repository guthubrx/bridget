# 290. Garder les secrets hors du texte des échanges

Décision retenue pour le Bureau, le 26 décembre 2026.

## Problème

Une valeur dans un brouillon se retrouve déjà dans la sauvegarde et peut être relue par un autre appareil. La retirer au dernier moment du texte envoyé ne suffit pas. Le portail relaie les appels de plusieurs postes. Un droit d'accès à un fil ne vaut pas droit d'accès aux entrées.

## Décision

Le lecteur officiel reste ouvert sur le Mac propriétaire. Le choix du fichier se fait par la fenêtre système du Mac. Le Bureau traite le déverrouillage, l'enregistrement volontaire et l'exécution comme des opérations distinctes. Un chemin ou une commande venant de l'agent ne peut pas désigner une opération. Les identifiants sont temporaires. Une référence dans une conversation ne permet aucune lecture.

La fenêtre du propriétaire confirme l'association à une fenêtre distante avec une empreinte commune, puis chaque usage demandé à distance. Le poste exécutant n'accepte que le Mac désigné. Les postes de présentation n'acquièrent aucun droit de lecture. Les échanges utilisent les certificats installés et les primitives de chiffrement des bibliothèques standard. L'adresse du service externe et le poste sont vérifiés avant utilisation. Même en cas de perte du résultat, la confirmation ne peut pas être réutilisée.

## Conséquences

Aucune écriture de valeur en clair par le Bureau. La base du gestionnaire de mots de passe reste chiffrée, même lors d'un ajout. Un changement simultané ferme la session. Le système d'exploitation, le code qui sert la page, les appareils autorisés et le programme choisi doivent être fiables. Une connexion par un site compromis n'est pas couverte.

Le mode Diffusion couvre le Bureau. Il interdit les validations qui exigent un contrôle visuel des destinations. Il ne masque pas les fenêtres du système, le presse-papiers ou les pages ouvertes dans d'autres applications.
