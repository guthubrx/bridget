# Identité durable et transfert du mainteneur

Décision validée le 30 décembre 2026. Décision de François de conserver une adresse fixe pour chaque agent créé et de transférer le rôle de mainteneur par un clic droit et une confirmation unique.

## Constat

Une reprise de la même conversation crée aujourd'hui une nouvelle mission, une nouvelle instance et une nouvelle adresse d'agent. Le contrat dans `native_session_resume.rs` prévoit expressément ce changement. Trois reprises successives d'une même conversation l'ont confirmé en production. Le mandat de maintenance est resté sur l'une des adresses précédentes.

## Décision

Une nouvelle mission indépendante crée son propre agent. La reprise explicite d'une conversation existante conserve le même agent. Les missions, instances de processus, données de session fournisseur et reçus restent distincts et corrélés à leurs identifiants propres. Une reprise ne doit jamais adopter un agent d'une autre conversation ou un processus encore actif. Les anciennes adresses et leurs preuves restent consultables. Pour une conversation ancienne dont une adresse précédente porte un mandat actif, la reprise vérifie cette filiation et conserve cette adresse lorsque le mandat identifie un titulaire unique.

La migration est faite en deux livraisons. La première prépare les lecteurs et les contrôles de génération, sans produire de doublon d'adresse dans la table historique. La seconde autorise plusieurs missions closes avec la même adresse, tout en interdisant deux missions actives de cette adresse. Le retour de version compatible est alors la première livraison. Le programme réutilise la commande native de relance d'un agent arrêté sur une nouvelle mission, jamais le bail de la mission précédente.

Le Bureau propose « Transférer le rôle de mainteneur » dans le menu contextuel de l'agent choisi. La confirmation affiche l'ancien et le nouveau porteur. Le service humain applique une seule opération transactionnelle contenant les révisions attendues. Il révoque le droit précédent et accorde le même périmètre et mandat à la cible. Un reçu durable conserve la décision et ses références. Une erreur laisse l'ancien titulaire actif. Quand un autre mandat ne peut pas être isolé dans le modèle actuel, le service indique le conflit avant la confirmation. Les déclarations de rôle sans mandat humain ne constituent pas une désignation.

## Conséquences

Les opérations courantes liées à une adresse sélectionnent la mission active ou la dernière mission admise. Les opérations historiques conservent le numéro de mission et la génération attestée. Les agents distincts ne partagent pas d'adresse. Les mandats sont conservés lors d'une reprise du même agent. Le transfert utilisateur ne modifie aucun autre mandat ni les missions et reçus historiques.
