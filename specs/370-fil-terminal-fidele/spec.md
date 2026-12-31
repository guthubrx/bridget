# 370. Retrouver dans le Bureau le travail publié par le terminal

31 décembre 2026 · Chantier BR-C10-BUREAU · Lot br-20261231-fil-terminal-fidele · Conception validée sur maquettes, réalisation à vérifier.

## Demande initiale

« Je veux reprendre ce que nous disent les clients. » François veut les commandes et leurs résultats, les fichiers modifiés et les sous-agents. Il valide les huit maquettes et demande de préserver le travail récent sur le poids des images et les communications réseau, y compris les optimisations en cours.

## Demande reformulée

Depuis le Bureau, suivre un agent lancé dans un terminal ou dans le Bureau, sans changer de session. Lire ce que le client publie, dans ses mots, sa langue et son ordre. À partir d’un résultat, retrouver la commande, le fichier et l’agent qui l’ont produit lorsque le lien est établi. Retrouver ce qui a changé pendant une absence. Conserver la rapidité du changement de tuile et le coût de consultation sur une liaison lente.

## Ce que cela apporte

Le fil suffit pour savoir où en est le travail. Un détail coûteux ne voyage que si on le consulte. Une absence de données reste identifiable. Les huit vues validées montrent des exemples simulés. Elles ne prouvent ni les capacités des clients ni une exécution réelle.

## Scénarios et critères d’acceptation

### US1 (P1) Lire le fil et reprendre après une coupure

- FR-01. Une question, une réponse partielle, des outils, un commentaire et une nouvelle action se suivent dans leur ordre de publication. Un message structuré de réponse à une question devient une bulle lisible. Deux événements de même heure restent distincts. Un début et une fin du même appel ne comptent qu’une fois.
- FR-02. Au travail, point violet, titre public exact et durée du tour à droite. Le titre « Refining pole-shaft shadows » reste en anglais. Aucun récit ajouté. Sans titre, montrer uniquement un état attesté. En attente de lancement, en attente d’une réponse humaine, travail en cours, liaison interrompue et tour terminé sont distincts. Ne pas faire tourner un compteur de réflexion avant le début observé. La colonne indique le modèle et l’activité attestés.
- FR-03. Après une coupure, réouverture ou réduction du contexte, le repère « Depuis ton départ » précède la première nouveauté. Reprendre sans doublon, sans relancer le travail, en conservant les détails ouverts et la position de lecture. Ne pas annoncer le direct tant que le retard connu subsiste. Distinguer une source expirée d’une lecture encore en cours. Remonter le passé ne bloque pas la suite.

### US2 (P1) Comprendre un appel et vérifier son résultat

- FR-04. Un chevron ouvre le groupe à sa place. Une liste défile après environ quinze lignes. Un second niveau montre la commande publique exacte et copiable, les sorties autorisées, les erreurs, la durée et le code de sortie fournis. Le résultat arrive par portions si nécessaire. Un premier échec reste visible même après une réussite. N’affirmer « Réussi au second essai » que si le lien entre essais est attesté.
- FR-05. Une opération sans commande publiable garde son type et son état connus. Aucune invention, extraction de pensée privée, divulgation de secret, de commande privée ou de journal brut. Ne jamais présenter une sortie non publiée, tronquée ou expirée comme un résultat vide ou réussi. L’ouverture reste en lecture seule.

### US3 (P1) Relier un fichier au résultat visible

- FR-06. Le groupe de fichiers donne le nombre de fichiers distincts, les ajouts et retraits connus. Ouvrir un fichier montre les lignes de cette modification, avec repères indépendants de la couleur. Distinguer renommage, suppression et fichier binaire. Ne jamais remplacer une ancienne version par celle du disque actuel.
- FR-07. Voir les images sous forme de vignettes dans le fil puis agrandir au clic. Comparer deux versions associées par la source avec une séparation mobile, au clavier ou au toucher. Revenir au fichier ou à la commande à l’origine du résultat sans perdre le fil. Deux images sans rapport ne forment pas un avant/après.

### US4 (P1) Voir qui travaille et reprendre sur téléphone

- FR-08. Montrer les sous-agents attestés par leur nom, activité, temps écoulé et état. Les barres indiquent des périodes simultanées, jamais un pourcentage imaginé. Déplier un enfant révèle son propre fil. Ouvrir à côté réutilise la même session et conserve le fil parent, même si deux enfants ont le même nom. Chacun conserve sa zone de saisie si les droits le permettent. Aucune action sur le mauvais destinataire.
- FR-09. Les deux tuiles visibles progressent même sans focus. Sur mobile, une colonne conserve ordre, intitulés et accès aux mêmes détails. Accès clavier, libellés accessibles, thèmes clair et sombre. Une vue fermée, masquée ou révoquée cesse de solliciter la source.

### US5 (P1, transversale) Garder les économies du Bureau

- FR-10. Aucun original volumineux avant agrandissement ou comparaison explicite, même sur le trajet du poste source vers le relais. Une miniature indisponible garde une icône. Ne transférer ni image hors zone de lecture, ni résultat complet, ni différence de code, ni historique d’enfant pour afficher un compteur. Un échec de conversion ne déclenche aucun téléchargement intégral silencieux.
- FR-11. Deux vues du même fil partagent le suivi. En régime normal, ne transmettre que les nouveautés, regrouper les rafales, limiter les lectures et préserver la priorité des petits messages. Reprendre au dernier élément intégré. Une resynchronisation complète exige une cause constatée et ne charge pas les détails. Aucun nouveau trafic périodique au repos.
- FR-12. Respecter les accès du poste, du projet, de la conversation et de la session sur chaque lecture. Invalider les résultats tardifs et les copies locales après changement d’accès. Respecter les limitations de conservation, sans reconstituer les données purgées. Aucun classement ou réveil d’agent par simple consultation.

## Critères de réussite

| Critère | Vérification bloquante |
|---|---|
| SC-01 | Sur une séquence de référence rejouée avec coupure, tous les événements publics encore disponibles sont dans l’ordre, une seule fois. Aucune information privée. Durée bornée au bon tour. |
| SC-02 | Une sortie, une modification et un enfant ne sont lus qu’à leur ouverture. Zéro exécution déclenchée. Échec et résolution restent consultables séparément. |
| SC-03 | Sur une galerie de 20 images volumineuses, seules les vignettes proches sont demandées, zéro original avant action sur chaque liaison. Le témoin à 384 pixels reste sous 40 Kio, avec une cible de 35 Kio. Aucune retransmission de contenu inchangé encore en cache et autorisé. |
| SC-04 | À travail identique, la seconde vue du même fil ne double ni abonnement ni lecture. Zéro interrogation supplémentaire au repos ou en arrière-plan. Un retour au premier plan comble le manque une seule fois. |
| SC-05 | Aucun dépassement des budgets comparatifs du contrat de mesure, sur chaque liaison et mode de transport. Les octets, les requêtes et le délai sont évalués séparément. Une économie sur l’un ne compense pas une régression sur l’autre. |
| SC-06 | Les huit vues restent utilisables au clavier, en clair et sombre, sur Bureau et téléphone. Les détails et la position de lecture survivent aux mises à jour. Aucun accès croisé ou réaffichage après révocation. |

## Dépendances et limites

Reprendre 366 (bas débit), 367 (rattachement et confidentialité) et 368 (fluidité). Contrôler 369 (stockage et chargement différé) sur sa révision effective avant intégration. Préserver les historiques existants et le fonctionnement avec un poste plus ancien. Les contrôles portent sur ce que chaque client rend public. Un titre ou un résultat absent de la source ne peut être garanti. Le protocole de mesure et les critères techniques figurent dans [le contrat](contracts/reseau.md).
