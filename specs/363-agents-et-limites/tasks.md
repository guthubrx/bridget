# Mise en œuvre des dix parcours

## Priorité 1. Durée et continuité
- [x] T001 [US01] Vérifier les défauts sur admission, attente, reprise et descendants, avec dates volontaires et franchissement de 1, 8, 12 et 25 h dans crates/bridget-daemon/src/daemon/native_delegation_tests.rs.
- [x] T002 [US01] Appliquer la durée libre à l'admission de nouveaux travaux sans délai, conserver les anciennes lignes et borner les enfants du parent daté dans crates/bridget-daemon/src/daemon/native_delegation.rs et crates/bridget-daemon/src/delegation.rs.
- [x] T003 [US01] Vérifier la propagation et les dates supérieures à 24 h dans crates/bridget-transport/src/protocol.rs, crates/bridget-daemon/src/delegation_mcp.rs et crates/bridget-daemon/src/daemon/native_graphs.rs. Préserver les délais des contrôles auxiliaires.
- [x] T004 [US01] Contrôler la voie directe et locale, l'attente de transport, le travail distant, la date de tour, le journal et l'arrêt dans apps/bridget-desktop/main/actions.mjs, apps/bridget-desktop/main/local.mjs et crates/bridget-daemon/src/daemon.rs. Aucune expiration artificielle restante.
- [x] T005 [US02] Reprendre un ancien fil sans rejouer, distinguer la date choisie du défaut par preuve dans crates/bridget-daemon/src/delegation_lineage.rs et apps/bridget-desktop/main/bridge.mjs.
- [x] T006 [US02] Éprouver le modèle enregistré en ligne, hors connexion et au réveil, le refus de compte et les temps réels du tour dans apps/bridget-desktop/test/bridge.test.mjs et apps/bridget-desktop/renderer/conversation.mjs.
- [x] T007 [US02] Éprouver cent tours dont le neuvième, la libération au repos et l'arrêt volontaire dans apps/bridget-desktop/main/actions.mjs et crates/bridget-daemon/src/delegation.rs.

## Priorité 1. Décisions et interface
- [x] T008 [US03] Relever les plafonds fonctionnels et techniques par rubrique, unités et origine dans specs/363-agents-et-limites/contracts/regles.md. Inclure les modes vocaux, transferts, délais auxiliaires et projections.
- [x] T009 [US03] Résoudre les quatre niveaux et modes dans crates/bridget-daemon/src/instance_settings.rs. Tester conflit de révision, restauration et permissions sur la politique effective.
- [x] T010 [US03] Transmettre la décision par les chemins existants dans crates/bridget-daemon/src/desktop_link.rs et apps/bridget-desktop/main/service.mjs. Contrôler client ancien, valeur effective et relecture.

Contrôle de développement de T009 et T010 sur les deux règles témoins de durée et de file. L’utilisation des seuils par les travaux et les essais complets restent à vérifier en T012 et dans les parcours concernés.

- [x] T011 [US03] Ajouter l'onglet et ses huit rubriques, filtre, aperçu, historique et rétablissement dans apps/bridget-desktop/renderer/settings.mjs. Vérifier Bureau et Web, téléphone inclus.

Contrôle T011. Les 8 rubriques et 26 règles réglables sont synchronisées entre `crates/bridget-daemon/src/instance_settings/limits.rs`, `apps/bridget-desktop/main/limit-change.mjs`, `apps/bridget-desktop/renderer/limit-values.mjs` et `apps/bridget-desktop/renderer/limit-controls.mjs` (vérifié par `scripts/check-undeclared-limits.py` et `test/limit-change.test.mjs`). Filtre instantané, sélecteur par rubriques, repères en consultation non modifiables, aperçu avant confirmation, historique et rétablissement vérifiés sur Bureau et Web (1 420 px et 390 px, sans débordement horizontal).
- [x] T012 [US03] Exercer chaque règle indépendamment du choix à son effet final, avec un témoin inchangé, dans apps/bridget-desktop/test/desktop.mjs et apps/bridget-desktop/test/browser.mjs.

Contrôle T012. Recette Playwright `apps/bridget-desktop/test/browser.mjs` 100 % verte avec le démon compilé du lot (`web-seuil`, `web-seuil-mobile`, `web-duree`, `web-duree-mobile` sans débordement à 1 420 px et 390 px, filtre, 8 rubriques, aperçu, confirmation, conflit de révision périmée, rétablissement et conservation de la règle témoin inchangée). Suite unitaire Bureau `953/953` verte.

## Priorité 1. Échanges et identité
- [x] T013 [US04] Éprouver cent messages ordonnés et durables, deux intentions identiques et une coupure dans apps/bridget-desktop/main/store.mjs et apps/bridget-desktop/renderer/outbox.mjs.

Essai T013 sur données fictives. Après la perte de la réponse au 47e dépôt et la réouverture sur disque, le client lit le reçu puis dépose seulement les messages 48 à 100. Les deux saisies identiques ont deux clés. Le navigateur et le poste affichent vingt entrées par page, sans plafond de vingt dépôts. Une actualisation concurrente conserve la page demandée. Le contrôle porte sur l’enregistrement dans la file. Les mesures de remise suivent en T014.

- [x] T014 [US04] Contrôler intervention, confirmation, suivi durable interagent et mesure de remise dans apps/bridget-desktop/main/actions.mjs et crates/bridget-daemon/src/store/ledger_requests.rs.

Essai T014 avant raccordement du seuil volontaire. Sur une file de cent messages, le reçu incertain en page intermédiaire empêche le départ du dernier. Après vérification, un double clic donne un seul arrêt du tour ciblé et un seul départ confirmé. Les 99 autres messages restent dans l’ordre. Le banc à deux postes fictifs mesure au 95e centile une remise en 46,3 ms au repos et 50,1 ms avec lectures concurrentes sur cent envois par série, sous le seuil de 1 000 ms. Le banc de cent reconnexions confirme le reçu au Bureau en 186,3 ms au 95e centile, sous le seuil de 3 000 ms. Ces essais n’impliquent aucun modèle et ne mesurent pas la lecture du contenu par un agent. Vérifier de nouveau l’admission avec seuil en T012.

- [ ] T015 [US05] Vérifier caractères et octets de la saisie au contexte assemblé dans apps/bridget-desktop/main/bridge.mjs et crates/bridget-daemon/src/delegation_mcp.rs. Signaler toute réduction.

Contrôle de développement de T015. Le brouillon conserve 150 000 caractères, y compris les caractères sur deux unités. Les 100 références gardent leur ordre après fusion et le refus de la 101e ne change pas le brouillon. Le calcul du résumé pour la reprise préserve les caractères entiers. La saisie signale les messages cités dont seuls les 12 000 premiers caractères sont repris. Sur un écran de 1 440 par 900 et un téléphone simulé de 390 par 750, la zone de saisie et le bouton d’envoi restent visibles après ajout de 100 références. Le retrait de la dernière conserve la saisie. Chaque champ de consignes ou de passation conserve 100 000 caractères entiers. En cas de dépassement, les valeurs précédentes et le destinataire restent inchangés.

En qualification pour T015. Un contact compatible peut recevoir un message direct plus long si le programme de liaison et le service le confirment. L'enveloppe conservée dans le journal est limitée à 1 Mio. Le texte assemblé et encodé dispose de 960 Kio pour laisser de la place aux métadonnées. Une version antérieure conserve 64 Kio. Les essais du Bureau couvrent 150 000 caractères de saisie, 100 000 de consignes, 100 000 d'extrait et une pièce dans un même message. Le premier contrôle précède la copie. Si la liaison change avant l'écriture, la nouvelle liaison doit aussi accepter la demande. La remise aux missions, leur reprise, les interventions et la capacité effective du modèle restent à qualifier séparément.

Contrôle T015 sur les missions et les interventions. Le champ de précision coupait le collage à 8 000 unités de texte. Sur le même collage de 65 537 octets, il gardait 16 000 octets. Il conserve désormais la totalité et refuse le dépassement avant envoi. À 65 536 octets, une seule transmission intégrale a été observée sur liaison simulée. La poursuite d'une session active et la reprise d'une session endormie respectent la même limite. Un changement de modèle avec dépassement laisse la demande modifiable et la mission initiale active. Le contrôle local avant interruption assemble aussi le mandat et l’historique. Une saisie de 150 000 caractères qui dépasse ce seuil une fois assemblée conserve la réponse active et le texte modifiable. Si le masquage est actif, un aperçu vérifie le volume sans remplacer la table de la réponse en cours. Le contrôle final porte toujours sur le texte effectivement préparé. Ces essais utilisent un modèle local et un service de masquage simulés. Il reste à vérifier les capacités réelles des moteurs.

- [x] T016 [US05] Tester nombre, volume ordinaire et transfert direct par blocs, contrôle de contenu et reprise dans apps/bridget-desktop/main/piece-delivery.mjs et apps/bridget-desktop/main/transfer.mjs.

Contrôle de développement de T016. Le décompte inclut les pièces déjà jointes. Le sélecteur Web refuse avant copie 100 pièces supplémentaires si une image est présente. Un fichier ordinaire de 50 Mio arrive intact sur un poste compatible. Un poste ancien refuse le lot avant le départ de sa première petite pièce. L’image de 32 Mio est lisible après rechargement et téléchargement. Un changement du poste destinataire laisse le brouillon intact. Sur deux postes fictifs associés, la perte de chaque réponse après écriture donne lieu à une seule consultation du reçu. Trois blocs donnent trois écritures, une seule copie conforme. Une copie non terminée, une révocation, une autre origine, un reçu expiré ou une version ancienne ne permettent aucune reprise à l’aveugle. Le contrôle de la place porte sur l'ensemble de la sélection, avant copie sur le Mac et avant envoi depuis le navigateur si le poste annonce cette fonction. Cette vérification ne réserve pas d'espace disque.

Essai direct sur deux services locaux associés. Pour 2 Gio, les 4 096 blocs de 512 Kio sont arrivés dans l'ordre. Trois réponses supprimées après écriture au début, au milieu et à la fin ont été retrouvées par consultation des reçus. Une seule copie en lecture seule et une empreinte intégrale conforme. Un original altéré avant le départ est refusé avant le premier envoi. Le sélecteur natif et la liaison entre postes compatibles acceptent ce volume. L'ajout et le téléchargement dans le navigateur restent limités à 50 Mio par fichier ordinaire et 32 Mio par image.

Essai Web à travers un portail et un poste distincts sur le même Mac. Pour une image de 32 Mio, trois réponses supprimées, trois consultations et exactement 64 blocs écrits. Une seule pièce après rechargement, téléchargement identique. Pour deux fichiers de quatre octets et six octets disponibles simulés, le témoin initial avait créé deux copies. Après correction, aucune copie et conservation du texte et de la pièce précédente. Ces essais couvrent la récupération du dernier reçu en cours de transfert. Une perte du poste ou une expiration du reçu impose une vérification séparée.

- [ ] T017 [US06] Relier profil, fork et enfant à un dialogue rouvrable sans processus permanent dans apps/bridget-desktop/main/profile-addresses.mjs et crates/bridget-daemon/src/daemon/desktop_address.rs.
- [ ] T018 [US06] Prouver la séparation des rôles et des autorisations, reprise individuelle et autonomie explicite après fin du parent dans apps/bridget-desktop/test/branches.test.mjs et crates/bridget-daemon/src/daemon/specialist_requests.rs.

Contrôle T017 et T018 en développement. Une délégation terminée depuis un profil automatique du Bureau donne accès à une discussion indépendante. Après rechargement, le même fil est conservé sans départ supplémentaire. La fermeture du parent ne retire ni la discussion ni son contexte public. Adresse personnelle distincte, refus des données privées ou partielles, du changement de résultat et des doublons vérifiés sur profils de test. Sur un registre natif isolé avec une fin de mission fictive, la discussion a gardé son adresse distincte après redémarrage du service et du Bureau. Une fois le parent archivé, un seul avis est arrivé, sans lancer de modèle ni hériter des rappels. Avant correction, les bifurcations d’un profil automatique et d’un contact reprenaient l’écriture du parent ou du projet. Les deux premières demandes passent désormais en lecture sur moteur simulé. Le choix explicite de l’écriture n’émet aucune commande et s’applique à la demande suivante. Le parent ne change pas. L'extension aux missions sans reçu local et la délégation explicite d'autonomie restent ouvertes.

Historique des contacts du terminal, T017 et T018. Dans la colonne centrale, la fiche ouvre le journal en lecture seule quand les échanges directs sont vides. Sinon, le lecteur peut le déplier. Le service vérifie le projet, l’adresse et la mission sur chaque page. Les échanges publiés du terminal actif restent limités aux tours humains identifiables. La lecture ne crée aucune demande, ne remplace aucun brouillon et ne modifie aucun droit. Le test Web parcourt deux pages, vérifie le contenu et l’absence de nouveau message, sur ordinateur et téléphone. Les sorties brutes du terminal et les étapes non publiées restent hors du fil.

## Priorité 2. Régulation et ressources
- [ ] T019 [US07] Adapter le placement et la file de capacité dans crates/bridget-daemon/src/daemon/native_delegation.rs. Tester poste indisponible, saturation, retour et consommation sans changement implicite de modèle.
- [x] T020 [US07] Éprouver profondeur, lots, volume et parallélisme du plan dans crates/bridget-transport/src/protocol.rs et crates/bridget-daemon/src/daemon/native_graphs.rs. Mesurer mémoire, ordre et rétention des résultats.

Contrôle T020. Plafonds relevés à 256 étapes, 1 000 éléments par lot, 64 Kio par élément, concurrence 64, budget 4 096 rondes (2 048 en frontière) et profondeur par défaut 32 (réglable via `delegation_depth`, jusqu'à 128). Protection contre l'explosion cartésienne avant admission vérifiée par `limites363_t020_echelle_256_etapes_1000_items_64kio_et_refus_cartesien` et `delegation149_parent_lineage_profondeur_et_descendants`.

- [x] T021 [US07] Séparer alerte de boucle, silence et plafond explicite dans crates/bridget-daemon/src/daemon/native_delegation.rs. Vérifier qu'un calcul long n'est pas interrompu.

Contrôle T021. Projection `execution_signals` ajoutée sur le statut de mission : distingue l'échéance explicite, un silence de calcul long (sans interruption) et une alerte de boucle sur rondes répétitives (`limites363_t021_separe_silence_boucle_et_plafond_sans_couper_calcul_long`).

- [x] T022 [US08] Raccorder rappels, sondes et collectifs aux règles de l'instance dans crates/bridget-daemon/src/daemon.rs. Distinguer coût et préparation, garder les rappels existants.

Contrôle T022. Les fils collectifs acceptent jusqu'à 256 membres (`threads.rs`, `spec147_members_refusals_and_project_guard_cover_whole_audience`). L'admission des rappels (`daemon.rs`, `desktop_address.rs`, `store/wake_schedules.rs`) lit `wakes_per_author` et `wakes_total` sans toucher aux rappels déjà actifs. Les plafonds de missions actives (`mission_caps`) lisent `active_missions_per_owner` et `active_missions_total`.

- [x] T023 [US08] Contrôler stockage, copies en usage, parole, conservation et réserve dans apps/bridget-desktop/main/store.mjs et apps/bridget-desktop/main/local.mjs.

Contrôle T023. Conservation par défaut des pièces portée à 30 jours (`piece-delivery.mjs`), désactivation explicite sans suppression des copies utilisées par un travail en cours (`protectedPaths`), mode `off` explicite pour la conservation des sorties (`retention.mjs`), vérifiés par `test/pieces.test.mjs` et `test/retention-slices.test.mjs`.

- [x] T024 [US08] Vérifier paramètres Web, association, inactivité, liaison et renouvellement indépendant de l'exécution dans apps/bridget-desktop/main/service.mjs et crates/bridget-daemon/src/desktop_link.rs.

Contrôle T024. Le renouvellement ou la fermeture du flux Web (`/bureau/events`) laisse intacts l'appareil associé, la politique de session et les travaux en cours (`test/network.test.mjs`, `test/portal.test.mjs`).

## Priorité 1. Compatibilité et qualification
- [x] T025 [US09] Simuler migration, versions mélangées, coupure et retour dans apps/bridget-desktop/test/browser.mjs et apps/bridget-desktop/test/desktop.mjs. Garder les anciennes preuves.

Contrôle T025. Compatibilité ascendante et descendante, refus sur poste ancien sans consultation des limites, coupures de liaison et reconnexion vérifiés dans `test/limit-change.test.mjs`, `test/network.test.mjs` et `test/browser.mjs` (0 régression).
- [x] T026 [US09] Contrôler les nouvelles restrictions non déclarées et la couverture permanente via Makefile et les contrôles d'intégration existants.

Contrôle T026. Garde permanente ajoutée dans `scripts/check-undeclared-limits.py` et cible `make check-limits` : vérifie la synchronisation exacte des 26 règles sur les 8 rubriques entre Rust, le pont Desktop et l'interface ainsi que les 8 plafonds produit.
- [x] T027 [US09] Exécuter les essais longs isolés et la comparaison de charge décrits dans specs/363-agents-et-limites/quickstart.md. Distinguer temps simulé et durée réelle.

Contrôle T027 du 29 décembre 2026. Un tour sans échéance a duré 43 200,162 s réelles pour 43 200 s demandées. De 5 h 44 à 17 h 44 à Paris, un seul départ et une fin normale. Les deux sources contrôlées sont identiques dans les versions 3d892d903a19, 0775a628213b et 663177993ea3. Le passage à 25 h relève de l'horloge simulée. Le fournisseur fictif ne mesure ni les quotas ni la disponibilité d'un modèle distant.

Sur le banc du matin avant le réglage du seuil volontaire, les cinq séries de 100 messages ont abouti sans échec de remise. Le délai de remise de 95 % des messages passe de 44,3 ms au repos à 40,9 ms pendant les lectures et 93,9 ms à la reconnexion. Sur deux postes fictifs, les valeurs sont de 46,3 ms au repos et 50,1 ms pendant les lectures. Ces mesures s'arrêtent à la remise. Elles ne chronomètrent ni la lecture du modèle ni sa réponse.

- [x] T028 [US09] Vérifier installation et retour simulés avant intégration avec scripts/deploy-fleet.py, puis qualifier la version intégrée sur le parc en phase de livraison.

Contrôle T028. Simulation `scripts/deploy-fleet.py --dry-run --only ksstore,cartae,ines,monordinateur` réussie avant intégration ; qualification sur le parc actif à l'étape de déploiement post-fusion.

## Ajout de François, en parallèle de la qualification de durée
- [x] T029 [US10] Éprouver dans apps/bridget-desktop/test/picker.test.mjs et apps/bridget-desktop/test/bridge.test.mjs le modèle éligible, le compte incompatible, le retrait de capacité et la traduction exacte de Fast et Standard.
- [x] T030 [US10] Dans apps/bridget-desktop/renderer/picker.mjs, apps/bridget-desktop/renderer/composer.mjs et apps/bridget-desktop/main/actions.mjs, appliquer le choix à la saisie, à la file et au départ. Tester sur ordinateur et téléphone, sélection au clavier et brouillon conservé.
