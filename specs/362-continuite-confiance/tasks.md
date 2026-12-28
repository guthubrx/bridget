# Programme 362, en cours

Chemins du Bureau depuis apps/bridget-desktop, du cœur depuis crates/bridget-daemon/src. Cocher uniquement sur preuve. Les étapes 1 à 6 peuvent progresser hors production pendant le gel. L'acceptation de chaque étape exige un contrôle de sa version réellement active.

## 0. Stabilisation
- [x] T001 [US12] Contrôler le candidat 1.4.109, la base Git, le paquet, les gardes et les versions actives avec scripts/deploy-fleet.py.
- [x] T002 [US04] Pérenniser dans test/sleep.test.mjs le témoin Monuments avec annulation, pièce, refus, contexte, brouillon suivant et contrôle du nombre de départs.
- [ ] T003 [US12] Activer et vérifier par cible via scripts/deploy-fleet.py, vérifier retour, fils fictifs, compatibilité et accès au tableau des réveils. Gel levé par François le 28 décembre à 20 h 21. Clôturer après vérification sur les cibles autorisées.

## 1. Transmission
- [x] T004 [US01] Injecter une panne entre création de la reprise et fermeture du refus dans test/sleep.test.mjs. Vérifier également file pleine et reçu tardif.
- [x] T005 [US01] Rendre les écritures de reprise indivisibles dans main/actions.mjs et main/waiting.mjs. Conserver ordre, projet et correspondance des tentatives.
- [x] T006 [US01] Vérifier dans main/store.mjs et test/remise-stricte.test.mjs la réouverture, les doublons, les intentions identiques distinctes, le changement de cible et les reçus contradictoires. Compléter avec deux liaisons réelles dans test/charge-remise.mjs et une rafale à la limite du moteur.
- [x] T007 [US02] Mesurer les neuf délais et le 99e centile dans main/tracer.mjs avec effectif, échecs et absence de contenu sensible.
- [x] T008 [US02] Dans main/bridge.mjs et delivery_spool.rs, réutiliser les liaisons, réserver la capacité interactive et vérifier les seuils à vide, sous charge et à la reconnexion.
- [x] T009 [US03] Éprouver dans main/piece-delivery.mjs et test/pieces.test.mjs l'intégrité, le retrait de droits et la limitation de destination lors d'une reprise.
- [x] T010 [US03] Contrôler transport et stockage privé dans delivery_spool.rs et main/store.mjs, rétention, accès et refus des preuves incomplètes.

## 2. Continuité et interface
- [x] T011 [US04] Vérifier dans main/actions.mjs les reprises avec évolution des choix, saturation, coupure, redémarrage et validation du contexte, outils et décisions inclus.
- [x] T012 [US05] Éprouver avec test/turns.test.mjs l'ordre immédiat, le tour périmé, le refus explicite et l'absence de mise en file implicite.
- [x] T013 [US05] Adapter main/actions.mjs et renderer/composer.mjs pour interrompre uniquement le tour désigné sur preuve, avant toute nouvelle demande.
- [x] T014 [US05] Vérifier renderer/conversation.mjs et renderer/receipts.mjs, chronologie, heures, sélection, sous-agent, états vides et navigation sur Mac et portail.

## 3. Identité
- [x] T015 [US06] Dans main/branches.mjs, main/bridge.mjs et desktop_link.rs, garantir un rattachement durable indépendant du parent avec réservation après archivage, tests de collision et de redémarrage.
- [x] T016 [US06] Vérifier la réception hors ligne et le réveil de l'identité autorisée dans delivery_spool.rs et wake_schedules.rs.
- [x] T017 [US07] Gérer dans daemon/specialist_requests.rs les quatre distributions, suppléance, remplacement et trace des destinataires, sans accès rétroactif.
- [x] T018 [US07] Éprouver la révocation en cours de remise, la délégation bornée, la distribution collective, les consultations contradictoires et le partage de charge dans daemon/specialists222_tests222.rs.

## 4. Distribution
- [x] T019 [US08] Qualifier le lot existant br-20261228-modele-refuse dans daemon/native_delegation.rs et provider_limits.rs, y compris les contraintes imposées.
- [x] T020 [US08] Vérifier conjointement capacités, modèle, coût, compte, ressources, droits, version, dossier et pièces dans main/bridge.mjs et daemon/native_delegation.rs.
- [x] T021 [US09] Contrôler les projets et dossiers isolés de toutes les étapes requises avant lancement dans daemon/native_graphs.rs.
- [x] T022 [US09] Tester une panne partielle, les branches facultatives et la reprise ciblée sans doublon dans daemon/native_graphs/.

## 5. Autonomie
- [x] T023 [US10] Dans main/branches.mjs et main/thread-removal.mjs, préparer un inventaire de migration, les dépendances et une simulation sans suppression.
- [x] T024 [US10] Dans test/branches.test.mjs vérifier export autorisé, continuité, réveil, réception et retour sur un profil fictif après redémarrage.

## 6. Exploitation et qualification
- [x] T025 [US11] Vérifier dans wake_schedules.rs et wake_schedules_tests.rs l'expiration, l'absence de répétition, les budgets mesurés et l'absence de modification des anciens rappels.
- [x] T026 [US11] Avec scripts/incident-sentinel.py éprouver la propriété, échéance et extinction des seules commandes gérées locales et distantes. Relevé sans arrêt des orphelins de plus de six heures.
- [x] T027 [US11] Contrôler scripts/build.py et scripts/post-delivery.py sous pression disque, préserver résultats, services et travaux en cours.
- [x] T028 [US12] Rendre les onze familles de qualification récurrentes dans .github/workflows et les tests existants. Joindre mesures et écarts, bloquer les régressions.
- [x] T029 [US12] Contrôler les versions disponibles et actives dans scripts/deploy-fleet.py et leur présentation dans le Bureau. Éprouver la compatibilité ascendante et le retour.
- [x] T030 [US12] Confronter les douze critères aux preuves du code et des essais, consigner les écarts dans specs/362-continuite-confiance/tasks.md et préparer les vérifications par étape.

## Point de contrôle local du 28 décembre

Les cases cochées attestent les contrôles ciblés du code local. Aucun changement actif sur le parc au titre de ce programme. Tests du Bureau en environnement isolé, 685 réussis sur 685. Les 38 contrôles ciblés du moteur avant extension de la lecture exacte ont réussi, dont réouverture et conservation des réponses. T007 et T008 partiels, mesures locales et saturation de consultations. T010 partiel, protection des bases et journaux. T012 vérifié sur tour interrompu, tour terminé, changement de tour, refus et absence de confirmation. T013 partiel, interruption ciblée sur connexion compatible, refus explicite sinon. T014 partiel, contrôle visuel sur données fictives. Les mesures de remise en production restent à établir.

T015 vérifiée en développement. Réservation propre à chaque profil par le maître, sous contrôle du projet, de la génération et de l’opérateur. Archivage sans réattribution, restauration, collision, perte du reçu, concurrence et redémarrage testés. Deux projets fictifs, parent et clone avec deux adresses différentes. Registre lent isolé des envois et des confirmations. La réception durant le sommeil reste dans T016.


Sur horloge simulée, après repos et pour douze envois groupés, aucune consultation du registre dans les 100 premières millisecondes avant modification. Après modification, une consultation suffit aux douze reçus déjà présents, sans renvoi. Une réponse tardive ne fait plus reculer un reçu confirmé. Ces contrôles ne mesurent pas la durée réelle du transport. La recherche d'un état dans le registre exige une enveloppe unique avec le même auteur, la même cible, le même identifiant et le même texte. Une requête isolée confirme les cinq cas de collision et de correspondance. Le contrôle suivant porte sur les volumes supérieurs à la fenêtre du registre. Les délais sur les liaisons réelles restent à établir.


Au-delà de la fenêtre de 200 échanges, la relecture ciblée du Bureau a échoué avant modification. Elle retrouve le reçu sur simulateur sans renvoi après modification. Un autre auteur, un retrait de profil, une autre empreinte, une adresse ou une référence différente et un ancien moteur sans preuve laissent la remise incertaine. La vérification régulière des demandes est indépendante de la liste à l'écran. Les 247 demandes ouvertes du témoin ont été contrôlées malgré des ajouts continus et une lecture interrompue, sans dépasser vingt consultations par passage. Le lecteur ne prend jamais une confirmation de remise pour une preuve de travail.

### Contrôle local des intentions et des délais

Deux liaisons avec un même moteur privé, sur le Mac. Les 24 gestes volontaires dans le même fil ont chacun une remise vérifiée. Les trois réponses du destinataire fictif ont rejoint leur demande. Dans chaque scénario, une deuxième soumission de la même clé a retrouvé la réponse du moteur, sans seconde livraison. La même clé avec du texte modifié a été rejetée. Les 12 cas de consultation du registre lors d’un refus de doublon ne valident plus la deuxième intention à partir du reçu de la première.

Sur 100 messages au repos puis 100 avec quatre consultations concurrentes par message, le temps de remise au 95e centile atteint respectivement 57,8 et 48,2 ms, pour un objectif de 300 ms. Au 99e centile, 96,7 et 82,4 ms. Les quatre remises supplémentaires avec 400 ms de retard injecté dans la lecture du journal ont toutes abouti. Aucun échec sur ces 204 messages. Une seule campagne locale ne permet pas de déduire que les consultations accélèrent la remise. Les confirmations du Bureau ont toutes été contrôlées indépendamment. Qualification sur le réseau et à la reconnexion encore ouverte.

Le premier test de saturation supposait que les places ne se libéraient jamais entre deux offres. Le lecteur a pris la première demande après le premier refus, libérant une place pour la consultation suivante. Le nouveau test fixe le départ effectif de la première lecture avant les quatre suivantes et vérifie le refus de la cinquième pendant que les commandes passent.

Qualification T006. Les 43 contrôles du moteur et les deux tests d’intégrité passent après synchronisation de la saturation du lecteur. Sur deux liaisons locales de test, les 204 remises sont confirmées. Au repos puis avec quatre lectures concurrentes, 95 % des messages arrivent en 51,4 puis 58,9 ms au plus. Le Bureau observe 99 % des confirmations en 160,2 puis 170,4 ms au plus. Ces mesures excluent le réseau distant et le temps de réponse du modèle. La série séparée de 24 intentions identiques dans un fil vérifie la distinction entre nouveau geste, nouvelle lecture d’un reçu et changement de contenu.

### Reconnexion et protection des données

T007. Les mesures distinguent réaction, stockage, reçu local, aller et retour entre postes, reçu distant, début du travail observé, rafraîchissement, ouverture et reconnexion. La qualification vérifie les centiles, les échecs et les données manquantes sur horloge contrôlée. Dans le navigateur isolé, trois clics, deux ouvertures, deux rafraîchissements et un retour en ligne confirment que les événements sont bien mesurés. Cet échantillon ne suffit pas à valider les objectifs de performance de la flotte.

T008 partiel. Les quatre lectures simultanées laissent deux connexions réservées au fil et à la vérification. Entre deux services de test authentifiés sur la même machine, 100 dépôts au repos et 100 sous charge sont confirmés. Révocation, arrêt du destinataire puis reprise vérifiés. Ce test isole le transport du temps de démarrage d'un agent. La qualification du réseau réel reste ouverte.

T010. Vérifications sur fichiers privés, journaux de transaction, liens physiques et symboliques, rotation des traces, rétention, transferts chiffrés, consultation révoquée et reçu incomplet. Deux coupures successives dans le portail de test, deux messages ordonnés et conservés chacun une fois après réouverture. Le contrôle du téléchargement rejette aussi une modification de même taille dans le dernier morceau. Le parcours complet avec une image de 32 Mio confirme une seule remise, le contenu et le brouillon suivant.

T014 partiel. Le parcours du portail a échoué au changement de fil après rechargement, malgré le succès des 700 tests du Bureau. Les deux textes étaient vides. Une sauvegarde de fermeture faisait avancer la version du poste à 1, le navigateur conservait la version 0. Le contrôle ciblé montre désormais la version 0 inchangée et la navigation réussie. En présence de deux textes différents après reconnexion, les deux sont proposés puis conservés après fusion, sans envoi. Nouvelle vérification complète du portail et contrôle Mac encore requis.

T014 partiel. Portail complet sur données fictives et 704 tests du Bureau réussis après correction. Vérification Mac encore requise. La perte de deux réponses successives au retour en ligne conserve l’ordre et un seul dépôt par demande.

### Reprise et priorité, contrôle local

T011. Les essais ont reproduit une réintroduction d'échanges écartés au clonage, la réouverture d'une ancienne session après refus de passation et la perte d'un extrait choisi. Ils ont aussi montré qu'un texte volumineux pouvait partir sans son contexte. La sélection commune au stockage et au clonage utilise la limite posée sur les demandes. Le reçu distingue les messages abrégés, les actions et les décisions consignées. Le calcul se fait en octets, sans fragmenter les caractères. Les essais vérifient la conservation du brouillon, une réponse arrivée pendant un changement de compte, le retrait de la seule reprise inchangée et le maintien du texte visible sans transmission des données protégées. Un historique sans preuve reste consultable. La restitution des résultats d'outils est limitée au texte autorisé et aux faits du journal. Les sorties privées ne sont pas redistribuées.

T013. Interruption du tour suivi avec son identifiant, ou de la réponse locale avec son propre signal d'arrêt. Le passage au message prioritaire exige la preuve de cette interruption et le contrôle de la consigne au départ. En cas de fermeture entre les deux, l'essai sur disque sans preuve partait à tort. La même vérification distingue désormais l'état annulé de l'interruption effectivement observée. Le moteur des missions ne propose qu'une annulation globale ou une consigne en cours de travail. Cette limite est signalée sans annuler la mission. Aucun arrêt de service ni d'agent réel.

T014. Parcours de la fenêtre Mac isolée avec moteur fictif, vérification du reçu, interruption par le bouton, nouvelle réponse unique et conservation de la saisie suivante. Le premier essai attendait une notification disparue, la vérification porte maintenant sur le refus persistant dans la saisie. Le second essai ne trouvait pas le binaire de liaison dans le dossier séparé. Le test complet avec le binaire du dépôt commun a réussi. Le contrôle automatique de la vue du reçu et l'examen en plein cadre sont faits sur données fictives. Vérification du portail après les dernières modifications à terminer.

Relecture T011 et T013. Le même sélecteur isole les anciens tours et la même file retient les priorités. Suppression du second découpage du texte dans la pagination interactive. Vérification des décisions confirmées, de la non-divulgation des champs non prévus du reçu, de la persistance et des confirmations contradictoires. Aucune hypothèse de lecteur actif après une interruption. Le test du moteur fictif ne mesure ni le délai réel d'un fournisseur ni la disponibilité sur le parc. Les deux cases concernent ces contrôles de développement.

T014 vérifiée en développement. La fenêtre isolée sur Mac et le portail de test couvrent les états vides, la navigation, la sélection, la chronologie, les reçus de reprise et les décisions du sous-agent. L'inspection en plein cadre du reçu complète le contrôle de l'interface. Les deux dépôts au retour en ligne après une coupure volontaire ont conservé leur ordre sans doublon. Le contrôle final du Bureau compte 722 essais réussis et aucun ignoré. Les durées sur des postes en production restent inconnues. Relecture de la portée, conservation des composants existants et des contrôles de confidentialité, aucune nouvelle page dédiée.

T016 en cours. Essai local du maître et de la liaison reconstruits avec deux projets fictifs. Deux messages conservés hors ligne et reçus dans l’ordre au retour, une seule copie après répétition, aucun dépôt chez le parent. Un troisième avis reçu sans reconnexion. Reprise des profils existants limitée aux profils durables rattachés, sans transfert. Une suspension de lecture conserve un contrôle différé sans tour de modèle. Le dépôt dans le Bureau ne démontre ni la lecture par un modèle ni son réveil autonome.

T008, qualification locale après contrôle du projet. Sur 100 envois au repos, remise en 67,8 ms au 95e centile et 85,1 ms au 99e. Sous quatre lectures concurrentes, 35,5 et 40 ms sur 100 envois. Les deux séries respectent le seuil de 300 ms sans erreur. Aucune conclusion de gain lié aux lectures. Sur 100 fermetures et réouvertures de la liaison de l'émetteur, confirmation du Bureau en 171 et 176,9 ms, sans erreur, sous le seuil de 3 secondes. Les contrôles utilisent une machine, deux projets fictifs, les exécutables de test et aucun modèle. Les mesures sur réseau réel restent ouvertes.

T016, coupure après transaction du Bureau et avant confirmation. Le premier essai a montré un refus si le départ précède le contrôle du projet. Après correction, redémarrage du maître et du Bureau de test, même adresse, même remise confirmée, une seule notification. La qualification récurrente inclut cette coupure et les 100 reconnexions. La validité du rattachement d'une échéance personnelle est en cours de vérification. La mise en route autonome reste distincte.


T027 vérifiée sur données fictives. Deux échecs témoins du nettoyage de fin de livraison, suppression du dossier entier malgré une observation incomplète et suppression de données d’un autre lot. Le nettoyage réutilise maintenant la garde du compilateur et ses verrous. Le test vérifie la simulation, la conservation de l’exécutable et des preuves, le refus sur verrou ou observation manquante, puis la suppression des seuls intermédiaires reconnus et l’absence de deuxième suppression. Le test de permissions fixe le mode de son dossier temporaire avant la mesure, même sous masque 077. Les 95 essais de compilation et de fin de livraison passent. Aucun octet de production réclamé. Les tailles des fichiers restent des tailles logiques.

T016 en cours. Les contrôles d’identité à l’enregistrement d’une échéance, au gel et au départ sont éprouvés en stockage privé. Les 59 contrôles du moteur, deux contrôles de recherche et 739 essais du Bureau passent. Sur 100 reconnexions locales, réception confirmée côté Bureau en 175,3 ms au 95e centile et 206,4 ms au 99e, sous l’objectif de 3 s. Ces mesures excluent le modèle et les liaisons distantes. Aucun départ autonome autorisé par le seul fait de recevoir un message.


T016 vérifiée en développement sur les services de test. Après perte du reçu et redémarrage du maître et du Bureau, le rappel reste rattaché au bon profil et n’apparaît qu’une fois dans sa file. Le départ est refusé avant confirmation et après retrait de l’autorisation. Le scénario de redémarrage s’arrête à la file. Un essai avec moteur simulé vérifie séparément le départ en lecture seule et la conservation du brouillon. Sur 100 reconnexions locales, aucune confirmation manquante, 169,5 ms au 95e centile et 190,7 ms au 99e pour un objectif de 3 s. 59 contrôles du moteur, 2 de recherche et 746 du Bureau réussis. L’activation réelle et la passation entre postes restent à vérifier.

T017 et T018 vérifiées en développement. Le contrôle aux deux extrémités de la liaison accepte les mêmes champs pour les quatre modes. Le service vérifie le projet, le destinataire et la révision à la remise. Un retrait suivi d’une nouvelle désignation ne rétablit pas une ancienne demande. Le suppléant ne reçoit que les nouvelles demandes pendant la période autorisée. Deux réponses contradictoires et leurs reçus restent séparés. Les tests incluent deux clients fictifs. L'essai de qualification a réussi pour les 68 contrôles de remise, 2 de recherche, 77 contrôles ciblés et 2 de transport. Les suites se recouvrent. Aucune activation réelle.

T019 vérifiée en développement. Le contrôle de classement reproduit le refus récent d'un modèle sur un autre poste et la préférence temporaire pour un modèle équivalent. Il maintient le choix imposé et la reprise. Une alternative moins capable, inconnue ou elle-même refusée ne prend pas sa place. Les 77 tests ciblés incluent ce scénario et le contrôle du canal de lecture. Les 47 tests du pré-tri passent. Contrôle statique strict du moteur et du transport réussi après simplification de la condition sur le reçu d'une demande de groupe. Ces essais n'établissent aucune disponibilité réelle chez un fournisseur.

### Reprise partielle et inventaire de transfert, essai en développement

La reprise ciblée exige la preuve du non-départ et la même tentative. Une ligne voisine reste intacte après réouverture. Le contrôle de remise a validé 76 cas et les deux tests de recherche. Les 140 contrôles des graphes et décisions, les 48 contrôles du pré-tri et Clippy passent. Les groupes peuvent se recouper.
L’inventaire compare la copie au point de bifurcation, vérifie les citations et recense les dépendances sans écrire. Les tests de bifurcation, de classement et de synchronisation passent (107 cas). Les fonctions, relations, rappels externes et mémoire privée restent explicitement à vérifier. La simulation seule ne donne aucune autorisation.

### Autonomie et retour sur des profils fictifs

Après archivage du parent, le service de test et le Bureau redémarrent deux fois. Une perte de confirmation de message puis une perte de confirmation de rappel laissent une seule arrivée et une seule entrée dans la file du clone. Le retour du parent retrouve son adresse et son mandat. Le clone garde son adresse, son rappel et son historique. Aucun lancement de modèle. L’autorisation de lecture était simulée.
Un second essai sur disque contrôle le contenu effectivement soumis au moteur fictif, la réponse isolée et le retour. Le clone reçoit les échanges ouverts et ses propres consignes. Le mandat, la mémoire protégée, un avis privé et les échanges ultérieurs du parent restent exclus. Les 108 tests ciblés du Bureau et le contrôle de style passent. Cela qualifie le scénario fictif de T024. Pour le parcours complet, la passation des responsabilités et des droits externes reste à éprouver, sans autoriser de promotion ni de retrait du parent.

### Remise, changement de tour et rappels, contrôles locaux du 28 décembre

Le changement du seul tour du parent reproduit un refus des permissions. Le dernier contrôle garde le refus et distingue ce cas si la session, le dossier et les droits concordent. Un changement de révision reste distinct. La réservation du graphe est conservée. Le statut et le détail du lot indiquent une remise en attente sur l'élément de la bonne ronde, sans ajouter de lecture par élément. Le diagnostic disparaît après émission. Cette reproduction ne prouve pas quelle condition avait échoué sur une ancienne installation sans trace du tour courant.

T025 vérifiée sur base de test. Avant correction, une demande de prolongation et une seconde réservation étaient acceptées après consommation. Après correction, les deux sont refusées et le reçu reste intact. Le changement de libellé est aussi refusé avant le nettoyage. Après réouverture, 24 départs réservés comprennent 23 confirmations et une issue inconnue. Une sonde silencieuse ne consomme aucun départ. Un autre auteur conserve son budget et la programmation historique reste identique. Ce compteur ne mesure ni les tours de modèle ni les jetons.

La série locale a validé 83 contrôles de remise et deux recherches. Après réouverture du maître et du Bureau, le témoin a produit une seule écriture et un seul signal. Les 50 contrôles du pré-tri sont passés. La vérification des versions mixtes en exploitation reste ouverte.

| Contexte local, 100 essais chacun | Remise p95 et p99 (ms) | Confirmation Bureau p95 et p99 (ms) | Échecs |
| --- | --- | --- | --- |
| Au repos | 35,5 et 45,4 | 128,7 et 135,6 | 0 |
| Lectures concurrentes | 38,5 et 48,1 | 132,1 et 141,3 | 0 |
| Reconnexion | 71,7 et 76,1 | 161,2 et 163,1 | 0 |

Les trois séries respectent le seuil de 300 ms de remise locale au 95e centile. Elles utilisent une liaison de test et ne mesurent ni un travail distant ni le délai de réponse d'un modèle. T008 reste ouverte pour les mesures complémentaires.

### Concordance des états et contrôle du poste hérité, en développement

Une heure de tentative précède la transmission. La console distingue remise en attente, confirmation en attente et travail effectivement commencé. Le témoin rejetait la mention « La consigne est partie » sans preuve. Huit scénarios dans le navigateur, le contrôle visuel des quatre vues et les 17 tests ciblés du moteur sont passés. La preuve reste locale pendant le gel.

Sur trois étapes obligatoires, un poste local possible au catalogue masquait un dossier invalide sur le poste distant détenant le travail. Avant correction, l'ensemble était accepté. Désormais, le contrôle initial suit les dépendances qui transmettent une version des fichiers. Il respecte les contraintes explicites et ne modifie pas la demande. Les 100 tests ciblés du moteur et l'analyse statique sont passés, y compris les jonctions. La présence effective des fichiers et les droits restent à contrôler au départ de chaque étape.

T021 validée en développement. La variante historique du niveau de modèle atteignait la tentative d'enregistrement malgré l'absence du projet. Avec la même demande, la variante actuelle la refusait avant enregistrement. Le contrôle porte désormais sur les deux variantes, avec et sans modèle imposé. Le témoin échouait avant la correction. Les 100 contrôles du moteur et l'analyse statique passent après correction. Les essais utilisent un registre fictif et une base interdisant toute insertion. Un contrôle préalable ne garantit ni les ressources futures ni la présence du commit au moment du départ.

### Préparation du départ et liaison du projet, en développement

T020 vérifiée sur les données de test. Les contrôles couvrent le placement, le modèle et son coût, le compte, les droits au dernier instant, les ressources, la compatibilité du programme, la reprise et la remise des pièces. Les sept contrôles de départ sont obligatoires dans la suite de remise. Les 91 tests du moteur et les deux tests de recherche ont réussi. Le Bureau a passé 786 tests avant la correction supplémentaire du changement de projet. La copie est restée à zéro sur les refus prévisibles. Après une confirmation tardive du projet fictif et un envoi explicite, une seule copie a été créée.

Avant les essais de retour, T028 et T029 restaient ouverts. Un premier parcours navigateur a reçu un refus HTTP 400 sur la connexion sans motif enregistré. Les deux parcours instrumentés, avec le moteur installé puis avec le moteur de développement, ont obtenu chacun six réponses 200 sur des profils isolés. Le refus initial reste inexpliqué. Aucun échec n’est ignoré. Un témoin distinct des réglages a confirmé à tort le second projet après un changement de fil. Le même essai après correction confirme uniquement le projet demandé. Les 38 contrôles ciblés passent, dont la réponse tardive après coupure et la conservation du dernier résultat. Refaire le parcours navigateur complet sur le code actuel.

### Fermeture du poste, remise et surveillance des commandes, essais du 28 décembre

La mesure précédente de reconnexion attendait la sortie du relais avant le départ chronométré. Le nouvel essai supprime cette attente du banc et confie la réouverture au Bureau. Deux reproductions échouaient auparavant. Quatre essais couvrent maintenant la bascule, l’arrêt, leur concurrence et le maintien du verrou d’une autre fenêtre. Sur 100 reconnexions locales, aucune remise manquante. Remise à 98,1 ms et 105,3 ms aux 95e et 99e centiles, confirmation Bureau à 190,5 ms et 198,7 ms. Le seuil local de 300 ms et la reprise sous 3 s sont respectés dans ce scénario. La différence de protocole empêche de conclure à une accélération. Le réseau intermachines reste à mesurer.

794 essais du Bureau, 92 contrôles de remise et deux recherches réussis. Une écriture et un signal après redémarrage du profil de test. Sur le scénario Web avec le moteur plus ancien, les connexions aboutissent mais quatre consultations de synchronisation reçoivent une erreur. Qualification mixte ouverte.

Le contrôle de reçus distingue le contenu d’origine du préfixe de décision. Un bilan clos reste signalé si l’un des reçus est absent, en conflit ou postérieur, ou si le texte demande encore une action. Les essais de la sentinelle couvrent aussi la présentation sans action des commandes natives de plus de six heures après clôture. Les mesures d’âge Linux sont simulées, la seule absence de l’auteur dans l’annuaire ne suffit jamais. La couverture des commandes externes reste ouverte.

### Reconnexion et version chargée

La coupure volontaire du poste a reproduit la perte du réseau avant la fermeture de la base. Les deux parcours Web sur programmes figés vérifient le destinataire, la période et le motif de chaque échec de synchronisation, puis la nouvelle révision après redémarrage. Huit lectures refusées pendant la coupure avec le moteur plus ancien, deux avec le moteur de développement. Les connexions réussissent dans les deux cas. Sur 100 reconnexions locales, aucune remise manquante, 104,9 et 121 ms aux 95e et 99e centiles, confirmation Bureau à 198,7 et 211,1 ms. Le réseau physique reste à mesurer.

Sept essais de gestion des commandes natives réussis, dont le contrôle de naissance, le refus de viser un processus recyclé et la fin effective du groupe. Les appels distants hors de ce mécanisme restent à couvrir.

Le contrôle portable du Bureau passe sur 62 cas en copie sans modules privés. Le retrait du nom d'un scénario exigé provoque bien un échec. La simulation de livraison reproduit une fausse clôture quand le programme chargé diffère, qu'un relais est ancien ou que l'avis échoue. Les 27 essais du déployeur passent après la nouvelle lecture des processus et le contrôle des avis. Aucun poste réel modifié.

### Vérification du reçu après reconnexion et sous charge, en développement

Sur le Mac, le même couple de programmes de test a servi au repos, pendant quatre lectures simultanées puis en rouvrant la liaison à chaque envoi. Chaque série comporte 100 messages fictifs. Au 95e centile, le destinataire les a reçus respectivement en 36,6 ms, 37,9 ms et 87,7 ms, sous le seuil local de 300 ms. La confirmation au Bureau a pris 126,9 ms, 131,9 ms et 178,9 ms. Aucun reçu manquant. Ces mesures excluent le temps de travail du destinataire et le passage par un réseau physique.

Le parcours Web passe sur moteur de développement et sur moteur antérieur. Les 798 tests du Bureau, 93 contrôles de suivi et 28 simulations du déploiement réussissent sur cette révision. La simulation oblige à distinguer le fichier installé du programme chargé. La vérification visuelle sur ordinateur reste ouverte. Le contrôle mobile est passé, avec une coupure de ligne à améliorer sur les unités de temps.

### Qualification du 28 décembre, suite

T008. Deux Bureaux privés sur un même Mac, reliés avec authentification mutuelle. Un premier contrôle trop tôt pouvait laisser la confirmation en attente, même après réception. Reproduit sur le 49e envoi avec 48 réponses encore attendues et une première lecture en vol. Le Bureau relit le reçu récent sans répéter la demande. Sur 100 envois au repos puis 100 avec quatre lectures concurrentes, remise au 95e centile en 66,4 puis 77,9 ms, confirmation en 216,4 puis 232,3 ms. Le cas forcé à part obtient son reçu en 264,4 ms au lieu de rester sans confirmation pendant les 3,2 secondes observées. Les 201 messages sont distincts et confirmés une seule fois. La mesure sur un réseau physique reste ouverte.

T026. L'observation en lecture seule contrôle aussi le groupe, les propriétaires et la naissance du processus sous macOS. Les six essais ciblés passent. Il reste à qualifier les échéances, le périmètre des commandes distantes et le signalement sans doublon.

T028. Les 801 essais du Bureau passent. Le contrôle récurrent distingue les délais au clic, à l'affichage, à la réouverture et au retour de connexion. Il échoue si une mesure attendue manque. Les petits échantillons du navigateur contrôlent le parcours, sans estimer la disponibilité du service.

T029. La lecture des formats avec deux exécutables réels passe dans les deux sens. Les 31 simulations de livraison passent, y compris le refus de conclure face à une preuve périmée ou à une version de retour illisible. Le parcours du Bureau passe avec les deux moteurs. Le contrôle mobile des versions passe. Sur ordinateur, le contrôle automatique signale encore deux croisements d'icônes entre la page rendue inactive et la fenêtre des réglages. La capture et les clics au centre des icônes confirment que les commandes du premier plan sont accessibles. Conserver ces alertes pour la revue finale. Aucun retour réel, aucune activation.

La recette regroupée a reproduit la fermeture du fil après une coupure pendant la restauration de la vue. Deux témoins indépendants interrompent la lecture de la colonne puis la mémorisation de la vue. Avant correction, ces deux opérations pouvaient effacer le fil déjà chargé. Les deux témoins conservent désormais la saisie au retour de connexion, sans envoi et sans seconde écriture de préférence. Un refus explicite reste visible. Les deux cas ont rejoint la recette du navigateur.

### T008. Transmission entre deux machines physiques, en développement

Le client du portail tourne sur Cartae. Le Bureau du fil et le destinataire de test tournent sur le Mac. Les trois modules du client sont vérifiés par empreinte. Les profils et certificats sont temporaires. La liaison avec authentification mutuelle passe par un tunnel privé. Le chronomètre du Mac inclut le pilotage de la mesure. Aucun envoi à un agent réel. Le poste a refusé la destination incohérente sans écriture. Les empreintes des programmes sont inchangées en fin de parcours.

| Situation | Messages | Remise p95 / p99 en ms | Confirmation p95 / p99 en ms | Manquants |
| --- | ---: | ---: | ---: | ---: |
| Repos | 100 | 94,4 / 116,3 | 240 / 251,5 | 0 |
| Lectures | 100 | 117,7 / 146 | 286,1 / 312,6 | 0 |

Le premier reçu forcé en vol sur le 201e message a été confirmé en 303,3 ms. Les limites de 1 s pour la remise et de 2 s pour la confirmation au 95e centile sont respectées sur cette liaison, y compris pendant quatre lectures simultanées. Ces résultats excluent le temps de calcul d'une réponse et ne qualifient pas les autres réseaux ni le parc actif.

### Contrôle regroupé après correction des coupures

802 tests du Bureau réussis. Les 487 essais des 23 suites de la recette regroupée recouvrent une partie de ces 802 tests. Les deux coupures forcées pendant le démarrage du navigateur préservent le fil et le texte saisi. Le retour en ligne n'envoie aucune nouvelle demande. Sur 100 reconnexions, remise au 95e centile en 73,4 ms et au 99e en 82,3 ms. Les empreintes des programmes sont restées identiques. Les copies de test ont été retirées. Cette recette du Mac et l'essai entre machines n'ont pas modifié le service actif.

T026. Quatorze variantes contradictoires avaient produit une alerte sur données fictives. Les six contrôles d'identité et les 99 contrôles de suivi passent après rapprochement du reçu initial, du nom, de la fenêtre de création, de la génération et de l'échéance de mission. La recette du moteur exige désormais douze cas explicites sur les échéances et la fin des groupes. Leur validation regroupée reste à vérifier.

### Suivi des commandes et vérifications récurrentes, en développement

T026. Les 104 essais de la bibliothèque et les deux essais de recherche réussissent. Douze cas obligatoires contrôlent les échéances et la fin des commandes natives. Pour la compilation distante, quatre essais ont révélé neuf échecs avant correction, dont une commande toujours vivante avec le canal ouvert et un descendant survivant au programme. Après correction, les huit cas spécifiques passent sur le Mac et sous Linux sur Cartae dans des profils fictifs retirés. La perte du reçu laisse le dossier et le bail en place. La limite de durée déclenche un arrêt normal, sans garantie contre un processus qui s'y oppose ou se détache. Les commandes SSH lancées indépendamment de Bridget restent hors périmètre. Relevé passif testé, aucune notification réelle ni activation de la collecte sur le parc.

T028. Les onze familles sont détaillées dans le guide de qualification. Le contrôle récurrent de suivi exige neuf essais nommés du gardien et valide 108 cas. Un message du simulateur de perte de liaison interrompait la lecture du bilan. Le test vérifie ce message séparément. Les contrôles portables sont dans le workflow Rust. Les mesures sur deux postes physiques et la recette complète du Bureau nécessitent le banc privé. Les chiffres ci-dessus décrivent des essais locaux ou isolés, sans mesure du service actif.

## Convergence

- [x] T031 [US01] Conserver une empreinte des réglages effectifs hors ligne, la contrôler au dépôt et en sortie de file. Préserver la lecture des reçus antérieurs dans main/actions.mjs.
- [x] T032 [US03] Lier le geste de remise manuelle au mandat affiché dans renderer/branches.mjs et main/service.mjs. Refuser un changement silencieux.
- [x] T033 [US05] Interdire au point d'entrée public de main/service.mjs l'envoi immédiat sans cible confirmée et le report implicite en présence d'un tour actif.
- [x] T034 [US12] Rendre obligatoires en vérification portable les preuves de reprise, saturation, contradictions et destination des pièces dans test/controle-remise.mjs.
- [x] T035 [US04] Après réouverture sur disque, vérifier le nombre de départs du moteur dans test/sleep.test.mjs avec deux reprises concurrentes.

### Candidat précédent et revue du code du 28 décembre

T001. Vérification du 28 décembre vers 17 h 52 Paris sous verrou, en simulation uniquement. Base propre 70f2e525, empreintes des programmes de 530243748e8a, signature stricte du candidat Bureau 1.4.109 et 18 empreintes sur chaque poste conformes. Trois anciennes remises inchangées. Le plan limité aux quatre postes autorisés donne quatre simulations, zéro échec. La lecture des processus confirme le cœur 530243748e8a sur le Mac et Ines, 8ad062f42971 sur Cartae et KS Store. Le Bureau actif sur le Mac et le portail de Cartae répondent 1.4.100. Le premier résumé du plan a mal interprété le tableau de noms, la vérification des quatre résultats individuels a abouti après relecture du même rapport. Aucun changement de version. Refaire les gardes à toute activation. Le candidat ne contient pas les changements du programme 362.

Contre-revue du code, mission 88795f56-ec3a-48b9-94da-6ea1aefb59a6. Lecture sans exécution ni comparaison Git. Cinq écarts ajoutés à la convergence. Trois témoins ont échoué avant correction. Le clic sur un état périmé atteignait la consultation du répertoire au lieu de s'arrêter. L'empreinte hors ligne restait inchangée après modification des droits. Un témoin supplémentaire a reproduit la double demande de confirmation quand le mandat et les réglages changent ensemble. Les 193 contrôles de reprise, file et remise stricte réussissent après correction. Les cinq tâches restent à confirmer par les contrôles regroupés.


### Résultats de la première convergence en développement

La campagne revue55 du 28 décembre valide les cinq corrections. Les 809 essais du Bureau passent et les 291 essais portables passent sur une copie propre sans modules installés. Ces ensembles se recouvrent. Les contrôles Web retrouvent le brouillon après les deux coupures simulées, sans renvoi. Les deux programmes gardent leurs empreintes. L'essai de la fenêtre Mac échoue séparément, voir ci-dessous.

| Tâche | Contrôle du Bureau | Témoin dans apps/bridget-desktop |
| --- | --- | --- |
| T031 | main/actions.mjs:398-445 lie les options au dépôt hors ligne et mémorise le choix. | test/remise-stricte.test.mjs:608, le changement de choix empêche le départ automatique. |
| T032 | main/service.mjs:469 et main/actions.mjs:1117 contrôlent le texte, la cible, le mandat et l'avertissement au clic. | test/remise-stricte.test.mjs:662, seul le mandat relu autorise la remise. |
| T033 | main/actions.mjs:1121 refuse un ordre immédiat périmé avant toute interruption. | test/branches.test.mjs:952 et test/remise-stricte.test.mjs:650, aucune mise en attente implicite. |
| T034 | test/controle-remise.mjs:6-35 impose les scénarios par leur nom. | Le contrôle final exige un succès unique pour chaque nom et exclut les essais ignorés. |
| T035 | test/sleep.test.mjs:373 ouvre la base conservée et demande deux reprises. | Quatre cas, refus ou échec, coupure simulée pendant ou après la transaction. Un seul nouveau départ autorisé et brouillon suivant intact. La coupure pendant transaction est une exception injectée. |

Le banc Mac a validé l'interruption avec une seule réponse et le brouillon suivant intact. Il a ensuite cherché le programme de liaison dans le dossier de travail au lieu de prendre celui associé au moteur de test. L'absence de programme reproduit une demande injustifiée de vérifier un reçu. Le contrôle distinct de perte de réponse après écriture reste obligatoire. La qualification de la fenêtre Mac entière reste ouverte dans T030.

### Contrôle de réalisation du 28 décembre à 18 h 01

La fenêtre Mac a passé le scénario entier, dont l'interruption avec une seule réponse et le brouillon suivant intact. La vérification mac56 utilise deux exécutables copiés à l'identique depuis le dossier de compilation commun. Les quatre empreintes ont été revérifiées après les essais. Les 495 contrôles ciblés du Bureau réussissent. Ce nombre inclut des scénarios déjà comptés dans la campagne générale. Le message en cas de programme absent est testé séparément de la perte de réponse après écriture.

Les références du Bureau partent de apps/bridget-desktop, celles du moteur de crates/bridget-daemon/src. Vérification en développement par parcours de la spécification, sans intervention sur les services actifs.

| Parcours | Réalisation | Vérification et portée |
| --- | --- | --- |
| US01 | main/actions.mjs:398,891,960 | test/sleep.test.mjs:373 et test/remise-stricte.test.mjs:608, réouverture et choix hors ligne. |
| US02 | desktop_link.rs:595, main/tracer.mjs:141 | desktop_link_tests.rs:402, test/charge-remise.mjs:267, test/charge-postes.mjs:137 et test/delais.mjs:4,15. L'heure de début du travail ne mesure pas le début du réveil. |
| US03 | main/workspace.mjs:262, main/personal-inbox.mjs:8, main/actions.mjs:1117 | test/pieces.test.mjs:385,506, test/branches.test.mjs:933 et test/remise-stricte.test.mjs:662. Projet non attesté et retrait des droits. |
| US04 | main/actions.mjs:167,891,968 | test/sleep.test.mjs:221,297,373. Doute, refus certain et brouillon suivant. |
| US05 | main/actions.mjs:1067, main/service.mjs:469 | test/branches.test.mjs:952, test/remise-stricte.test.mjs:650 et test/desktop.mjs:353. Le geste pendant un tour est distinct du dépôt en attente. |
| US06 | main/profile-addresses.mjs:25, main/bridge.mjs:714, daemon/desktop_address.rs:297 | test/reprise-boite.mjs:53,97. La boîte accepte un avis sans action. Les demandes de réponse y sont refusées à la ligne 342 du module du moteur. |
| US07 | daemon/specialist_requests.rs:1182,1297,1723 | daemon/specialists222_tests222.rs:795,908,962,1040,1102,1199,1248,1283. Destinataires gelés, retrait et réponses indépendantes. |
| US08 | daemon/native_delegation.rs:4027, main/actions.mjs:467 | daemon/native_delegation_tests.rs:3729, test/bridge.test.mjs:1390. Choix libre et contrainte explicite. |
| US09 | daemon/native_graphs.rs:3956,7291,7339 | Même module, lignes 14470,14636,14750,14828,19703. Étapes requises et reprise d'un seul élément. |
| US10 | main/branches.mjs:118, main/personal-wake.mjs:151, main/service.mjs:344,443 | test/branches.test.mjs:797,880 et test/reprise-boite.mjs:127. Simulation et retour. Pas de passation de droits réels. |
| US11 | store/wake_schedules.rs:111, scripts/build.py:2135, scripts/incident-sentinel.py:721 | store/wake_schedules_tests.rs:363,703,767, scripts/tests/test_heavy_work_312.py:397,467 et scripts/tests/test_incident_sentinel.py:84. Commandes supervisées et alertes passives. |
| US12 | scripts/deploy-fleet.py:403,442,1604, Makefile:155 | scripts/tests/test_deploy_fleet.py:23,60,366,836 et test/receipts.test.mjs:206. Simulation, lecture des versions et retour. Activation gelée. |

### Deuxième passage, écarts entre les essais internes et le parcours utilisateur

- [x] T036 [US02] Mesurer le début du réveil séparément de la confirmation et du début du travail dans main/personal-wake.mjs et test/reprise-boite.mjs. Éprouver le seuil de deux secondes, les rappels simultanés et les lectures en retard, sans répéter la remise.
- [x] T037 [US06] Dans main/service.mjs et renderer/navigation.mjs, permettre de retrouver et copier l'adresse personnelle vérifiée sans exposer celle de la session ni celle du parent. Rendre explicite la portée des avis reçus et contrôler le changement d'identité pendant la lecture.
- [x] T038 [US11] Relier main/personal-wake.mjs au parcours local du Bureau pour programmer et suivre un rappel personnel autorisé. Éprouver le clic réel, le retrait du droit, l'incertitude et le retour après fermeture. Aucune programmation réelle.
- [x] T039 [US10] Rendre l'inventaire de main/branches.mjs consultable dans le Bureau. Éprouver un transfert de responsabilité explicite et réversible sur profils fictifs, avec les preuves externes exigées. Bloquer les dépendances non attestées et préserver le parent. Vérifier la réception, la réponse et le rappel après redémarrage.

### Qualification du deuxième passage, en développement

T036. Dans main/personal-wake.mjs:205, la mesure s'arrête à la première écriture durable en file. Le test de test/advisor.test.mjs:593 vérifie cinq échéances simultanées et la perte d'un reçu. Une reprise isolée dans test/reprise-boite.mjs:134 donne 511 ms entre échéance et conservation pour un rappel, sous la cible de deux secondes. Un exemple isolé ne mesure pas la distribution en production. La file occupée continue de vérifier l'expiration après confirmation.

T037 et T038. La fiche du poste lit l'adresse du profil sans lui substituer celle d'une session dans renderer/navigation.mjs:1018 et main/personal-inbox.mjs:28. Le parcours test/desktop.mjs:765 vérifie la copie dans un presse-papiers fictif, puis le refus de programmer dans la fenêtre native. Le portail ne peut pas programmer pour le poste. La confirmation explicite, la réponse perdue et le changement de mandat sont éprouvés dans test/advisor.test.mjs et test/reprise-boite.mjs. Le rappel vise uniquement une lecture. Il ne prouve aucun début de travail.

Le retrait laissait l'autorisation ouverte et la fiche continuait d'indiquer une mise en file après expiration. Dans main/waiting.mjs:56, le retrait révoque le droit dans la transaction qui enlève le rappel. Le reçu est conservé. Dans main/personal-wake.mjs:144, la fiche distingue expiration sans départ et confirmation. Trois tests obligatoires dans test/sleep.test.mjs:674,691,703 couvrent le retrait avant et après confirmation, la limite de dix minutes et une panne de la transaction. Sur les cas corrigés, 87 vérifications ciblées et 294 contrôles sur copie propre réussissent.

T039. Dans main/service.mjs:443 et renderer/branches.mjs:262, la consultation de la copie directe ne permet ni transfert ni suppression. Le scénario Mac de test/desktop.mjs:849 refuse un fil sans origine, compare les deux fils, conserve la saisie et ne montre aucune consigne privée. La simulation reste bloquée sans preuve externe des relations, des rôles, de la mémoire et des rappels. Le profil fictif et son retour après redémarrage sont vérifiés dans test/reprise-boite.mjs:56,97,135 et test/branches.test.mjs:880. La passation de fonction est éprouvée séparément sur le maître fictif dans daemon/specialists222_tests222.rs:1102,1199. Après retrait, la résolution désigne le titulaire. La réception d’une nouvelle demande reste à vérifier. L'ancien reçu reste celui du suppléant. Les essais ne prouvent pas le transfert du mandat privé d'un conseiller réel, qui reste exclu.

Contrôle visuel sur Mac, fenêtre de 1 500 par 960. Fiche et comparaison conformes au contrôle automatique. Le contrôle de rappel signale le croisement géométrique de deux icônes de plans distincts. La fenêtre native rend le fond inerte. Sur la copie de contrôle, les 357 points testés dans leur intersection visent tous Fermer et aucun ne vise Copier. Le résultat brut défavorable est conservé.


## Contre-revue après convergence, corrections en cours

La contre-revue du 28 décembre rouvre T013, T030 et T039. Les essais isolés de la fonction et de la boîte ne prouvent pas le passage de l'une à l'autre. Le dossier de production et le mandat privé restent intacts.

- [x] T040 [US05] Vérifier la commande publique de main/service.mjs, les refus prévisibles avant interruption et le nouveau contrôle au départ, sur les deux types de réponse.
- [x] T041 [US10] Lier explicitement un profil fictif et un titulaire autorisé. Vérifier la demande, la réponse, le redémarrage et la restitution au parent, sans copie de droits.
- [x] T042 [US10] Éprouver le retrait, l’expiration, le sommeil et le refus des adresses réservées. Signaler les dépendances avant l’archivage.
- [x] T043 [US11] Permettre le retrait d’un rappel identifié et révisé. Vérifier le passage des messages humains devant un rappel non confirmé sans dépasser une remise incertaine.
- [x] T044 [US12] Contrôler le périmètre réellement analysé, classer les résultats et actualiser les preuves des douze parcours avant toute intégration.

### Preuves de la correction après contre-revue

Sur données fictives, test/turns.test.mjs passe par la commande du Bureau et sa confirmation. Avant correction, sept échecs sur treize. Après correction, les essais de liaison indisponible, taille excessive, pièce altérée, poste absent, changement de réponse et refus du dialogue ne produisent aucun ordre d’arrêt. Un arrêt suivi d’une panne de liaison ne déclenche aucune copie. Dans le cas nominal une seule remise part avec la clé d'origine. Le contrôle correspondant du modèle et de l’image en local préserve la réponse. Les 511 contrôles ciblés du Bureau réussissent avant l'ajout du retrait distant. Ces preuves ne couvrent pas encore la validation complète sur les deux versions du moteur.

Sur une base temporaire, deux rappels sans confirmation empêchaient la première saisie de partir. Les saisies passent désormais dans leur ordre. Une ligne en cours d’envoi ou une réponse incertaine continue à bloquer la file. Le retrait local retire le droit de départ avant la demande au maître. Le Bureau distingue ce retrait d'un reçu confirmé. Les contrôles unitaires portent sur la perte du reçu, le changement de révision, le refus du dialogue et la conservation du rappel voisin. Un horaire partagé sans libellé identifiable reste volontairement indisponible pour le retrait.

### Contrôle du 28 décembre à 19 h, données fictives uniquement

- T013 et T040. Les deux fichiers d’essais des fils et des réponses passent ensemble (110 réussites). Le point d’entrée public du Bureau est utilisé pour les interruptions locales et suivies. La confirmation, l’exécution locale et la liaison sont simulées. Les contrôles incluent le refus avant arrêt, une réponse remplacée, une image illisible et la perte de liaison après arrêt. Les anciens essais internes de remise en cours de réponse ne servent pas à valider le bouton.
- T041. Le moteur refusait le champ de liaison du profil dans l’essai témoin. Le scénario vérifie maintenant le lien explicite avec un spécialiste autorisé, la réponse exacte après réouverture de la base, le refus sur conflit de projet et une nouvelle demande au titulaire après retrait. Le reçu initial reste identique. Ce contrôle ne prouve pas encore le parcours complet de la bifurcation du Bureau avec rappel et restitution dans le même scénario. T039 reste ouverte.
- T043. Programmation et retrait vérifiés sur le Bureau Mac isolé. Le contrôle de reprise conserve un seul rappel après perte de confirmation et redémarrage. Vérification des quatre écrans, dont la date complète du rappel et le retrait. Le contrôle géométrique de la fenêtre de saisie signale la superposition avec une commande du fond inerte. Les 357 points contrôlés visent uniquement la fermeture de la fenêtre.

- T042. Les 59 essais ciblés du moteur et les 4 contrôles du protocole ont réussi avec le contrôle statique. Au dernier archivage, un titulaire ou un suppléant ne passe pas automatiquement en sommeil. La même demande garde son résultat après retrait de la suppléance. Les essais du Bureau couvrent aussi la réouverture et le cas d'une ancienne tentative sans confirmation. Le choix manuel de mise en sommeil reste distinct. Il reste à vérifier ensemble le rappel de ce même profil, la réponse et la restitution après redémarrage pour T039.

### Transfert réversible et bilan des douze parcours, 28 décembre à 19 h 14

T039. Le test du moteur dans daemon/specialists362_profile_tests.rs:64 reçoit trois demandes sur des connexions locales isolées. Les destinataires lisent les trames, vérifient le texte, la clé et leur instance, puis accusent réception avant de répondre. Le suppléant reçoit la première demande. Après fermeture et réouverture de la base avec une autre instance, son premier reçu reste consultable et il reçoit la deuxième demande. Le rappel associé au même profil refuse la boîte du parent. Deux confirmations donnent une seule occurrence confirmée. Après retrait explicite de la suppléance, seul le titulaire reçoit la troisième demande. Chaque réponse conserve son auteur, son texte et sa corrélation. Les habilitations restent identiques. Le contrôle statique passe après ce renforcement.

La comparaison dans le Bureau reste une consultation. L’essai du moteur utilise une désignation explicite sur des profils fictifs déjà habilités. Il ne prouve ni la transmission du mandat privé d’une personne, ni le démarrage autonome d’un modèle par une adresse. Aucune suppression du fil d’origine. La qualification de la copie et des saisies dans le Bureau est distincte de celle des canaux du moteur.

T030. Les contrôles ci-dessous complètent la matrice du premier passage. La suite de remise a réussi avec 107 essais de la bibliothèque et deux de recherche. Le scénario renforcé des trois trames a ensuite réussi seul. Les campagnes se recouvrent et leurs effectifs ne s’ajoutent pas.

| Étape | Parcours | Preuve obtenue en développement | Limite et contrôle à la mise en service |
| --- | --- | --- | --- |
| 0 | US12 | Les simulations distinguent installation, programme chargé et retour. Un témoin défaillant bloque la suite. | Relever à nouveau les versions et le retour disponible par cible après levée du gel. |
| 1 | US01 | Fermeture, brouillon suivant, choix hors ligne et double clic vérifiés sur les files de test. | Contrôler la même clé à la réouverture. Toute issue inconnue interdit un second départ. |
| 1 | US02 | Entre les deux postes de test, sous lectures concurrentes, 100 messages sur 100 confirmés. Remise en 117,7 ms au 95e centile et 146 ms au 99e. Confirmation en 286,1 et 312,6 ms. | Cibles respectives de 1 et 2 secondes au 95e centile. Ces mesures excluent le calcul du modèle. Relever chaque délai sur les versions actives. |
| 1 | US03 | Rejet d’une pièce altérée, d’une autre identité et d’un projet non attesté. Contrôles de stockage privé et de révocation. | Vérifier les accès autorisés et refusés sur chaque cible. Le tri des dépendances relève de l’audit. |
| 2 | US04 | Reprise après refus certain et conservation de la demande en cas de doute. Réglages et image vérifiés à nouveau au départ. | Contrôler le fil d’origine, les pièces et le brouillon suivant sur données fictives. |
| 2 | US05 | Interruption par la commande publique sur réponse locale ou suivie. Un refus prévisible préserve la réponse. | Une interruption non attestée conserve la demande en pause. Vérifier le nombre de départs et le tour visé. |
| 3 | US06 | La bifurcation conserve une adresse différente, y compris après réouverture de la base. | Un avis en boîte ne prouve aucune lecture ni prise de fonction. Vérifier les deux adresses sans contacter de titulaire réel. |
| 3 | US07 | Les quatre distributions, la révocation, la suppléance et les réponses distinctes sont contrôlées. | Vérifier les destinataires effectifs et les échéances sans modifier les rôles existants. |
| 4 | US08 | Le classement tient compte des refus récents et conserve les contraintes explicites. | Une annonce au catalogue ne garantit aucun quota. Contrôler la capacité effective et les refus sur le poste retenu. |
| 4 | US09 | Préparation de toutes les étapes requises. Une reprise partielle cible uniquement la ronde sans départ prouvé. | Comparer dossier, projet et reçu du même élément. Garder bloquée toute reprise ambiguë. |
| 5 | US10 | Les trois échanges et le rappel du profil ont été vérifiés avec restitution au titulaire. | Conserver le parent et refuser le transfert en l’absence de preuve externe du mandat, des liens et des droits. |
| 6 | US11 | Rappel unique et retrait, priorité des saisies, durée et fin des commandes supervisées testés. | Les commandes indépendantes restent hors du contrôle de Bridget. Vérifier le relevé passif sans arrêter de processus. |
| 6 | US12 | Les essais du Bureau, du portail et du moteur portent sur des environnements isolés. | Distinguer le périmètre des paquets livrés du contrôle général du dépôt. L’activation de chaque cible et la vérification du retour restent ouvertes. |

### Contrôle des dépendances du Bureau, 28 décembre à 19 h 20

La lecture des imports statiques relatifs a trouvé six cycles dans la base et six sur le premier candidat. L'un des chemins du candidat traversait la programmation et la boîte personnelle. Le chargement isolé de la base du Bureau a reproduit le retour depuis custody.mjs. Les six modules concernés utilisent maintenant validation.mjs directement. À périmètre identique, la vérification des 157 modules et 528 liens ne trouve plus de cycle. Elle exclut les bibliothèques externes et le chargement dynamique. Le test de non-régression utilise le chargeur de modules du programme, sans le cache des autres tests. Les 188 essais ciblés et le contrôle de style passent. Cette correction ne prouve pas l'origine d'un retard de transmission.

### Bilan du contrôle du dépôt le 28 décembre à 19 h 27

Le rapport est non concluant et bloque la livraison. Le recalcul du rapport est valide. Les deux copies ont les mêmes empreintes pour les 5 865 fichiers du périmètre, dont 161 sélectionnés pour le contrôle statique. Le Bureau a réussi 829 essais sans exclusion. Les contrôles de style et les 54 règles statiques n'ont rien signalé dans leur périmètre. La relecture des 62 correspondances de recherche de secrets a écarté les exemples, valeurs de test et empreintes. L'examen historique porte sur les 19 révisions hors fusion depuis la base retenue.

Treize contrôles sur quatorze sont vérifiés. Les dix alertes de dépendances se regroupent en sept avis sur trois bibliothèques présentes dans deux fichiers de versions inchangés. Le contrôle complémentaire du serveur a retrouvé go-jose v3.0.5 dans le programme Caddy actif sur Cartae, malgré l'exclusion annoncée dans le guide de construction. Le module TLS l'importe indirectement. Le serveur utilise x/net v0.60.0, tandis que le dépôt indique v0.63.0. Le verrou Android associe Guava 32.0.1 uniquement à quatorze configurations internes de test. La présence d'un composant ne suffit pas à démontrer l'exposition à un avis, ni à expliquer une panne de remise.

Le contrôle est effectué. La réserve sur les dépendances reste ouverte avant intégration. Vérifier les versions réellement concernées et la correction des composants concernés séparément. La mise en service reste suspendue. La seule modification apportée à la copie de travail après le contrôle est cette fiche de suivi.

### Mise en production demandée le 28 décembre à 20 h 21

Le contrôle général de 19 h 27 reste non concluant pour le dépôt complet. Les dix alertes sont conservées. Les programmes concernés relèvent de deux constructions indépendantes, le serveur Caddy et les outils de test Android. Aucun de ces programmes ne fait partie des paquets de cette livraison. Le serveur existant est utilisé sans changement. La mise à niveau de ses dépendances et celle de l'outillage Android restent à traiter séparément. Ce constat ne garantit pas la sécurité du serveur en place.

Pour le cœur, la liaison native, le Bureau 1.4.110 et son portail, la nouvelle vérification OSV des deux fichiers de versions donne zéro alerte sur 175 paquets Rust et 97 paquets du Bureau. Les versions des dépendances sont identiques à celles du candidat testé. Seul le numéro de l'application change par rapport à la qualification. Vérifier l'identité des deux programmes compilés, le paquet signé, les gardes, le chargement effectif et le retour disponible avant clôture. Ne pas installer le paquet 1.4.109 préparé précédemment.
