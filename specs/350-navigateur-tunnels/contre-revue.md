# Contrôles de la navigation

La revue du plan a demandé de prouver le propriétaire du port et de la connexion, la portée du canal, les limites de chaque mode, la réconciliation après une perte de réponse et l'identité de l'agent. Le contrat, les essais du portail et les essais de processus couvrent ces demandes. Une adresse écrite dans un message ne devient jamais une destination réseau autorisée.

La revue du code a montré cinq défauts. La vérification finale a confirmé leur correction et fait découvrir un sixième cas.

- Une saisie privée dans un composant imbriqué pouvait passer. Test en échec avant correction. Le garde démarre avant la page et surveille aussi les composants fermés créés par script. Les paiements déclarés, les mots de passe et les codes temporaires sont couverts. Les libellés et les erreurs restent des données de la page, à relire avant partage.
- En cas d'échec de lecture, la reprise restait inaccessible. L'action de retrait reste disponible quand l’agent pilote. L'essai entre postes interrompt une lecture puis reprend la main.
- Un geste pouvait passer après une vérification asynchrone ou pendant la reprise. Le contrôleur vérifie encore le titulaire, son droit et la génération au dernier moment. La main revient après la fin des effets déjà engagés. Un navigateur bloqué est fermé au bout de quatre secondes côté agent, huit côté utilisateur.
- Une fermeture de tuile pouvait conserver la permission. L’essai ferme la page pendant le retour de l’accord. Aucun ordre supplémentaire n'atteint le brouillon. Une disposition enregistrée conserve la place de la tuile, jamais la page ou la commande.
- Une fermeture pendant l’attente pouvait rouvrir le contrôle. La fermeture est définitive. Une réponse arrivée après abandon ne peut plus réarmer le contrôleur. Toute action exige la présence de l'appareil depuis moins de six secondes.
- Le titulaire ne pouvait pas s'identifier dans un formulaire intégré. Reproduit dans un cadre avec mot de passe fictif. La vérification se fait maintenant dans le document qui a le focus. Le titulaire peut y saisir son code. L'agent ne peut ni le lire ni écrire à sa place.

Les captures offertes explicitement au contact sont indépendantes de la main et limitées à quinze minutes. Un fichier que le contact a déjà reçu ne peut être repris à distance. Le relais n'autorise aucun accès à la fenêtre ordinaire du poste. Une page hostile qui imite une saisie ordinaire reste hors des garanties de détection. N’y entrez pas de secret.

Le changement du répertoire d'un serveur vivant faisait survivre le relais sur le même port. La vérification du processus contrôle désormais aussi le répertoire avant le premier octet. Le test négatif est devenu passant sur les deux systèmes.

Les essais du portail et de la fenêtre native chargent une même application témoin. Les mesures de cadence portent sur les animations exécutées par l'appareil en mode direct. Elles ne mesurent ni la fréquence des images distantes en mode partagé ni les performances de tout site. Les relevés et les sept paires de vues sont rattachés au suivi de livraison.
