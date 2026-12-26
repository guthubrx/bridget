# Contrôles de l’entretien du Bureau

## Trois lectures indépendantes

Les relectures ont porté sur le plan, les extraits de code concernés, puis les corrections. Les essais suivants ont été exécutés séparément.

- Une limite en lignes ne protège pas de la lenteur d’un disque. Les écritures portent sur huit étapes au plus par transaction et visent 256 Kio avant de céder la main. Une seule sortie peut être plus volumineuse. Après quatre opérations ou environ 8 ms de travail, le service donne la main aux autres appels. Aucun verrou d’écriture ne traverse cette pause.
- Un ancien client peut omettre la durée ou laisser la valeur indéfinie. Le Bureau conserve alors le choix précédent. Une durée explicite hors des choix proposés est refusée avant modification. Les essais conservent notamment les trente jours demandés.
- Les passages sur plusieurs pages récentes, les trous, les identifiants réutilisés et une ancienne position sont couverts. Quand un bloc historique est en cours, une page des dernières importations reste examinée si leur nombre dépasse le budget. Une étape en attente peut retarder le retrait de sa sortie, qui doit être préservée.
- Une mission ou un tour en cours bloque le retrait. Le propriétaire du fil et l’état du travail sont relus à chaque tranche. Un transfert, un changement de règle et une fermeture interrompent le passage. Le redémarrage après une écriture validée mais avant le bilan relit la zone en cours.
- Les traces de délégation, le récit et les visuels restent protégés. Les marqueurs locaux sont relus après une suppression. L’absence de droit sur le dossier des processus ne doit plus immobiliser la progression dans l’historique.
- Pendant la recopie, deux postes de test continuent de consulter une conversation et la liste des agents. Une recopie simulée de trente secondes laisse l’entretien reprendre. Une recopie qui ne répond plus libère le prochain passage après le délai prévu.

## Mesures et portée

1. Sur un historique fermé de près de cinq millions d’étapes, le calcul simultané des deux bornes a pris entre 3,6 et 7,9 secondes, hors échauffement. Les deux recherches par clé ont donné les mêmes bornes en moins d’une milliseconde. Le plan de requête confirme la disparition du parcours complet de l’index. Le cache ayant varié, aucun facteur de gain universel n’est déduit.
2. Sur le même instantané en lecture seule et à heure fixée, la sélection pour un premier passage est identique, 103 sorties sur 1 750 étapes. Lors d’une lecture peu fréquente, une tranche isolée a dépassé l’objectif indicatif de 250 ms. Ce budget reste un objectif de réactivité, jamais une garantie de durée.
3. Sur deux paires d’essais synthétiques avec 8 000 étapes, dix grosses sorties et 240 journaux, les deux passages précédents prenaient environ 0,6 seconde. Aucune consultation n’aboutissait pendant le traitement. Les deux nouveaux passages prennent environ deux secondes au total. Ils ont laissé aboutir respectivement 103 et 99 lectures en parallèle, avec un maximum de 25 ms. Contrôle d’intégrité réussi après les écritures.
4. Sur une copie locale temporaire de la base fermée, avec écritures durables, une première passe a suivi la position enregistrée, puis une passe de 8 000 étapes a testé une autre région. Cette dernière a pris environ 34 secondes, dont une recopie passive de 26 secondes. La liste a été lue 198 fois avant la fin, avec un maximum inférieur à 59 ms. Même ensemble d’agents et de projets, mêmes nombres de messages, de fils et d’étapes après chaque passe. Les réponses et pièces ne figurent dans aucune mesure. La copie a été retirée. Ce test local ne mesure pas le réseau.
5. Le parcours dans le portail distingue les 250 premières étapes récentes d’une dernière étape non encore examinée. Les deux passages conservent le brouillon. Une capture avant et après est conservée dans le suivi privé.

## Limites et retour

Un disque très lent peut encore retarder une opération indivisible. Le temps annoncé pour le passage comprend les pauses et la consultation finale de l’état du stockage. Une sortie déjà remplacée par une notice ne peut pas être reconstituée par un changement de version. Revenir au paquet précédent ne nécessite aucune restauration du profil. Les vérifications sur les services installés sont suivies séparément.
