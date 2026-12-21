# Bridget Desktop sur le Mac

L’application conserve les conversations sur le Mac. On peut travailler avec un modèle local dès qu’Ollama répond. Les trois liaisons facultatives se règlent ensuite, projet par projet. Le programme ne lance ni installation de modèle ni mission à l’ouverture.

## Premier échange

1. Ouvrir un dossier avec ⌘O. Créer un profil local et choisir un modèle conversationnel déjà installé. Pour utiliser un agent du réseau, ouvrir les paramètres avec ⌘, et activer Bridget dans **Projet et liaisons**.
2. Choisir un agent à gauche. Écrire dans le champ en bas du fil. Entrée envoie, Maj+Entrée insère une ligne. Pour ouvrir un fil distinct avec le même agent, utiliser ⌘N. Cette action ne lance aucun agent.
3. Le clic droit sur l’agent et le clic sur son nom en tête de conversation ouvrent sa fiche. On peut y modifier son nom, son groupe, son mandat et ses réglages locaux. Un rattachement conserve l’identité de la session distante. La fiche du bureau ne change pas les réglages d’une session préexistante.
4. Chercher avec ⌘K. Les conversations archivées restent accessibles dans **Conversations**. Rouvrir un échange avant d’y écrire. La recherche d’anciens messages utilise un index local et renvoie quarante lignes à la fois.

## Choisir une exécution

Le bouton en bas à droite de la saisie ou ⌘⇧M ouvre le sélecteur. Laisser l’abonnement automatique pour que Bridget choisisse à l’admission. Le bureau affiche les fenêtres de quota connues et la date du relevé. Un quota inclus à zéro peut coexister avec des crédits. Le bureau n’accorde aucune dépense supplémentaire.

Si seuls les quotas sont indisponibles, les modèles restent consultables. Un quota absent ne vaut jamais zéro. La flèche d’actualisation du sélecteur relit les modèles et les abonnements sans envoyer le message ni modifier le brouillon. Une ancienne lecture en échec ne peut pas retirer le nouveau relevé. En cas de changement, le reçu distingue le choix demandé, les changements signalés et les informations que Bridget a effectivement confirmées.

Le bureau compte chaque abonnement une fois, même si plusieurs machines utilisent sa réserve. Ouvrir « Quota commun » pour retrouver ces connexions. Les homonymes affichent leur machine dans le menu. Si Bridget ne confirme aucun rattachement unique, la connexion reste séparée et sans pourcentage. Le choix manuel demande une connexion précise et conserve le réglage de machine.

Le tableau des comptes indique ce qui reste dans chaque période connue. Survoler un pourcentage pour retrouver la date du relevé et le renouvellement annoncé. Un compte épuisé ne se sélectionne pas manuellement. Sans contrainte stricte, Bridget peut rechercher un autre compte compatible. Imposer une machine ou cocher **Imposer ce modèle** demande une justification et empêche cette bascule. **Attendre le renouvellement du quota** demande une reprise à la recharge si le service la permet. Le bureau ne relance jamais une seconde mission pour contourner un quota.

Les valeurs générales d’**Exécution** s’appliquent aux projets qui en héritent. Les réglages du projet puis de la fiche ont priorité. Un choix au-dessus de la saisie s’applique au prochain envoi. Un changement de destinataire persiste dans le fil jusqu’au retour ou au prochain changement. Les restrictions du projet restent applicables.

- **Profil géré par Bridget**. Le mandat accompagne la demande. Un profil permanent permet de continuer une mission encore disponible. La conservation du profil dans le bureau n’assure pas une session distante permanente.
- **Agent rattaché**. Le message rejoint une présence du répertoire. Pour changer de machine ou de moteur, préparer la suite avec un profil géré. Les travaux déjà lancés restent auprès de leur propriétaire.
- **Profil local**. Le modèle sélectionné reçoit les messages de ce profil et les pièces explicitement jointes. Aucun outil du Mac n’est donné au modèle.
- **Lecture** demande un examen. **Modification** demande un travail de développement dans le périmètre autorisé. Un dossier Git isolé peut être choisi. Les droits du service et les confirmations restent applicables. Le sélecteur ne propose pas de niveau d’accès qu’il ne pourrait pas appliquer.

Les droits de déléguer se consultent dans **Répertoire Bridget** ou **Paramètres > Projet et liaisons > Autorisations du bureau**. Vérifier le dossier et la portée. Pour demander un changement ou un retrait, lire la confirmation séparée de Bridget. Entrée confirme et Échap annule. Le dernier accord enregistré sur ce Mac et les capacités que le service annonce actuellement sont présentés séparément. La restriction de lecture du projet reste prioritaire.

La passation présente l’extrait modifiable et les pièces prévues. Si l’extrait est décoché, le bureau ne transmet pas les anciens messages, même quand seul le moteur change. Un agent rattaché peut déjà avoir son propre historique. Confirmer la passation n’envoie rien. Le prochain envoi reste à votre initiative. Les fichiers non joints et le terminal restent sur le Mac. Le retour ne relance aucun ancien message. Le canal de message distant reçoit du texte. Les images nécessitent un modèle local acceptant les images.

## Suivi et reprise

**Déléguer** ouvre une demande séparée. Le texte en cours dans le fil ne fait pas partie du mandat. Les sous-agents connus apparaissent sous leur agent. Pour un travail confié par un collaborateur, le panneau précise qui l’a lancé. Lui écrire directement rattache sa session sans lui transférer la propriété de la mission.

**Intervenir** adresse une précision à l’agent du tour en cours. Avant de transmettre, le bureau vérifie que la mission, le tour et le destinataire correspondent encore au reçu. La réponse de Bridget indique la prise en charge, le refus ou l’incertitude. Une prise en charge ne confirme pas la lecture. La décision et les étapes déjà reçues restent visibles.

Un envoi, une admission, une remise et une réponse sont des événements distincts. **Vérifier** relit la preuve disponible. À la réouverture, le bureau recherche le reçu du même projet et du même tour. En l’absence de preuve, conserver la demande et consulter son reçu avant toute décision. Ne pas redemander le même travail. Une réponse non corrélée reste dans la boîte du projet. Les décisions humaines montrent l’action avant confirmation. Échap annule la confirmation.

Déplier la durée pour lire les étapes publiques. La première lecture porte sur les 200 dernières entrées du journal de l’agent. La suite reprend à la séquence indiquée par Bridget. Le bureau ne conserve que les opérations de ce message, dans la limite des 120 dernières. Une réponse peut arriver sans journal exploitable. Les raisonnements privés restent exclus. Une commande affichée reste du texte. Les heures de réception sur le Mac et la durée de travail signalée par Bridget peuvent différer. Les fichiers, les changements Git et les pages s’ouvrent à droite. Le terminal interactif se trouve sous la saisie. Il agit sur ce Mac, même si la mission est distante.

## Réponse courte et écoute

Dans **Réponses et écoute**, choisir un modèle local, les consignes et une voix du Mac. La rédaction facultative reçoit la question et la réponse publique. La réponse intégrale reste consultable. Vérifier l’original avant une décision importante. Une reformulation peut se tromper, même si les nombres ont été vérifiés. Si le moteur ne répond pas ou si le texte court est refusé, la réponse d’origine reste disponible. L’écoute utilise les voix installées sur le Mac. Pendant la préparation, cliquer sur la croix empêche le démarrage du son. En cours de lecture, la pause, la reprise et le déplacement dans le texte audio restent accessibles.

## Liaisons et données

- **Bridget** fournit l’annuaire, les modèles, les comptes, les missions, les questions et les reçus. Le lien vers la console donne accès aux fonctions d’administration. Les données de placement viennent du service.
- **Kairn** fournit les tâches, les connaissances, les décisions et les pièces disponibles. Un rapprochement par les mots du titre est une proposition à confirmer. Actualiser relit la source. Les livrables attendus et les preuves déjà déposées apparaissent séparément. Cliquer sur **Avant** ou **Après** charge une image depuis le projet. Un second clic sur l’image passe en taille réelle. Chaque pièce est vérifiée puis son fichier temporaire retiré. Le message reste inchangé. Délier retire la référence locale. Seule l’option de partage joint la référence à une nouvelle mission. Changer la tâche partagée ou retirer le partage empêche de poursuivre une session qui avait reçu une autre référence. Le bureau n’écrit pas de compte rendu dans Kairn.
- **Iris** indique la branche et l’état de publication du dossier. Les actions de livraison et leurs conditions restent sous le contrôle d’Iris.

Désactiver une liaison conserve ses références locales et les autres fonctions du bureau. Les échanges, les pièces et les réglages sont dans `~/Library/Application Support/Bridget Desktop`. Avec la liaison active, les identités et reçus privés complémentaires sont dans `~/.cache/bridget-core/desktop-inbox` dans la configuration standard. Ne pas effacer ces dossiers pour rétablir une connexion. Pour une sauvegarde, quitter le bureau, préserver les permissions et conserver les deux ensembles. Les copies contiennent des données de travail.

## Construction locale

Prévoir macOS, les outils de ligne de commande Xcode, Rust selon le fichier du dépôt, Python 3, Node 24 ou ultérieur et rsvg-convert. Les six distributions du dépôt privé modules-prives doivent être construites. **BRIDGET_MODULES** désigne la racine de ce dépôt. Le script contrôle leurs versions et leurs empreintes avec `modules.json`. Les fichiers assemblés restent hors Git. Une première installation des dépendances nécessite les registres ou un cache disponible.

Depuis le dossier de l’application, avec les chemins locaux adaptés au poste, exécuter les commandes suivantes.

```sh
export BRIDGET_MODULES="/Users/moi/Nextcloud/10.Scripts/77.modules-prives"
cd "/Users/moi/Nextcloud/10.Scripts/64.bridget/apps/bridget-desktop"
npm ci --ignore-scripts --no-audit --no-fund
node node_modules/electron/install.js
npm run lint
npm test
npm run build
```

Pour tester la mise en paquet sans attendre une compilation optimisée, utiliser `npm run assets` puis `node scripts/package.mjs --verification`. La liaison de développement est assemblée dans `dist/verification/Bridget Desktop.app` avec un identifiant distinct. Réserver cette copie aux essais isolés. L'option `--assembler` seule réutilise le binaire du profil choisi. Vérifier qu'il correspond aux sources avant de l'utiliser.

La commande de construction passe par le gestionnaire de caches de Bridget et assemble une application signée localement. Le contrôle de signature vérifie son intégrité sur ce poste. La distribution hors de ce Mac demanderait une identité de distribution et une notarisation.

## Vérification et installation

Le banc d’essai utilise un profil temporaire et un service Bridget local isolé. Le catalogue et les questions du parcours graphique sont des données de test. L’essai natif vérifie la remise et la reprise avec le véritable exécutable. Pour utiliser un autre chemin du programme Bridget, définir **BRIDGET_TEST_CLI**. Le test avec un moteur local envoie exclusivement des exemples au service local. La commande de journal lit un flux de test déterministe. Une seconde vérification utilise une présence réelle du service isolé qui ne publie aucun journal.

```sh
BUNDLE="$PWD/dist/Bridget Desktop.app"
codesign --verify --deep --strict "$BUNDLE"
node test/native.mjs "$BUNDLE/Contents/Resources/bridget-desktop-link"
DESKTOP_EXECUTABLE="$BUNDLE/Contents/MacOS/Bridget Desktop" npm run e2e
DESKTOP_TEST_LOCAL="qwen2.5:7b" DESKTOP_EXECUTABLE="$BUNDLE/Contents/MacOS/Bridget Desktop" npm run e2e
```

Pour une première installation, ne pas fusionner deux paquets existants. Pour une mise à jour, quitter le bureau, sauvegarder la version en place et la déplacer avant la copie. Ne pas remplacer un autre logiciel.

```sh
DEST="$HOME/Applications/Bridget Desktop.app"
test ! -e "$DEST" && ditto "$BUNDLE" "$DEST" &&
  codesign --verify --deep --strict "$DEST" &&
  open "$DEST"
```

Après vérification de l’exécutable installé, déclarer l’installation à l’outil d’entretien depuis la racine du dépôt.

```sh
cd "/Users/moi/Nextcloud/10.Scripts/64.bridget"
python3 scripts/build.py installed --target "$PWD/target" --binary "$HOME/Applications/Bridget Desktop.app/Contents/Resources/bridget-desktop-link"
```

Pour le retrait, quitter l’application et déplacer uniquement le paquet **Bridget Desktop.app** dans la Corbeille. Les conversations restent sur le Mac. Le retrait n’annule aucune mission déjà admise.
