# Relecture indépendante du plan

La première mission n'a pas accédé aux sources. La seconde a relu les pièces explicites. Avis favorable pour un même poste et défavorable au changement de poste par mutation d'un état unique. Il s'agit d'une relecture du contrat, sans essai.

| Objection | Décision |
| --- | --- |
| Deux postes partagent un identifiant | Séparer les contextes, figer le destinataire, refuser une cible contradictoire. |
| Sauvegarde perdue | Attendre le brouillon, relire la version et traiter les pièces en cours avant bascule. |
| Cumul des flux | Réutiliser la souscription du portail et ses autorisations, fermer toutes les écoutes à la révocation. |
| Voix concurrentes | Une seule file audible. Remettre à zéro le son en quittant le poste. |
| Lecture d'une réponse tardive | Borner les acquittements au dernier état effectivement affiché. |
| Lien Git et décision | Afficher la portée réelle et réutiliser la validation serveur. |
| Préférences et dictée | Retrait versionné et module de confiance explicite. |

Les sept conditions sont retenues et inscrites au plan et aux essais.

## Relecture des changements

Les deux examens de code ont porté sur des extraits. Les contrôles ci-dessous ont été exécutés sur deux services isolés et un navigateur, indépendamment des avis.

| Risque relevé | Correction et contrôle |
| --- | --- |
| Le choix lent remplace le dernier clic | La barre latérale et les zones partagent un ordre de sélection. Revenir au fil ouvert invalide la lecture tardive. |
| Frappe pendant le retour sur le même fil | Deux sauvegardes encadrent la lecture. La version confirmée conserve le texte, les pièces et les citations les plus récents. |
| Pièce en cours ou écriture interrompue | Test de coupure, d’ajout de pièce pendant la sauvegarde et de retour du poste. La navigation attend une confirmation. |
| Cible implicite ou poste retiré | La vérification précède les commandes des appareils et la lecture du cache. Les identifiants de fil identiques restent distincts en ligne et hors ligne. |
| Stockage refusé pendant le changement de poste | Le choix du poste et de la disposition est annulé. Une erreur injectée après trois zones laisse la disposition et la saisie intactes. |
| Deux lectures à la fois | Le verrou est pris avant de réclamer la réponse et relâché après la lecture. Vérification avec deux fenêtres et deux postes. Sans verrou, aucun démarrage automatique. |
| Marque de lecture trop large | Seuls les avis visibles du fil actif sont acquittés. Le test vérifie les autres avis après réouverture. |

Les essais de régression sont dans `test/board-browser.mjs`, `test/panes-routing.test.mjs` et `test/desktop.mjs`. Deux navigateurs de profils différents ne partagent pas le verrou de lecture. Le Bureau n'installe pas de dialogue d'annulation de rechargement. Une erreur immédiate de rechargement redonne la main à l'éditeur.

La recette du paquet signé a identifié deux défauts supplémentaires. La fenêtre distante cherchait à déléguer sa propre écoute et sa notification de démarrage, ce qui bloquait la vue après le transfert. La fenêtre garde ces commandes et le poste distant conserve les commandes du fil. Le redimensionnement ignore désormais une vue déjà retirée et le lien de retour reste présent après un échec. La recette `test/multipost.mjs` confirme la préparation, l'annulation, l'aller et le retour, le texte du brouillon et l'absence de nouvelle mission.

Le refus de démarrer le programme de liaison pouvait aussi laisser un objet sans processus. La création précède à présent l'enregistrement de la liaison. `test/bridge.test.mjs` vérifie le refus avant transmission et la fermeture du service sans processus.

La passation rapide après un choix de modèle a aussi mis en évidence deux courses. Un rafraîchissement entre appui et clic ne doit pas détacher un bouton inchangé. Surtout, un ancien réglage différé pouvait rétablir le destinataire précédent. La trace d'essai montrait deux changements consécutifs puis un retour avec encore une destination dans l'historique. La passation et l'envoi attendent maintenant le choix en cours. Le poste refuse un réglage, un retour ou un envoi qui ne correspond plus au choix lu par cette fenêtre. Douze allers et retours rapides sont passés sur le paquet signé. Un autre test modifie la destination puis le modèle sur un pair avant de soumettre les anciennes actions. Aucune mission n’est créée.
