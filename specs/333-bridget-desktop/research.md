# Vérifications qui déterminent le plan

## Une console web peut-elle porter seule le bureau ?

L'ancien client avait un relais retiré lors de la spécification 089. La console actuelle distribue la coque et les paramètres (crates/bridget-daemon/assets/console/index.html). Les vues mobiles authentifiées (crates/bridget-daemon/src/mobile/http.rs) ont une portée propre. Ni un accès au terminal courant, ni le stockage hors ligne avec une identité de propriétaire de mission ne découlent d'une page de console. Décision de garder les modules de présentation communs et un client indépendant.

## Peut-on utiliser une simple commande sans session ?

Essai de lecture depuis un dossier séparé le 20 décembre. La liste de tâches répond, le détail retourne identity_not_found. Le lancement interactif générique demande un terminal tmux (wrapper.rs, fonction launch). La bibliothèque sait enregistrer le client, obtenir sa preuve et vérifier les appels auxiliaires (connect_and_register_at, communication/client.rs, mcp.rs). Décision de réutiliser cette voie dans un exécutable facultatif, sans rôle humain forgé ni session empruntée. Les actions de l'utilisateur passent par les commandes humaines. Les contrôles d'admission du daemon s'appliquent même en local.

## Quel catalogue fait foi ?

Le catalogue simple refuse plus de 128 options dans cli.rs. La lecture observée, sans rafraîchissement forcé, a répondu sur ce Mac avec 499 options et 54 observations de connexion. Il s'agit d'un échantillon de dimensionnement, pas d'une promesse de disponibilité. Le bureau utilise les options observées, les restrictions de chaque compte et les limites rapportées. Les spécifications 321 et 325 confient les bascules à Bridget. Un agent existant ne change pas de moteur par réception d'un simple message.

## Indépendance

Les commandes du projet et le pont facultatif 323 exposent les données Kairn. Iris expose son statut. Sa règle de publication actuelle exige Kairn (agents.rs, contrôle de publication). Le bureau doit fonctionner quand ce lien est coupé et exposer fidèlement les prérequis que chaque outil applique à ses propres actions. Il ne conduit pas une livraison à la place d'Iris.

## Poste, modèles et dépendances

L'environnement dispose du paquet Electron arm64, de Node avec SQLite, des distributions des six modules et de voix locales. La lecture des modèles Ollama sur la boucle locale a réussi. La synthèse ne reçoit pas les outils, les journaux ou les instructions cachées. Le texte final ne peut ni modifier le projet ni appeler une commande. Les recommandations locales de recherche du poste sur la sécurité, les tests, la conception et la minimisation s'appliquent.

Le guide [sécurité d'Electron](https://www.electronjs.org/docs/latest/tutorial/security) motive l'isolation du rendu, la validation de l'appelant, le contrôle des navigations et la séparation des pages externes. Le [contrat de dialogue](https://docs.ollama.com/api/chat) et les [sorties structurées](https://docs.ollama.com/capabilities/structured-outputs) donnent le format des échanges locaux. Aucun service de langage hébergé n'est requis pour synthétiser.
