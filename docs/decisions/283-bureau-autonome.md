# 283. Client de bureau autonome sur macOS

Décision du 20 décembre 2026. Statut proposé pour intégration.

## Contexte

François veut garder la conversation, ses brouillons et ses outils de projet quand une intégration manque. Les permissions, quotas, reprises et délégations existent dans Bridget. Le précédent relais du bureau a disparu.

## Décision

Le bureau possède sa fenêtre et ses données locales. La liaison native est un exécutable facultatif qui réutilise la bibliothèque de communication et les contrôles d'admission. Les vues de la console partagent leurs modules de présentation. Kairn, Iris et le moteur local s'activent séparément. La synthèse reste dérivée de la question et de la réponse finale.

## Conséquences

La distribution macOS inclut sa liaison, sans remplacement du daemon. Les mises à jour de sécurité du moteur de rendu suivent celles du paquet. Une incompatibilité de protocole doit laisser les données locales lisibles. Un changement de machine ne transfère ni terminal ni dossier. Les pages externes n'ont pas accès aux opérations du bureau.

Un profil d'installation conserve une identité de bureau par dépôt Git commun ou dossier indépendant. Un verrou exclut les connexions concurrentes à la même adresse. L'identité et les reçus de la liaison restent sur le poste. Une panne entre la remise et la confirmation de réception se résout par relecture des reçus. Une admission non prouvée laisse une issue à vérifier, sans remise automatique. L'effacement des données privées du poste fait perdre ces possibilités de reprise.

Le consentement à une passation et celui au partage de la référence Kairn restent distincts. Les détails de travail d'un agent ne peuvent pas décider à la place de l'utilisateur. La confirmation d'une permission concerne une commande et des effets précis, relus au moment du choix.

## Navigateur et application Mac (24 décembre 2026)

Décision de l'utilisateur : le navigateur doit permettre la même chose que l'application Mac. Les deux passent par le même service, sur le même poste. La liste des commandes distantes était un choix de prudence, pas une limite technique.

- Un navigateur associé peut arrêter un agent, nommer un conseiller, accorder une autorisation, changer de compte, gérer les projets, les agents et les réglages.
- Chaque geste qui arrête, autorise ou lance demande une confirmation dans la page. Une question laissée ouverte est annulée après trois minutes.
- Le choix d'un dossier passe par une liste limitée aux dossiers personnels et aux volumes du poste.
- Choix de l'utilisateur : l'accès complet et la gestion des appareils se font aussi dans le navigateur. Seul le terminal reste dans l'application du poste.
- L'enregistrement par code est l'unique confirmation d'un navigateur. Il est prolongé d'un mois à chaque visite. Un appareil perdu se retire depuis un autre écran.
- L'accès complet appartient au poste. Un agent lancé depuis le web reçoit les mêmes droits que depuis le Mac, sur la machine où il travaille.
- Un test compare la liste de la fenêtre à celle du navigateur. Une nouvelle commande absente du navigateur le fait échouer.
