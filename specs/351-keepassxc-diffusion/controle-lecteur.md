# Diagnostic du lecteur

Un premier essai a montré que l'ouverture d'un chemin avec un descripteur contrôlé exige la fonction d'ouverture du système. La préparation du témoin a ensuite donné une liste vide, car les commandes et le mot de passe étaient groupés à l'entrée de la session interactive. Les commandes de préparation sont désormais indépendantes.

La vérification de bout en bout a révélé une autre différence. La bibliothèque d'édition de ligne raccourcissait l'écho dès que l'invite et la commande dépassaient la largeur de terminal. Observation reproduite avec un nom long aléatoire sur une base jetable. Le lecteur impose maintenant une largeur supérieure à toute commande autorisée. Une sortie différente reste un refus. Seuls les contrôles synthétiques servent à ce diagnostic.
