# Audit de réutilisation du bureau

## Decision

Statut: PASS
Date: 2026-12-20
Feature dir: specs/333-bridget-desktop

La communication, l'admission, les identités et la présentation commune existent. Le processus de bureau, son historique local et ses raccordements sont spécifiques au poste.

## Synthese

| Mesure | Nombre |
|---|---:|
| Domaines extraits du plan | 12 |
| Domaines examinés | 12 |
| Réutilisations prévues | 8 |
| Créations avec précédent ou dépendance justifiée | 4 |
| Duplications évidentes | 0 |
| Décisions à demander | 0 |

## Reutilisations correctement identifiees

| Élément | Décision | Preuve et portée |
|---|---|---|
| Session | REUTILISER | crates/bridget-daemon/src/wrapper.rs:2763 et :2727, identité et projet |
| Réception | REUTILISER | crates/bridget-daemon/src/wrapper.rs:1860, lot et reçus avec stockage durable |
| Missions et envoi | REUTILISER | crates/bridget-daemon/src/mcp.rs:925 et delegation_mcp.rs:2798, contrat natif et contrôle de portée |
| Annuaire et placement | REUTILISER | crates/bridget-daemon/src/cli.rs:3970, catalogue observé et lectures humaines |
| Questions, journal et preuves | REUTILISER | crates/bridget-daemon/src/communication/client.rs:1555 et cli.rs:1266, journal et réponses humaines |
| Coque, thème et paramètres | REUTILISER | crates/bridget-daemon/assets/console/index.html:9 et :136, distributions web de modules-prives |
| Brouillons et notifications | REUTILISER | modules-prives/README.md:32 et :33, ports de stockage locaux |
| Contexte et livraison | REUTILISER | specs/323-pont-kairn-couplage-lache/spec.md:1 et Iris/src/agents.rs:17, commandes en lecture |

## Existant potentiellement pertinent non mentionne

| Sujet | Proche | Preuve | Décision |
|---|---|---|---|
| Fenêtre et navigation | Ancien bureau retiré | specs/089-communication-core/spec.md:1 | CREER le client, le préchargement, les contrôles du paquet et la navigation isolée |
| Historique, pièces et sélection | Journal des agents | crates/bridget-daemon/src/cli.rs:1266 | CREER les tables et les opérations du profil local, distinctes du journal serveur |
| Fichiers, terminal, différences et panneau | Contrôles de travail distant | crates/bridget-daemon/src/cli.rs:3355 | CREER les vues et ports du poste. Les commandes de travail distant ne constituent pas un terminal local |
| Réponse orale et titres | Rendu des anciens échanges | specs/081-conversation-renderer/spec.md:1 | CREER synthèse locale et lecteur en conservant la réponse d'origine |

## Duplications evidentes

Aucun moteur parallèle de délégation, base de comptes, outil de livraison ou serveur de fichiers. Le catalogue et les questions restent dans leurs applications.

## Memoires et regles applicables

| Source | Conséquence |
|---|---|
| AGENTS.md et constitution synchronisée | Dossier Iris, CI, revue et PR. Pas de modification d'une identité existante |
| .specify/memory/standards.md | Contrôles de projet et recherches avant ajout |
| docs/grammaire-ui.md et décision 282 | Paramètres en superposition, états et actions lisibles |
| Guides modules-partages et modules-prives | Versions précises, actifs distribués à la construction et exclus de Git |

## Specs livrees applicables

089 pour la frontière de communication. 155 et 181 pour les décisions. 303, 321 et 325 pour le placement. 323, 324 et 329 pour le contexte. Les spécifications 074 et 081 sont historiques.

## Journal de recherche

| Recherche | Périmètre | Résultat |
|---|---|---|
| bridget-desktop, desktop-link, conversation, projet | git grep, historique, specs et applications | Ancien relais retiré |
| connect_and_register_at, deliver_batch_to_interactive, execute_tool_at_with_scope, task, journal, questions | crates, clients et commandes de lecture | Bibliothèque native disponible |
| electron, WebContentsView, node:sqlite, TerminalService, xterm, oxlint, lucide, ollama | manifestes, scripts, Rust, Android | Aucune application réutilisable |
| app-shell-kit, creerModaleParametres, draft-kit, notifications-kit, grammaire-kit | console et paquets privés | Utiliser les distributions et ports |

## Arbitrages

| Sujet | Décision | Justification | Date |
|---|---|---|---|
| Processus, construction et tests | CREER avec Electron verrouillé et Oxlint | Aucun hôte actif après 089. Le moteur fournit SQLite, l'isolation du rendu et les fenêtres de navigation. Oxlint applique la constitution | 20/12 |
| Terminal | CREER avec xterm, ajustement et pseudo-terminal du poste | Le journal de cli.rs:1266 n'est pas interactif. Les lignes de sortie ne doivent pas être interprétées comme du HTML | 20/12 |
| Icônes et typographie | CREER l'assemblage à partir de ressources sous licence | La console index.html:9 ne contient pas les pictogrammes de messagerie. Aucun actif d'un autre client | 20/12 |
| Passation, classement et lecture | CREER les vues et le stockage local, REUTILISER le routage | La mission de cli.rs:3355 ne contient ni brouillon ni préférence de lecture. Appels locaux via les API du poste | 20/12 |
| Habillage et saisie | REUTILISER les six distributions privées contrôlées par modules.json | AppShellKit dans layout.mjs, ThemeKit, GrammaireKit, NotificationsKit et SettingsKit dans settings.mjs, DraftKit dans composer.mjs. Le stockage de brouillons reste local | 20/12 |
| Choix du compte, reprise et permissions | REUTILISER le catalogue, les relevés d'usage et la liaison native | Aucun calcul local de placement. Le refus et le reçu du service font foi. Le bureau relit les effets présentés avant de transmettre une décision | 20/12 |
| Conservation des admissions et des retours | ADAPTER la réception du wrapper, CREER la liaison entre stockage et fenêtre | Le suivi d'origine couvre la remise au destinataire. Une seconde transaction locale lie la réponse au fil avant d'acquitter la réception du bureau. Les pages de reprise ne réémettent pas les missions | 20/12 |
| Liens et consultation des preuves | REUTILISER les lectures roadmap et iris | Le module links.mjs protège les changements de projet et de consentement pendant une lecture. Le rapprochement par mots du titre fonctionne hors modèle | 20/12 |
| Titre, synthèse et voix | REUTILISER le moteur local et les voix de macOS | local.mjs transmet au moteur local choisi uniquement les textes utiles. L'écoute et les commandes de pause réutilisent la lecture multimédia de la fenêtre | 20/12 |
| Banc de validation | ADAPTER les commandes de test existantes, CREER un profil temporaire isolé | Playwright pilote le même exécutable. Les tests de la liaison utilisent un vrai service isolé. Les réponses d'essai ne sont pas incluses dans l'application | 20/12 |

## Gate avant tasks

- [x] Aucune duplication évidente non arbitrée
- [x] Chaque item extrait du plan a une ligne d'audit
- [x] Les règles projet applicables ont été lues
- [x] Les specs existantes proches ont été vérifiées
- [x] Le plan et les divergences ont une justification

### Vérification complémentaire

Les fonctions du wrapper sont internes à la bibliothèque, dont la déclaration est dans crates/bridget-daemon/Cargo.toml:10. REUTILISER par un module interne compilé sous fonctionnalité et un point d'entrée dédié. Ne pas les rendre appelables directement par le rendu. Aucune copie des mécanismes de preuve.

Les lectures de l’annuaire et du catalogue, des décisions humaines et des liaisons de projet utilisent la même exécution sans interpréteur de commandes. La fonction readService de main/system.mjs précise la source d’une consultation en échec et conserve la cause technique hors de l’écran. Les commandes qui peuvent changer une mission gardent leur propre traitement du reçu. Le lecteur vocal réutilise les événements du navigateur et les voix du Mac. La tentative de démarrage courante distingue une pause volontaire d’une erreur de décodage. Aucun paquet supplémentaire.

Le relevé existant SubscriptionQuota (crates/bridget-daemon/src/usage_quotas.rs:824) associe des connexions et des machines à une réserve. REUTILISER ce rapprochement dans main/bridge.mjs puis présenter un seul relevé par abonnement dans le sélecteur et les réglages (renderer/subscriptions.mjs). Le regroupement est valable pour cette lecture uniquement. Une correspondance ambiguë reste sans pourcentage. Le nom seul ne fait jamais preuve, une connexion choisie ne fixe pas de machine supplémentaire. Aucun montant ni identifiant privé du titulaire n'est nécessaire.
