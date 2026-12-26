# Diagnostic et décision

Le calcul des deux extrêmes dans le même agrégat provoque une lecture complète de l’index des sorties. Sur le même instantané, deux recherches par la clé primaire dans une seule requête SQL donnent les mêmes bornes, sans parcourir l’index complet. Une lecture séparée de huit mille références de sorties peut également immobiliser le service plusieurs secondes. Une simple correction de l’agrégat laisse le second problème entier.

1. Lire les deux extrêmes par deux recherches dans le même instantané. Vérifier le plan et les valeurs, pas une durée imposée en intégration continue.
2. Conserver l’écrivain unique. Un seul passage peut être actif par base. Signaler une demande manuelle concurrente avant de toucher aux préférences. Fractionner les lectures et écritures. Jamais de suspension avec un curseur ouvert ou une transaction active. Revérifier les critères juste avant d’écrire. Ne pas lancer deux nettoyages quand le service se ferme ou que le propriétaire change.
3. Réserver du temps aux appels et aux temporisateurs. Conserver le seuil de secours du journal et réutiliser sa recopie existante. Couvrir les fins de passage, les tâches intermédiaires et les marqueurs. Conserver l’ancienne position si un passage est interrompu. Les notices déjà publiées sont plus petites que le seuil et peuvent être relues sans nouvelle suppression.
4. Comparer les lectures sur le même instantané fermé, sans écriture. Vérifier ensuite les écritures sur une copie locale temporaire de la seule base, isolée du réseau et des autres données. Mesurer aussi sur un exemple artificiel où des écritures sont permises. Écarter toute extrapolation linéaire du gain lorsque le cache du disque a changé.

## Contre-revue du plan

La lecture indépendante a relevé que la borne en nombre de lignes ne garantit pas un temps maximum. Contrôler à la fois le temps et le volume, laisser une pause aux appels, vérifier les transitions entre tranches, ne pas annoncer un passage terminé s’il est interrompu. Une opération synchrone d’entrée ou de sortie reste indivisible. Le contrôle final doit mesurer une requête du portail pendant le passage automatique.

## Décision après mesure du journal

La [recopie passive de SQLite](https://sqlite.org/c3ref/wal_checkpoint_v2.html) déplace les pages vers le fichier principal. Dans le [mode WAL](https://sqlite.org/wal.html), une lecture peut utiliser le journal pendant cette recopie. Le poste conserve les contrôles de version du moteur, la validation durable et le seuil de secours existants. La lecture lui laisse au plus 50 ms de priorité, puis consulte la base normalement. Ce budget limite uniquement l’attente volontaire. Le temps de lecture sur le disque vient en plus.

L’essai avec des écritures réelles sur un volume chiffré a invalidé les deux premiers délais de l’entretien, 1,5 et 15 secondes. La mesure séparée a montré une recopie passive de 25 secondes avec des consultations réussies en parallèle. L’entretien attend donc cette recopie jusqu’à une minute, sans conserver de transaction. Ensuite, il rend la main sans valider la position du passage interrompu. Il revérifie le propriétaire, le transfert et la durée de conservation avant toute reprise.

Un test avec 251 étapes a révélé un autre défaut. Le premier passage pouvait annoncer le stockage propre alors qu’il s’arrêtait à 250. L’affichage donne le bilan du passage, annonce la suite et distingue un transfert qui a interrompu le traitement.
