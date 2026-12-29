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
- [ ] T009 [US03] Résoudre les quatre niveaux et modes dans crates/bridget-daemon/src/instance_settings.rs. Tester conflit de révision, restauration et permissions sur la politique effective.
- [ ] T010 [US03] Transmettre la décision par les chemins existants dans crates/bridget-daemon/src/desktop_link.rs et apps/bridget-desktop/main/service.mjs. Contrôler client ancien, valeur effective et relecture.
- [ ] T011 [US03] Ajouter l'onglet et ses huit rubriques, filtre, aperçu, historique et rétablissement dans apps/bridget-desktop/renderer/settings.mjs. Vérifier Bureau et Web, téléphone inclus.
- [ ] T012 [US03] Exercer chaque règle indépendamment du choix à son effet final, avec un témoin inchangé, dans apps/bridget-desktop/test/desktop.mjs et apps/bridget-desktop/test/browser.mjs.

## Priorité 1. Échanges et identité
- [ ] T013 [US04] Éprouver cent messages ordonnés et durables, deux intentions identiques et une coupure dans apps/bridget-desktop/main/store.mjs et apps/bridget-desktop/renderer/outbox.mjs.
- [ ] T014 [US04] Contrôler intervention, confirmation, suivi durable interagent et mesure de remise dans apps/bridget-desktop/main/actions.mjs et crates/bridget-daemon/src/store/ledger_requests.rs.
- [ ] T015 [US05] Vérifier caractères et octets de la saisie au contexte assemblé dans apps/bridget-desktop/main/bridge.mjs et crates/bridget-daemon/src/delegation_mcp.rs. Signaler toute réduction.
- [ ] T016 [US05] Tester nombre, volume ordinaire et transfert direct par blocs, contrôle de contenu et reprise dans apps/bridget-desktop/main/piece-delivery.mjs et apps/bridget-desktop/main/transfer.mjs.
- [ ] T017 [US06] Relier profil, fork et enfant à un dialogue rouvrable sans processus permanent dans apps/bridget-desktop/main/profile-addresses.mjs et crates/bridget-daemon/src/daemon/desktop_address.rs.
- [ ] T018 [US06] Prouver la séparation des rôles et des autorisations, reprise individuelle et autonomie explicite après fin du parent dans apps/bridget-desktop/test/branches.test.mjs et crates/bridget-daemon/src/daemon/specialist_requests.rs.

## Priorité 2. Régulation et ressources
- [ ] T019 [US07] Adapter le placement et la file de capacité dans crates/bridget-daemon/src/daemon/native_delegation.rs. Tester poste indisponible, saturation, retour et consommation sans changement implicite de modèle.
- [ ] T020 [US07] Éprouver profondeur, lots, volume et parallélisme du plan dans crates/bridget-transport/src/protocol.rs et crates/bridget-daemon/src/daemon/native_graphs.rs. Mesurer mémoire, ordre et rétention des résultats.
- [ ] T021 [US07] Séparer alerte de boucle, silence et plafond explicite dans crates/bridget-daemon/src/daemon/native_delegation.rs. Vérifier qu'un calcul long n'est pas interrompu.
- [ ] T022 [US08] Raccorder rappels, sondes et collectifs aux règles de l'instance dans crates/bridget-daemon/src/daemon.rs. Distinguer coût et préparation, garder les rappels existants.
- [ ] T023 [US08] Contrôler stockage, copies en usage, parole, conservation et réserve dans apps/bridget-desktop/main/store.mjs et apps/bridget-desktop/main/local.mjs.
- [ ] T024 [US08] Vérifier paramètres Web, association, inactivité, liaison et renouvellement indépendant de l'exécution dans apps/bridget-desktop/main/service.mjs et crates/bridget-daemon/src/desktop_link.rs.

## Priorité 1. Compatibilité et qualification
- [ ] T025 [US09] Simuler migration, versions mélangées, coupure et retour dans apps/bridget-desktop/test/browser.mjs et apps/bridget-desktop/test/desktop.mjs. Garder les anciennes preuves.
- [ ] T026 [US09] Contrôler les nouvelles restrictions non déclarées et la couverture permanente via Makefile et les contrôles d'intégration existants.
- [ ] T027 [US09] Exécuter les essais longs isolés et la comparaison de charge décrits dans specs/363-agents-et-limites/quickstart.md. Distinguer temps simulé et durée réelle.
- [ ] T028 [US09] Vérifier installation et retour simulés avant intégration avec scripts/deploy-fleet.py, puis qualifier la version intégrée sur le parc en phase de livraison.

## Ajout de François, en parallèle de la qualification de durée
- [x] T029 [US10] Éprouver dans apps/bridget-desktop/test/picker.test.mjs et apps/bridget-desktop/test/bridge.test.mjs le modèle éligible, le compte incompatible, le retrait de capacité et la traduction exacte de Fast et Standard.
- [x] T030 [US10] Dans apps/bridget-desktop/renderer/picker.mjs, apps/bridget-desktop/renderer/composer.mjs et apps/bridget-desktop/main/actions.mjs, appliquer le choix à la saisie, à la file et au départ. Tester sur ordinateur et téléphone, sélection au clavier et brouillon conservé.
