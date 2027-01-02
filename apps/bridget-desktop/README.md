# Bridget Desktop

Chaque agent a un poste qui conserve ses conversations et reçoit les modifications. La fenêtre Mac et le navigateur accèdent au même service. En mode autonome, une seule fenêtre peut ouvrir le profil sans service permanent. L’ouverture du bureau ne lance ni mission ni installation de modèle. Le modèle local, Bridget, Kairn et Iris s’activent selon les besoins du projet.

## Voix et arrêt de la réponse

Sur Mac Apple Silicon, ouvrez **Bridget Desktop > Ouvrir Voix…** puis **Paramètres > Applications**. Le service du Bureau apparaît sous le nom **Bridget**. Il peut rester actif fenêtre fermée. Voix prépare séparément les moteurs de lecture et de dictée à la première demande. La première préparation peut télécharger des fichiers. Les réglages communs s’appliquent en l’absence de choix propre à Bridget. Une voix choisie dans le Bureau garde la priorité.

Dans la fenêtre Mac, cliquez sur le micro et dictez une phrase. Le premier accès peut nécessiter l’autorisation de macOS. Le texte arrive dans le brouillon, à relire avant envoi. Un second clic pendant la prise l’annule. Le navigateur ne peut pas déclencher le micro du Mac.

Dans le fil, le carré rouge demande directement l’arrêt de la réponse. Pour rétablir le dialogue, activez **Paramètres > Général > Confirmer l’arrêt d’une réponse**. La confirmation d’arrêt d’une mission distincte est conservée.

## Premier échange

1. Ouvrir un dossier avec ⌘O. Créer un profil local et choisir un modèle conversationnel déjà installé. Pour utiliser un agent du réseau, ouvrir les paramètres avec ⌘, et activer Bridget dans **Projets**.
2. Choisir un agent à gauche. Écrire dans le champ en bas du fil. Entrée envoie, Maj+Entrée insère une ligne. Pour ouvrir un fil distinct avec le même agent, utiliser ⌘N. Cette action ne lance aucun agent.
3. Le clic droit sur l’agent et le clic sur son nom en tête de conversation ouvrent sa fiche. On peut y modifier son nom, son groupe, son mandat et ses réglages locaux. Un rattachement conserve l’identité de la session distante. La fiche du bureau ne change pas les réglages d’une session préexistante.
4. Chercher avec ⌘K. Les conversations archivées restent accessibles dans **Conversations**. Rouvrir un échange avant d’y écrire. La recherche d’anciens messages utilise un index local et renvoie quarante lignes à la fois.

## Suivre plusieurs agents

Choisissez **Groupes** ou **Projets** dans la colonne de gauche. Épingler un agent l’affiche en haut de la colonne et dans son groupe ou son projet. Les deux lignes ouvrent le même fil. Retirer l’épingle conserve son classement. Les autres classements restent utilisables dans la recherche. Le navigateur conserve la vue et les dossiers repliés pour chaque poste.

Le cercle pointillé indique un travail en cours. L’horloge indique une attente. L’enveloppe confirme que le destinataire a reçu le message. La coche verte indique une réponse terminée. Laissez le pointeur sur l’état pour en lire le sens. Sur la ligne, F2 ouvre l’aperçu du dossier et des demandes d’intégration vérifiées. L’icône d’écran à côté de la recherche permet de changer de poste.

Dans **Paramètres > Polices**, réglez séparément l’interface et les réponses, la saisie, le code et le terminal. L’interface démarre à 115 %. Le réglage est local à l’application ou au navigateur utilisé.

- Choisissez **Ouvrir à droite** dans le menu de l’agent, ou ouvrez **Mosaïque** en haut de la conversation. Vous pouvez aussi glisser une conversation sur un bord pour partager la zone ou au centre pour ajouter un onglet. La fenêtre accepte quatre zones. Sur téléphone, elles se consultent une à une.
- Faites glisser la séparation. Cliquez dans la zone voulue, utilisez Commande ou Contrôle et le chiffre de 1 à 4, ou Option et une flèche. Le champ de saisie appartient à la zone active. Le Bureau sauvegarde son brouillon avant de prendre un autre fil. Si une pièce ou un conflit l’en empêche, la saisie reste en place.
- Dans **Mosaïque**, ouvrez **Dispositions enregistrées** pour conserver les positions et les références aux fils sous un projet ou un libellé. Cette liste reste sur cet appareil. Si un poste est hors ligne, les autres zones restent accessibles. Aucun message ne part à la réouverture.
- Quand un sous-agent pose une question ou demande une autorisation, ouvrez la demande depuis son parent. Le service vérifie qu'elle attend toujours votre réponse. Lire un autre fil dans la mosaïque ne valide rien.
- Le suivi vocal précise qui parle et attend la fin de la lecture précédente. Deux fenêtres du même site dans le même profil partagent le verrou de lecture. Si le navigateur ne propose pas ce verrou, seule la lecture manuelle est disponible. La dictée n’apparaît que si un module enregistré par `registerDictation` fournit le texte. Le Bureau n’enregistre aucun son et n’envoie pas le texte de lui-même.

Dans **Paramètres > Projets**, choisissez un projet ou l’un de ses dossiers, un groupe, un libellé ou un agent. Choisissez une image, un pictogramme, des initiales ou un emoji. Retirez le choix pour retrouver celui du niveau supérieur. Les liaisons, la voix et les autorisations restent attachées au dossier concerné.

## Intervenir pendant une réponse

- En mosaïque, chaque conversation visible conserve sa boîte de message, ses pièces et ses attentes. Cliquez dans la boîte du destinataire pour écrire. Les autres fils continuent de montrer les réponses et le travail en cours sans déplacer votre lecture. Le passage à un autre poste vérifie la connexion et conserve les brouillons avant de changer de poste.
- Le carré blanc dans le bouton rouge demande l’arrêt de la réponse identifiée sur ce poste. Confirmez le destinataire. Le bouton reste indisponible après la demande. Vérifiez le résultat dans le fil. Le brouillon et les messages en attente sont conservés.
- Pendant le travail, **Entrée** ou la flèche d’envoi complète la consigne quand le destinataire le permet. Si des messages attendent déjà, le nouveau garde sa place dans la file. Les pièces jointes attendent aussi.
- **⌘ + Entrée** demande l’arrêt et donne la priorité au texte saisi. Le chevron à droite d’un message en attente fait de même pour ce message. Avec plusieurs messages et une saisie vide, choisissez directement son chevron. Le départ attend la confirmation de l’arrêt.
- Ouvrez la miniature ou l’icône du PDF pour examiner une pièce en attente. Le menu **…** de la réponse donne accès aux détails et à la vérification du reçu.

Les messages reçus d’un autre agent portent le logo de Bridget et son nom lorsqu’il est connu. Une copie reprise dans une précision reste signalée comme copie. Le chevron sous une longue bulle la réduit à trois lignes. Un second clic restitue tout le texte.

## Ouvrir un document

Le clic droit propose le volet de droite, le navigateur système ou la copie du lien. Maintenez Maj au moment de choisir pour enregistrer votre préférence par type de document. Dans le navigateur, les images, les PDF et les pages HTML autonomes de 12 Mio au maximum s’ouvrent dans un onglet temporaire. Pour conserver le chemin du fichier, utilisez « Copier le lien » dans le fil.

Le propriétaire peut activer `linkedFiles` à `true` dans le fichier privé `published-reports.json` de son poste. Le Bureau lit alors le fichier indiqué par un lien exact dans une réponse ou une note du fil, même depuis un autre dépôt ou un volume relié. Il vérifie la citation et le chemin réel à chaque ouverture. Les liens ne donnent aucun droit de parcourir ou modifier le disque. Les chemins cachés, certains emplacements système et fichiers de connexion restent exclus. Supprimer la clé rétablit les publications par dossier.

Le lecteur présente les pages Markdown et HTML, les diagrammes Mermaid, les dessins SVG et les tableaux CSV ou TSV. Le navigateur système reçoit une vue autonome des documents mis en forme. Les liens vers les fichiers du poste restent actifs dans le volet du Bureau. Les textes sont limités à 4 Mio. Le lecteur de tableau traite jusqu’à 100 000 champs, puis affiche le texte.

Les fichiers Word, Excel, PowerPoint, OpenDocument et RTF s’ouvrent en lecture seule. LibreOffice produit un PDF temporaire sur le poste du fichier, dans un profil isolé avec les macros désactivées. Sur Mac, installer LibreOffice dans Applications. Sous Linux, installer Writer, Calc, Impress et Bubblewrap. Les fichiers d’entrée et les PDF produits sont limités à 12 Mio chacun. La mise en page dépend notamment des polices du poste. Les fichiers protégés par mot de passe ne sont pas pris en charge.

Un chemin extérieur au projet désigne par défaut une copie publiée ou choisie sur cet appareil. Sur le poste du fil, le propriétaire peut aussi publier des rapports dans le fichier privé `published-reports.json` du profil du Bureau. Chaque clé est l’identifiant du projet. Elle associe `alias`, le chemin absolu indiqué dans les liens, à `root`, le chemin absolu réel du dossier de rapports. Le Bureau ouvre en lecture seule les images, PDF, pages HTML, bilans Markdown et fichiers de contrôle cités dans une réponse ou une note du même fil. Dans un bilan Markdown, les liens directs vers les images, PDF, pages HTML et fichiers de contrôle (texte, CSV, TSV, JSON, journaux, correctifs et sources Rust) du dossier publié sont aussi consultables. Le poste vérifie à chaque ouverture que le lien figure encore dans le bilan. Les textes sont limités à 4 Mio. Le fil conserve cet accès quand un autre projet englobe l’alias. Les sous-dossiers cachés et liens symboliques internes sont exclus. Retirer la clé ferme cet accès aux prochaines lectures. Les copies déjà publiées restent prioritaires.

## Joindre une capture ou un fichier

Utilisez le trombone ou déposez les fichiers dans la saisie. Le Bureau accepte jusqu’à douze pièces de 32 Mio chacune. Pour un agent du réseau, seuls le texte, les consignes et les références doivent tenir dans les 64 Kio du message. Les petits extraits peuvent y figurer directement.

L’original reste avec la conversation. Le poste confirmé de l’agent reçoit une copie privée en lecture seule pendant sept jours. La transmission entre deux postes demande une liaison autorisée. Sans poste vérifié ou si la protection du texte empêche de transmettre un original, le Bureau conserve la demande et indique la raison du refus. Le modèle local reçoit directement les formats pris en charge, dans la limite de 64 Mio d’images et 12 Mio de texte par message.

## Relire un fichier avec un agent

Cliquez sur le chemin cité dans une réponse. Le Bureau ouvre le fichier sur le poste du projet et sélectionne la ligne indiquée. Vous pouvez aussi ouvrir à côté les changements Git ou un texte du volet Fichiers. Cliquez sur un numéro de ligne puis faites Maj + clic sur le dernier. **Citer** ajoute la sélection au brouillon ouvert. Glissez ce bouton vers une autre conversation pour lui destiner l’extrait. Vous pouvez le relire avant l’envoi.

**Modifier** puis **Comparer** montre ce qui changera. L’enregistrement nécessite l’autorisation du poste et du projet. Les modifications restent dans cette fenêtre tant que vous n’enregistrez pas. Un arrêt brutal ou la fermeture forcée d’un onglet mobile peut les perdre. La lecture rapide est limitée aux textes UTF-8 de 512 Kio maximum, hors liens et chemins cachés. Le poste a besoin de Python 3 et d’un système de fichiers qui permet d’échanger deux noms de manière atomique.

Un conflit ouvre la comparaison avec le fichier actuel. **Reprendre** conserve votre texte et vous laisse l’ajuster. Seul **Enregistrer** le publie. Après une coupure, utilisez **Vérifier** pour relire le reçu sur le poste. Si deux programmes modifient le fichier pendant son remplacement, ouvrez **Copies** dans le fichier, même à distance. Le Bureau propose les copies conservées dans le même dossier, en lecture seule. Rouvrez le fichier depuis le poste responsable après un transfert. Un programme qui gardait le fichier ouvert doit le rouvrir après remplacement pour écrire dans la version actuelle.

Un bloc Mermaid complet propose **Diagramme**. Un bloc HTML propose **Aperçu**, puis **Activer** pour démarrer la page isolée. Évitez les sources inconnues. Le cadre empêche les accès au Bureau et les requêtes vers des ressources externes. Un calcul trop long peut encore ralentir la fenêtre.

## Retrouver un travail et sa consommation

- **À traiter** regroupe les questions, les autorisations, les interventions signalées par le service et les brouillons pour lesquels un blocage de compte a été constaté. Vérifier le projet et la mission sur le reçu avant de décider. Les décisions réservées au propriétaire restent disponibles sur son Mac.
- **Activité** regroupe une mission et ses étapes, y compris les tentatives précédentes connues. Ouvrir un reçu pour distinguer l'admission du résultat. Le journal complet reste accessible dans les outils du service. Depuis une machine, on peut retrouver ses missions ou sa consommation.
- **Consommation** ouvre les jetons, le coût estimé et les limites. Choisir la période, filtrer puis sélectionner un point de la courbe au clavier ou à la souris. Ouvrir le travail qui l'explique. Le bouton de retour au-dessus de la conversation retrouve la sélection sans envoyer le brouillon. Une mesure sans lien reste dans le total. Selon les preuves du poste, on peut revenir au message, à la demande ou au fil. Un fil absent ou retiré ne donne aucun raccourci.
- **Limites** montre les réserves du parc ou celles du projet connecté. La prévision vaut pour le prochain envoi. Seul le reçu confirme les choix effectifs. Un changement de compte ne répète aucune demande.
- **Paramètres** conserve les préférences du bureau. Les réglages du service, les outils de comparaison du routage et les demandes au support s'ouvrent à partir des vues concernées, dans la limite des droits de connexion.

Les périodes de 24 heures, 7, 30 ou 90 jours sont glissantes. La courbe découpe les jours en UTC. Les jetons lus en cache, inscrits en cache, fournis hors cache et produits sont déjà inclus dans le total. Les prix proviennent du barème disponible au moment de la lecture. Une ligne sans prix reste visible et ne contribue pas au montant estimé. La facture de l'abonnement peut différer.

Les relevés sont réutilisés pendant 45 secondes au plus dans la vue. La flèche de mise à jour redemande une lecture. Si les conversations sont inaccessibles, les chiffres disponibles restent consultables sans lien incertain. Quand la mesure échoue, l'écran explique comment reprendre. Sans poste de mesure configuré, le bureau et la saisie restent utilisables.

Dans **Consommation > Limites > Tout le parc**, chaque abonnement indique ses connexions par machine. **Connecter** démarre la connexion dans le Bureau pour le compte et la machine choisis. Le navigateur peut ensuite demander l’identification auprès du fournisseur. Le compte déjà utilisé ailleurs reste disponible. **Changer de compte** ouvre un parcours distinct sur une connexion existante.

## Choisir une exécution

Le bouton en bas à droite de la saisie ou ⌘⇧M ouvre le choix du modèle. Il montre le modèle le plus récent de chaque famille. **Afficher plus** montre les autres. Le curseur règle l’effort, selon les niveaux publiés pour ce modèle. Le compte reste automatique par défaut. Un choix s’applique aussitôt et vaut pour toute la conversation et ses branches. Un nouveau modèle reçoit les derniers échanges. Pour un agent de T3, le modèle se change dans T3.

Si seuls les quotas sont indisponibles, les modèles restent consultables. Un quota absent ne vaut jamais zéro. La flèche d’actualisation du sélecteur relit les modèles et les abonnements sans envoyer le message ni modifier le brouillon. Une ancienne lecture en échec ne peut pas retirer le nouveau relevé. En cas de changement, le reçu distingue le choix demandé, les changements signalés et les informations que Bridget a effectivement confirmées.

Le bureau compte chaque abonnement une fois, même si plusieurs machines utilisent sa réserve. Ouvrir « Quota commun » pour retrouver ces connexions. Les homonymes affichent leur machine dans le menu. Si Bridget ne confirme aucun rattachement unique, la connexion reste séparée et sans pourcentage. Le choix manuel demande une connexion précise et conserve le réglage de machine.

Le tableau des comptes indique ce qui reste dans chaque période connue. Survoler un pourcentage pour retrouver la date du relevé et le renouvellement annoncé. Un compte épuisé ne se sélectionne pas manuellement. Sans contrainte stricte, Bridget peut rechercher un autre compte compatible. Imposer une machine ou cocher **Imposer ce modèle** demande une justification et empêche cette bascule. **Attendre le renouvellement du quota** demande une reprise à la recharge si le service la permet. Le bureau ne relance jamais une seconde mission pour contourner un quota.

Les valeurs générales d’**Exécution** s’appliquent aux projets qui en héritent. Les réglages du projet puis de la fiche ont priorité. Une conversation neuve reprend le dernier modèle choisi et les droits de son projet.

- **Profil géré par Bridget**. Le mandat accompagne la demande. Un profil permanent permet de continuer une mission encore disponible. La conservation du profil dans le bureau n’assure pas une session distante permanente.
- **Agent rattaché**. Le message rejoint une présence du répertoire. Son modèle et ses droits restent ceux de sa session.
- **Profil local**. Le modèle sélectionné reçoit les messages de ce profil et les pièces explicitement jointes. Aucun outil du Mac n’est donné au modèle.
- **Lecture seule** lit et répond. **Accès complet** modifie et lance des commandes. Les règles du projet et du service restent applicables.

**Accès complet**. Avant de lancer un premier agent, confirmer une fois au clavier l’accès complet de ce poste. L’accord vaut pour tous ses projets, présents et à venir. Les agents modifient alors les fichiers, lancent des commandes et utilisent le réseau sans demander. Ils travaillent dans le dossier du projet. L’accord se donne et se retire dans l’application, ou avec `bridget desktop-access full` et `bridget desktop-access off`. La page web peut ensuite lancer des agents, mais pas donner cet accord. La restriction de lecture d’un projet reste prioritaire.

**Transmettre à un autre agent** se trouve dans le menu du titre de la conversation. L’agent choisi reçoit les derniers échanges, que vous pouvez relire et modifier. Rien ne part avant votre prochain message. **Annuler** revient à l’agent de départ. Les fichiers non joints et le terminal restent sur leur poste. Les images nécessitent un modèle local acceptant les images.

## Suivi et reprise

**Déléguer** ouvre une demande séparée. Le texte en cours dans le fil ne fait pas partie du mandat. Les sous-agents connus apparaissent sous leur agent. Pour un travail confié par un collaborateur, le panneau précise qui l’a lancé. Lui écrire directement rattache sa session sans lui transférer la propriété de la mission.

**Intervenir** adresse une précision à l’agent du tour en cours. Avant de transmettre, le bureau vérifie que la mission, le tour et le destinataire correspondent encore au reçu. La réponse de Bridget indique la prise en charge, le refus ou l’incertitude. Une prise en charge ne confirme pas la lecture. La décision et les étapes déjà reçues restent visibles.

Un envoi, une admission, une remise et une réponse sont des événements distincts. **Vérifier** relit la preuve disponible. À la réouverture, le bureau recherche le reçu du même projet et du même tour. En l’absence de preuve, conserver la demande et consulter son reçu avant toute décision. Ne pas redemander le même travail. Une réponse non corrélée reste dans la boîte du projet. Les décisions humaines montrent l’action avant confirmation. Échap annule la confirmation.

Déplier la durée pour lire les étapes publiques. La première lecture porte sur les 200 dernières entrées du journal de l’agent. La suite reprend à la séquence indiquée par Bridget. Le bureau ne conserve que les opérations de ce message, dans la limite des 120 dernières. Une réponse peut arriver sans journal exploitable. Les raisonnements privés restent exclus. Une commande affichée reste du texte. Les heures de réception sur le Mac et la durée de travail signalée par Bridget peuvent différer. Les fichiers, les changements Git et les pages s’ouvrent à droite. Le terminal interactif se trouve sous la saisie. Il agit sur ce Mac, même si la mission est distante.

## Réponse courte et écoute

Dans **Réponses et écoute**, choisir un modèle local, les consignes et une voix du Mac. La rédaction facultative reçoit la question et la réponse publique. La réponse intégrale reste consultable. Vérifier l’original avant une décision importante. Une reformulation peut se tromper, même si les nombres ont été vérifiés. Si le moteur ne répond pas ou si le texte court est refusé, la réponse d’origine reste disponible. L’écoute utilise les voix installées sur le Mac. Le réglage **Auto** agit dans la fenêtre qui a envoyé la demande, tant qu’elle reste ouverte. Il lit les phrases écrites par l’agent pendant le travail, chacune dès qu’elle est terminée, puis la réponse. Les commandes, les outils et les images ne sont pas lus. Si la voix prend du retard, seules les trois dernières phrases en attente sont gardées. La croix arrête les phrases du travail en cours. La réponse reste lue à la fin. La réponse d’une mission ne garde que la conclusion. Les phrases du travail restent dans **Travail effectué**. Si le journal ne permet pas de les séparer avec certitude, la réponse reçue est affichée en entier. Le bouton **Écouter** reste disponible sur les autres appareils. Pendant la préparation, cliquer sur la croix empêche le démarrage du son. En cours de lecture, la pause, la reprise et le déplacement dans le texte audio restent accessibles.

## Liaisons et données

- **Bridget** fournit l’annuaire, les modèles, les comptes, les missions, les questions et les reçus. Le lien vers la console donne accès aux fonctions d’administration. Les données de placement viennent du service.
- **Kairn** fournit les tâches, les connaissances, les décisions et les pièces disponibles. Un rapprochement par les mots du titre est une proposition à confirmer. Actualiser relit la source. Les livrables attendus et les preuves déjà déposées apparaissent séparément. Cliquer sur **Avant** ou **Après** charge une image depuis le projet. Un second clic sur l’image passe en taille réelle. Chaque pièce est vérifiée puis son fichier temporaire retiré. Le message reste inchangé. Délier retire la référence locale. Seule l’option de partage joint la référence à une nouvelle mission. Changer la tâche partagée ou retirer le partage empêche de poursuivre une session qui avait reçu une autre référence. Le bureau n’écrit pas de compte rendu dans Kairn.
- **Iris** indique la branche et l’état de publication du dossier. Les actions de livraison et leurs conditions restent sous le contrôle d’Iris.

Désactiver une liaison conserve ses références locales et les autres fonctions du bureau. Les échanges, les pièces et les réglages sont dans `/Users/moi/Library/Application Support/Bridget Desktop`. Avec la liaison active, les identités et reçus privés complémentaires sont dans `/Users/moi/.cache/bridget-core/desktop-inbox` dans la configuration standard. Ne pas effacer ces dossiers pour rétablir une connexion. Pour une sauvegarde, quitter le bureau, arrêter son service si celui-ci est actif, préserver les permissions et conserver les deux ensembles. Les copies contiennent des données de travail.

## Reprendre les échanges

Dans l’application de bureau du poste qui possède l’historique T3, ouvrir **Paramètres > Synchronisation** et choisir **Activer la synchronisation**. Les fils principaux non archivés de tous les projets apparaissent dans la colonne de gauche. Déplier le projet ou chercher l’agent avec ⌘K. Sur un autre appareil, choisir le même poste en haut à gauche. Le navigateur affiche l’avancement dans les paramètres. Seule l’application du poste source peut modifier le suivi.

Le service lit les derniers échanges en priorité puis complète le passé. Il vérifie les changements toutes les deux secondes, même fenêtre fermée. Il copie uniquement les éléments publiés dans la source. La veille du poste, une copie volumineuse et la liaison du navigateur peuvent allonger le délai. Les commandes et les questions affichées restent inactives. Aucun modèle n’est utilisé. Les brouillons et les messages écrits dans le bureau ne sont pas transmis à la source par la synchronisation.

**Mettre en pause** garde les copies et interrompt les lectures. **Reprendre** récupère les changements intervenus depuis. **Actualiser** force une nouvelle vérification des derniers échanges et des pièces manquantes. Archiver un fil dans la source arrête son suivi et conserve le passé dans le bureau. Les nouveaux projets apparaissent repliés et en lecture seule, sans activer de liaison. Les projets déjà configurés, les classements et les brouillons restent en place.

Sur Mac, la copie automatique se met en pause sous 17 Gio libres pour garder de la place aux autres applications. Elle repart où elle s’était arrêtée dès que l’espace est de nouveau disponible.

Pendant la première copie, ouvrir une conversation donne la priorité à ses messages précédents. Les nouvelles réponses continuent à arriver dans les autres fils. Le nombre de fils vérifiés indique les historiques déjà parcourus. La réception d’un nouveau message ne remet pas ce compteur à zéro.

Pour une archive, un sous-agent ou une sélection ponctuelle, faire un clic droit sur le projet puis choisir **Récupérer des conversations**. L’adaptateur lit la source locale sans y écrire. Vérifier les correspondances par identité et prendre en compte le dossier indiqué pour chaque agent. Un nom identique ne suffit jamais.

Pour contrôler le même service en ligne de commande sur le Mac, utiliser `node "$HOME/Applications/Bridget Desktop.app/Contents/Resources/app/scripts/install.mjs" synchronisation "$HOME/Library/Application Support/Bridget Desktop" etat`. Les autres actions sont `activer`, `pause`, `reprendre` et `actualiser`. La commande affiche un état sans contenu de conversation. Elle ne lance aucun deuxième importateur.

Les messages récupérés restent consultables après déconnexion de la source. Cliquer sur la durée d’un tour pour ouvrir ses étapes publiées. La loupe recherche les textes de la conversation. Les pièces appartiennent au poste qui détient le fil. Le bureau conserve les originaux disponibles jusqu’à 32 Mio. Pour les fichiers volumineux ou sans aperçu, choisir **Enregistrer une copie** sur ce poste. Les limites d’envoi restent inchangées. Une pièce indisponible à la lecture de la source ne peut pas être reconstituée à partir de son seul nom. Un contact reste une adresse de messagerie. Un message à ce contact ne recrée pas sa session ni sa mémoire de travail.

## Utiliser plusieurs postes

Le sélecteur au-dessus des agents ouvre le bureau d’un autre poste. Le poste indiqué reçoit les modifications. Le terminal, les droits et le choix de nouveaux dossiers sont réservés au poste local. En déplacement, il reste possible d’écrire, de joindre un fichier, d’ouvrir les résultats et de donner une consigne dans les limites du poste propriétaire.

Dans **Paramètres > Appareils**, choisir l’adresse privée à utiliser et demander **Afficher un code**. Ouvrir cette adresse dans le navigateur, s’identifier si demandé, saisir le nom de l’appareil et le code à neuf chiffres. Un code fonctionne une seule fois pendant cinq minutes. Un nouveau code remplace le précédent pour cette adresse. Le navigateur est associé au plus trente jours. On peut le révoquer dans cette liste ou se déconnecter dans **Cet appareil**. Garder les codes pour soi.

Si un poste devient inaccessible, une copie récemment consultée peut rester en mémoire du relais, en lecture seule, au plus huit heures et dans la limite de taille prévue. La date affichée est celle de cette lecture. Aucune commande ne partira au retour du réseau sans action de votre part. En cas de conflit, reprendre le brouillon enregistré ou rapprocher les deux textes avant l’envoi.

## Transférer un agent

Dans le menu de l’agent, choisir **Transférer sur un autre poste**. Sélectionner une machine déjà associée et un dossier autorisé sur celle-ci. Une commande en cours ou de résultat incertain doit être clarifiée avant le transfert. Le poste d’arrivée vérifie les droits ou les modèles locaux requis.

1. Lire le contenu prévu. La copie inclut les échanges, les pièces, les brouillons, les consignes et les reçus. Ces contenus peuvent être sensibles. Le dossier de travail, les sessions de terminal, les comptes et les autorisations restent au départ.
2. Pour un contact, garder le même interlocuteur implique que sa machine reste joignable. Pour travailler indépendamment de cette machine, choisir une autre exécution disponible à destination. Le contenu d’un dépôt et la mémoire interne d’une session extérieure ne voyagent pas avec la conversation.
3. **Préparer la copie** suspend l’écriture pour cet agent. Vérifier le résultat avant de confirmer. On peut encore annuler tant que le premier poste n’a pas cédé le droit d’écriture.
4. Confirmer retire ce droit au départ. L’arrivée vérifie le retrait avant de pouvoir écrire. En cas de coupure, utiliser **Voir le transfert** sur le même agent et reprendre l’opération existante. Ne pas supprimer d’état de transfert, réactiver une ancienne base ou créer un homonyme pour contourner l’attente.
5. Ouvrir la conversation à l’arrivée. Pour revenir, refaire le transfert depuis le nouveau poste propriétaire. L’ancienne copie ne peut pas être utilisée comme une deuxième version modifiable.

## Construction locale

Prévoir macOS, les outils de ligne de commande Xcode, Rust selon le fichier du dépôt, Python 3, Node 24 ou ultérieur et rsvg-convert. Les six distributions du dépôt privé modules-prives doivent être construites. **BRIDGET_MODULES** désigne la racine de ce dépôt. Le script contrôle leurs versions et leurs empreintes avec `modules.json`. Les fichiers assemblés restent hors Git. Une première installation des dépendances nécessite les registres ou un cache disponible.

Depuis le dossier de l’application, avec les chemins locaux adaptés au poste, exécuter les commandes suivantes.

```sh
export BRIDGET_MODULES="/Users/moi/Nextcloud/10.Scripts/77.modules-prives"
cd "/Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-338-bureau-unifie/apps/bridget-desktop"
npm ci --ignore-scripts --no-audit --no-fund
node node_modules/electron/install.js
npm run lint
npm test
npm run build
```

Pour tester la mise en paquet sans attendre une compilation optimisée, utiliser `npm run assets` puis `node scripts/package.mjs --verification`. La liaison de développement est assemblée dans `dist/verification/Bridget Desktop.app` avec un identifiant distinct. Réserver cette copie aux essais isolés. L'option `--assembler` seule réutilise le binaire du profil choisi. Vérifier qu'il correspond aux sources avant de l'utiliser.

La commande de construction passe par le gestionnaire de caches de Bridget et assemble une application signée localement. Le contrôle de signature vérifie son intégrité sur ce poste. La distribution hors de ce Mac demanderait une identité de distribution et une notarisation.

## Vérification et installation

Sur le Mac de qualification, lancer `make test-remise-bureau` depuis la racine du dépôt après installation des dépendances du Bureau. Le contrôle utilise deux liaisons et le moteur du même passage. Le premier essai répète volontairement du texte dans un même fil, retrouve les réponses et vérifie que la répétition de clé ne redéclenche rien. Le second contrôle la remise au repos et pendant les lectures. Chaque mesure porte sur des projets de test, avec un répertoire de contacts fictif. Le délai de confirmation inclut la relecture du reçu. Les résultats ne mesurent ni le réseau entre deux postes ni le début du travail du destinataire.

Le banc d’essai utilise un profil temporaire et un service Bridget local isolé. Le catalogue et les questions du parcours graphique sont des données de test. L’essai natif vérifie la remise et la reprise avec le véritable exécutable. Pour utiliser un autre chemin du programme Bridget, définir **BRIDGET_TEST_CLI**. Le test avec un moteur local envoie exclusivement des exemples au service local. La commande de journal lit un flux de test déterministe. Une seconde vérification utilise une présence réelle du service isolé qui ne publie aucun journal.

```sh
BUNDLE="$PWD/dist/Bridget Desktop.app"
codesign --verify --deep --strict "$BUNDLE"
node test/native.mjs "$BUNDLE/Contents/Resources/bridget-desktop-link"
DESKTOP_EXECUTABLE="$BUNDLE/Contents/MacOS/Bridget Desktop" npm run e2e
DESKTOP_EXECUTABLE="$BUNDLE/Contents/MacOS/Bridget Desktop" node test/history.mjs
DESKTOP_EXECUTABLE="$BUNDLE/Contents/MacOS/Bridget Desktop" node test/multipost.mjs
node test/browser.mjs "$BUNDLE/Contents/Resources/bridget-desktop-link"
node test/board-browser.mjs
node test/piece-browser.mjs
node test/code-browser.mjs
DESKTOP_EXECUTABLE="$BUNDLE/Contents/MacOS/Bridget Desktop" node test/code-native.mjs
# Facultatif, avec un modèle déjà installé
DESKTOP_TEST_LOCAL="qwen2.5:7b" DESKTOP_EXECUTABLE="$BUNDLE/Contents/MacOS/Bridget Desktop" npm run e2e
```

Pour une première installation, ne pas fusionner deux paquets existants. Pour une mise à jour, quitter le bureau, sauvegarder la version en place et la déplacer avant la copie. Ne pas remplacer un autre logiciel.

Sur le Mac, arrêter proprement le service avant de sauvegarder la version en place. Utiliser `sauvegarder-version` à chaque mise à jour du paquet. Le dossier de sauvegardes doit exister, être privé et se trouver sur le volume APFS du profil. Avec la fonction de déploiement `saveRelease`, le rappel `resume` permet de rouvrir le service sur le profil d’origine dès que la copie est isolée. Attendre la fin du contrôle de la copie avant de remplacer le logiciel. La commande seule laisse le service arrêté.

```sh
node scripts/install.mjs sauvegarder-version \
  "$HOME/Library/Application Support/Bridget Desktop" \
  "$HOME/Documents/Bridget Desktop/Sauvegardes privées" \
  1.3.7-avant-1.3.8 \
  "$HOME/Applications/Bridget Desktop.app" \
  "$HOME/Library/LaunchAgents/app.cartae.bridget.bureau.service.plist"
```

Adapter le nom aux deux versions. La commande exige un clone APFS de la base et refuse une recopie intégrale. Elle contrôle la base et les pièces, conserve l’application et la définition du service, puis retire le plus ancien des points de retour qu’elle gère. Il reste deux points de retour locaux au maximum. Si une ancienne sauvegarde non gérée occupe la place ou si une copie a été interrompue, la commande préserve les dossiers et demande de les examiner. Archiver les sauvegardes contenant des données ou des identités de poste sur un support chiffré, avec contrôle d’accès.

```sh
DEST="$HOME/Applications/Bridget Desktop.app"
test ! -e "$DEST" && ditto "$BUNDLE" "$DEST" &&
  codesign --verify --deep --strict "$DEST" &&
  open "$DEST"
```

Après vérification de l’exécutable installé, déclarer l’installation à l’outil d’entretien depuis la racine du dépôt.

```sh
cd "/Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-338-bureau-unifie"
python3 scripts/build.py installed --target "$PWD/target" --binary "$HOME/Applications/Bridget Desktop.app/Contents/Resources/bridget-desktop-link"
```

## Installation du service privé

Le paquet Mac contient le service, le client et la liaison native. Le service utilise une installation locale de Node compatible, même quand la fenêtre est fermée. Sur Linux, la commande `assembler` prend un dossier de destination inédit et le chemin de la liaison native compilée pour Linux. Le paquet obtenu n’inclut ni Electron ni le terminal du Mac. Garder toutes les distributions et les sauvegardes dans les dossiers privés du compte.

Exécuter le programme `app/scripts/install.mjs` du paquet avec Node. Les paramètres de chemin sont absolus.

- `identite PROFIL POSTE` génère la clé sur cette machine. Échanger exclusivement les certificats publics nommés d’après les postes et vérifier leurs empreintes. Garder chaque clé privée sur son poste.
- Mettre le paquet et le profil à leur emplacement définitif avant de créer le service. Sa définition contient ces chemins. Garder la clé et le profil accessibles au seul propriétaire.
- `service PROFIL CONFIGURATION CERTIFICATS DEFINITION` crée le fichier de configuration et la définition du service pour le système local. Il refuse un écrasement. Le contrôle par un autre poste (`control`) lui permet de gérer les appareils et de commander une passation. Pour recevoir uniquement ses transferts, indiquer `control` faux et `receiveTransfers` vrai. Ce second droit lui permet de voir les destinations disponibles. Ces options ne limitent pas la lecture ordinaire des projets exposés aux postes associés. N’associer que des postes de confiance. Pour chaque voisin, renseigner l’adresse privée, le port, l’empreinte vérifiée et la décision sur ce droit. Garder les permissions du dossier à 0700. Voir les exemples sans secrets dans les essais d’installation.
- Activer le service de la session sur Mac ou l’unité utilisateur sur Linux. Vérifier `verifier PROFIL` sur chaque poste, puis une lecture depuis un poste associé. Une écoute en attente ne bloque pas la consultation locale. Pour le Web, limiter le service HTTP à la boucle locale, l’accès externe au réseau privé et l’origine au nom HTTPS configuré. Le portail avec connexion centralisée exige une identité transmise par la passerelle. Celle-ci doit retirer tout en-tête d’identité envoyé par le navigateur. Ne pas exposer le port interne.
- `dossier PROFIL RACINE` enregistre un projet et consulte les droits. Cette étape ne donne aucun mandat. Un propriétaire doit décider des autorisations sur la machine qui les exerce.
- `sauvegarder PROFIL DESTINATION` sert aux sauvegardes ponctuelles et requiert le service arrêté proprement et un dossier de destination inédit. Pour les mises à jour sur Mac, utiliser `sauvegarder-version` avec rotation. Protéger la sauvegarde comme le profil. Ne jamais restaurer une copie antérieure à une passation sans vérifier le dernier propriétaire, y compris les retraits postérieurs à la copie.

## Relier le poste de mesure et les outils

La version 1.3.3 conserve les profils des versions 1.3.2, 1.3.1, 1.3.0 et 1.2.6. Avant le changement, fermer les terminaux dans la fenêtre prévue, vérifier les brouillons, les transferts et les opérations actives. Arrêter normalement le service et sauvegarder le profil, sa configuration et la version installée. Le premier démarrage construit un index supplémentaire sur les appels de délégation. Attendre la fin de la création avant de se reconnecter.

Sur Mac, la fenêtre et les autres postes interrogent le même service. Utiliser le type de processus `Standard` fourni par l’installateur. Lors d’une mise à jour, vérifier ce champ dans la définition existante avant de la recharger. Une ancienne définition `Background` peut priver les lectures de temps processeur sous forte charge. Conserver les chemins et les droits du poste. Contrôler ensuite le dernier message et les liens vers les missions depuis chaque poste autorisé.

Sur les postes qui suivent les échanges et utilisent SQLite 3.51.3 ou une version plus récente, le service garde la validation complète des transactions. Il demande la recopie passive du journal dans un fil de travail temporaire. Sur un disque occupé, les nouvelles lectures du fil peuvent attendre cette recopie. Le statut et les connexions restent disponibles. Avec une version antérieure ou si le fil de travail est indisponible, SQLite retrouve sa recopie habituelle. Ne pas déplacer une base ouverte ni séparer ses fichiers.

Une première lecture de Consommation après redémarrage peut durer plus longtemps. Lors des suivantes, le poste utilise les empreintes des appels déjà décodés. Aucun message, résultat de commande, droit ou lien vers un fil ne figure dans cette mémoire. Elle se limite aux 8 192 premières entrées admissibles de la dernière sélection et disparaît à l’arrêt. Les autres entrées restent lues à la demande. Le service vérifie toujours la propriété du fil, les demandes et le journal actuels.

Dans la configuration de chaque service, indiquer comme `measurements` l'identifiant du poste de mesure, sur lui-même et sur les postes autorisés. Ce poste doit reconnaître le droit de contrôle de l'appelant. Dans les deux sens, un rapprochement n'est accepté qu'avec un voisin de contrôle ou le poste de mesure explicitement autorisé. Si ce dernier ne possède pas le contrôle, fixer uniquement `readLinks` à vrai sur son entrée dans `peers` du poste des fils. Ce droit ne permet ni l'association, ni l'accord à distance, ni le transfert. Le poste des échanges garde son propre historique et identifie les références des missions. Une lecture de mesure n'ouvre aucun accès à un fichier de travail. Seul le poste qui sert les outils avec connexion centralisée reçoit `tools` à vrai. Son adresse HTTPS doit figurer dans la configuration des postes qui l'ouvrent. Sans association du navigateur, les mesures du bureau ne sont pas accessibles.

Appliquer d'abord la version sur le poste de mesure. Vérifier le service en lecture seule, puis les autres postes. Le journal utilise au plus les 20 000 missions retenues pour la période. Une limite atteinte est signalée. Vérifier les jetons, les prix et les comptes sur la même période que le service. Conserver les protections réseau, la connexion centralisée et l'association individuelle de chaque navigateur.

Pour l'adresse privée, le filtre `scripts/portal.mjs` lit la configuration de Caddy sur son entrée standard et rend le résultat sur sa sortie standard. Écrire dans un fichier distinct et protégé, vérifier la différence, valider dans l'environnement du service, puis recharger Caddy. Contrôler l'accueil, un favori avec sa requête, le chemin du bureau, les outils et les API. Les deux services gardent leur accès interne sur la boucle locale.

Pour revenir à la version précédente, appliquer le filtre avec `--retour` et refaire les vérifications avant de recharger. Remettre le paquet précédent et les réglages précédents après arrêt propre. Conserver le profil actuel et son registre de retraits. L'index supplémentaire est compatible avec la version 1.2.6. Vérifier les derniers échanges et la synchronisation, sans réinjecter de demande.

## Reprendre après une coupure

Lors d’une annulation avant retrait, le poste d’origine change la version qui autorise les écritures. Rouvrir le fil pour saisir la suite. Les réponses reçues pendant la pause sont rapprochées des demandes connues. Consulter la boîte du projet pour celles qui ne peuvent pas être attribuées avec certitude. Après retrait, reprendre la même passation depuis son état enregistré.

Lors du retour d’un agent sur un ancien poste, celui-ci garde dans le profil, sous `transferts`, une copie privée des lignes précédentes du seul agent. Ce fichier porte son identifiant et le suffixe `.avant-retour`. Il conserve les références aux pièces stockées sur le poste. Cette copie est remplacée au prochain retour. Elle ne sert jamais à réactiver automatiquement l’agent. Si la préparation de la copie échoue, le poste de départ garde la main.

Le service conserve les preuves de retrait dans un dossier voisin du profil dont le nom se termine par `.retraits`. Le service refuse de démarrer si le registre ne correspond plus. Conserver ce registre lors d’une restauration du profil. La copie incluse dans une sauvegarde sert au contrôle. Restaurer ensemble un ancien profil et son ancien registre peut effacer la preuve d’un départ plus récent. Si les deux ont été perdus, laisser le service arrêté et vérifier le propriétaire actuel sur les autres postes avant toute reprise.

Avant de retirer le logiciel, vérifier les opérations en cours, les transferts et les appareils à révoquer. Retirer d’abord le point d’accès, puis décharger le service et quitter la fenêtre. Garder le profil et les reçus. Une désinstallation n’annule aucune mission déjà admise. Pour un retour logiciel incompatible, conserver le dernier état en lecture seule et revenir à un exécutable qui sait le lire. Ne jamais réouvrir en écriture un ancien profil pendant qu’un autre poste en est propriétaire.

## Ouvrir une application avec un agent

Dans un fil, ouvrez le navigateur en haut ou cliquez sur un lien local du projet. Vérifiez le poste et le port. Le mode **Direct** affiche l’application sur votre appareil, y compris les échanges en direct par WebSocket. Aucune commande réseau à saisir. Le relais accepte les serveurs de développement reconnus du projet et ceux dont Bridget reconnaît le processus parent. Le serveur doit écouter localement avec le compte du poste. Les inspecteurs, les ports réservés et les chemins privés sont exclus. Une application qui change de port, de dossier ou de processus doit être rouverte.

**Partagé** ouvre une page éphémère dans un navigateur isolé du poste choisi. Utilisez ce mode pour piloter la page à deux. Les visites publiques passent par HTTPS. Une application locale garde son origine propre. Cette version ne partage ni les fenêtres habituelles du poste, ni leur session de connexion. En direct, certains sites exigeant un stockage local ou des modules chargés depuis un autre domaine ne fonctionnent pas. Une application testée doit être de confiance. La page voit ce que vous y saisissez.

Ouvrez un fil avec un agent identifié, puis choisissez **Confier à**. Le Bureau ajoute une instruction au brouillon. Relisez-la et envoyez-la. L’agent voit les libellés des commandes visibles. Il peut agir sur la page tant que la permission est active. Une capture partagée exige un aperçu et un accord distincts. Pour un contact distant, elle reste accessible quinze minutes, même après une reprise de la main. Inspectez les informations visibles avant de la joindre.

Choisissez **Reprendre la main** avant de saisir un code. Les champs privés déclarés sont protégés, y compris dans les composants imbriqués. Le Bureau ne peut pas identifier tout texte confidentiel dans un champ ordinaire. Ne confiez pas à un agent une page contenant des informations auxquelles il ne doit pas avoir accès. Après six secondes sans nouvelles de la vue, la permission expire. Un clic sans réponse n’est jamais répété. Relisez la page avant de continuer. Fermer la page met fin à la session.

Pour transmettre une erreur du projet, cliquez sur le détail sous la page ou glissez-le sur le fil voulu. Le Bureau prépare le brouillon. Une disposition enregistrée est accessible aux autres appareils depuis le poste du projet. Sa réouverture ne relance aucun site et ne donne aucun droit de pilotage.

## Utiliser le coffre du Mac

À la première ouverture du coffre ou autorisation Web, utilisez Touch ID ou le mot de passe de votre session dans la fenêtre de macOS. Cette validation vaut pour le coffre et les autorisations Web sur ce Mac jusqu’au verrouillage, à la veille, au changement de session ou à l’arrêt du service. Le mot de passe de la base KeePassXC reste distinct. Un navigateur doit toujours être associé séparément et aucun accès n’est accordé à la place de l’utilisateur. Refusez toute demande que vous n’avez pas initiée.

Dans le Bureau du Mac, ouvrez **Coffre** avec la clé en haut ou tapez `/secret` dans le message. Entrez le mot de passe, puis choisissez votre fichier KDBX. Recherchez un titre ou un groupe. Les entrées en double ou impossibles à distinguer ne sont pas proposées. Le lecteur local accepte les bases personnelles protégées par mot de passe seul, sans fichier-clé ni clé physique. Fermer la fenêtre qui a déverrouillé le coffre sur le Mac met fin à cet accès. Après douze heures d'inactivité, ouvrez à nouveau le coffre.

- **Utiliser une fois**. Vérifiez le fil, le poste et la destination. Le Bureau peut adresser une requête de lecture à un service HTTPS public, avec une clé d'accès dans l'en-tête. Il peut aussi remettre la valeur à un programme autorisé sur le poste concerné. Le programme reçoit cette valeur sur son entrée standard. Vous obtenez le code de retour. Le Bureau ne publie ni la clé ni le contenu de la réponse dans le fil.
- **Enregistrer dans KeePassXC**. Si vous collez une clé reconnue dans le message, le Bureau l'isole. Choisissez un titre unique pour l'ajouter à la racine de la base ouverte. La dernière version antérieure à un ajout reste chiffrée sur le Mac. Si le fichier a changé par ailleurs, vérifiez-le dans KeePassXC et rouvrez-le. Fermez la fenêtre du coffre pour abandonner la valeur isolée.
- **Autoriser un navigateur personnel**. Le Mac doit rester joignable et son service Bureau doit fonctionner. Dans le portail authentifié, ouvrez **Coffre** puis **Associer ce navigateur**. Sur le Mac, ouvrez la base dans Bridget Desktop, comparez les codes et cliquez sur **Autoriser ce navigateur**. Confirmez la correspondance dans le navigateur. Verrouillez le coffre du Mac ou fermez sa fenêtre. Cliquez sur **Continuer** dans le navigateur et entrez le mot de passe de la base. Confirmez chaque utilisation dans le Web. Une seule fenêtre peut déverrouiller la base à la fois. Verrouillez avant de quitter le navigateur. Après trente minutes sans activité, la session Web expire.
- **Révoquer un navigateur**. Sur le Mac, ouvrez **Coffre** et cliquez sur **Révoquer** pour le code correspondant. L’autorisation concerne le fichier choisi sur le Mac et ce profil du navigateur. Si vous effacez les données du site, révoquez l’ancienne association avant de recommencer. Utilisez uniquement un navigateur et un portail de confiance. La page qui reçoit votre saisie doit être intègre.
- **Accès ponctuel depuis le portail ou un autre poste**. Le Mac doit être allumé et joignable. Comparez le code affiché des deux côtés avant d'autoriser la fenêtre. Chaque action exige ensuite un accord distinct sur le Mac. Une fenêtre distante perd son accès après trente minutes sans activité. En cas de coupure, contrôlez le résultat sur le poste concerné avant de cliquer sur **J’ai vérifié**. Le Bureau ne rejoue pas l'opération.
- **Diffusion**. Avant de partager, cliquez sur l'écran en haut. Le texte reste caché à l'ouverture. **Afficher le texte filtré** affiche seulement des extraits de la conversation qui était ouverte. **Masquer le texte** les retire. Quittez la diffusion pour retrouver le Bureau.

Utilisez directement le coffre pour un mot de passe ordinaire. Le repérage automatique ne reconnaît pas toute valeur privée et ne couvre pas les images, les pièces ou le presse-papiers du système. Ne partagez que la fenêtre du Bureau. Les autres applications et les dialogues du système restent en dehors de son contrôle. Choisissez un service et un poste de confiance. Verrouiller interdit le prochain usage, mais ne peut pas retirer une valeur déjà transmise.

Le contrat d'installation et les cas à vérifier figurent dans [le parcours du coffre](../../specs/351-keepassxc-diffusion/quickstart.md).

### Contrôle du Bureau du Mac depuis le Web

Dans l’application du Mac, ouvrez **Paramètres > Appareils**. Sur la ligne du navigateur déjà associé au portail authentifié, activez **Contrôle complet du Mac**. Vérifiez le nom du navigateur, son portail et sa dernière activité avant de valider sur le Mac avec Touch ID ou le mot de passe de votre session si macOS vous le demande. Cette validation ne déverrouille pas le coffre. En cas de doute, retirez l’association et créez-en une nouvelle. Actualisez le navigateur. Vous pouvez alors gérer la clé Silenio, les appareils et les transferts du Mac dans le portail habituel.

Le droit est désactivé par défaut. Le retirer sur le Mac bloque la commande suivante, même dans un onglet ouvert. Une nouvelle association, même sous le même nom, ne récupère aucun droit. Le portail authentifié conserve une preuve privée par navigateur et par destination. Le Mac contrôle cette preuve à chaque opération. Le portail fait partie des services de confiance. La clé Silenio transite par le portail et la liaison privée vers le Mac, qui la vérifie et la conserve. Le coffre garde sa propre autorisation. Le terminal reste dans l’application.

### Réponses externes avec Silenio

Dans un fil protégé, joignez un extrait en texte brut ou citez un passage. Par défaut, cliquez sur Envoyer pour relire le texte après masquage, puis choisissez le modèle de votre abonnement Claude sur le poste du fil. Si une information sensible reste visible, revenez au brouillon. Une détection automatique peut manquer un nom, même quand d’autres éléments ont été remplacés.

Dans **Paramètres > Silenio > Protection > Envoi du texte anonymisé**, vous pouvez choisir un modèle pour envoyer sans relecture. Ce choix est propre à ce navigateur ou à cette installation et au poste sélectionné. Pour rétablir la vérification, sélectionnez **Relire et choisir le modèle à chaque envoi**. Le masquage reste obligatoire. En cas d’échec, rien ne part.

Le poste du fil envoie uniquement le texte traité, sans transmettre la conversation à l’agent habituel. Chaque réponse part d’une session neuve, sans outils. Le modèle ne va pas chercher les documents sur disque. Un lien ne fournit pas son contenu. Les pièces non textuelles et les références locales sont refusées. En mode jetons, Silenio rétablit les valeurs sur le poste du fil. En mode biffure, le masquage est définitif. Un échec ne provoque aucun renvoi automatique.

### Silenio sur un projet

Activer Silenio sur un projet métier ou un répertoire impose son masquage aux échanges du Bureau dans ce projet, y compris les fils existants et les modèles locaux. Un dossier, un agent ou une conversation peut renforcer le profil et choisir la biffure définitive. Les dictionnaires et les exceptions restent ceux du projet. Les anciens réglages contradictoires restent enregistrés et sont ignorés pendant la protection.

Le Bureau refuse la remise ordinaire à un agent avec outils, y compris les délégations et les messages en attente. La réponse isolée ne reçoit que le texte masqué. Les pièces non lisibles en texte sont refusées. Cette règle ne retire pas les accès d’un programme déjà lancé hors du Bureau et ne rappelle pas un document antérieurement transmis.
