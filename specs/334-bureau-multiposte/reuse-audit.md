# Audit de réutilisation, bureau multiposte

## Decision

Statut: PASS

21 décembre 2026. /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/specs/334-bureau-multiposte

Le bureau 333 garde ses données, ses parcours et ses commandes. Les ajouts sont limités à la reprise de sources existantes, l'accès sécurisé à ces commandes et la passation entre propriétaires. Aucune duplication évidente sans décision.

## Synthese

La première recherche a porté sur les modules, commandes et tables du bureau et du service. Le client et la façade de commandes ont des points d'extension. Le protocole des agents ne peut donner au navigateur un accès général à la machine. Une copie de lecture n'a pas d'autorité d'exécution.

## Reutilisations correctement identifiees

Toutes les références aux fichiers du bureau ci-dessous ont pour base /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte/apps/bridget-desktop. Les autres chemins de code ont pour base /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-334-multiposte.

| Objet | Décision | Origine et limite |
|---|---|---|
| Agents, groupes, fils, brouillons, recherche | REUTILISER | main/store.mjs:32, 111, 143, 180, 214. Identité stable et contrôle de version déjà présents. |
| Annuaire et rattachement | REUTILISER | main/bridge.mjs:110 et 365, main/service.mjs:157. Exposer une portée large sans transformer un homonyme en cible. |
| Pièces privées et accès au projet | REUTILISER | main/workspace.mjs:21, 75, 93, 104. Partager l'écriture vérifiée entre la sélection locale, la migration et l'ajout web. |
| Navigation, saisie, détails, réglages | REUTILISER | renderer/navigation.mjs:85, composer.mjs:91, conversation.mjs, settings.mjs:212 et les six distributions déjà contrôlées par scripts/build.mjs. |
| Placements, reprise et preuve | REUTILISER | main/actions.mjs:81,156,233, main/bridge.mjs:142, crates/bridget-daemon/src/desktop_link.rs:94 et daemon/native_delegation.rs:2494. Aucun second répartiteur. |
| Références de projet | REUTILISER | main/links.mjs, renderer/integrations.mjs:94. Ne pas recopier le registre de Kairn ou les règles d'Iris. |
| Protection de l'origine et authentification | REUTILISER | /Users/moi/Nextcloud/10.Scripts/77.modules-prives/packages/http-guard-kit/dist/serveur/securite.js:28, /Users/moi/Nextcloud/10.Scripts/77.modules-prives/crates/guthubrx-oidc-kit/src/bin/guthubrx-oidc-gate.rs:569. Vérifier en plus l'origine exacte et la session personnelle. |
| Distribution | REUTILISER | scripts/package.mjs et pilote de compilation du dépôt. Installation privée, signature et sauvegarde. |

## Existant potentiellement pertinent non mentionne

La fédération historique et le service mobile autorisent des opérations de messagerie. Ni le schéma des fils privés du bureau ni le changement de dépositaire n'y figurent. Le module Rust de stockage fournit des clés de séparation et ne possède pas d'originaux. Le client dispose déjà de fichiers par projet avec vérification d'appartenance. Préserver ce stockage, sans installer un deuxième garde-meuble de fichiers.

## Duplications evidentes

Aucune après sélection de desktopService comme seule façade métier, du même rendu et de Workspace pour les pièces. Pas de nouveau registre de comptes, de service de recherche ou de seconde politique de délégation. Vérifier après développement les traitements remplacés et les fichiers sans appelant.

## Memoires et regles applicables

Confidentialité confirmée dans la session 333 et le mandat Kairn. Constitution 2.5.0, socle graphique, grammaire de la console, guide des modules. Aucun accès de migration en écriture au client historique. Envoi et transfert ont des confirmations distinctes. Les artefacts de contrôle restent hors Git.

## Specs livrees applicables

008, 022 et 333 pour la lecture et les contenus. 096, 161, 177 pour le réseau privé et l'autorité des missions. 222 pour les profils. Décisions 177 et 283. Ne pas réintroduire l'ancien client supprimé.

## Journal de recherche

- Noms : projectAgents, directory, desktopService, Workspace, Store, stable_uuid, publicEvents, recordJournal, parent_fact, grant_agent, on_native_permission_fact, ecritureAutorisee, OIDC_GATE_UPSTREAM_URL.
- Responsabilités : import d'historique, fil bifurqué, annuaire transversal, copie de lecture, propriété d'agent, transfert, reçu d'admission, contrôle d'origine, appairage, terminal et droits. Recherche dans les sources, les modules, les décisions et les spécifications. Les manifestes du bureau ne comportent que le terminal en dépendance d'exécution, Node apporte SQLite, HTTP, TLS et compression.

## Arbitrages

| Sujet | Décision | Justification vérifiée le 21 décembre |
|---|---|---|
| Migration, provenance et progression | CREER l'adaptateur local et ses contrôles. REUTILISER la conversion Rust. | crates/bridget-daemon/src/t3code.rs:374 calcule l'identité. Le journal de main/bridge.mjs:170 filtre une demande et n'a ni la filiation ni les originaux des pièces. |
| Détail paginé des étapes | CREER un stockage de détail rattaché à un travail ou à un message. | main/store.mjs:317 ne conserve qu'une fenêtre courte. Reprendre le rendu de conversation et le calcul des heures, sans dupliquer les corps. |
| Service de poste et transport de la fenêtre | CREER les transports privés, leur contrôle de contexte et les tests. | main/service.mjs:70 contient déjà les opérations. main/index.mjs les enferme dans une fenêtre. Seul le transport doit changer. |
| Accès web, appairage, pairs | CREER les adaptateurs de session, liaison et cache borné. | preload.cjs:1 ne fonctionne que dans la fenêtre. La passerelle existante assure la connexion du portail, elle n'accorde pas les commandes privées. |
| Propriété et passation | CREER le journal de changement de poste et le format vérifié. | main/store.mjs:185 change l'interlocuteur du fil, et non le détenteur des données. Versionner le transfert plutôt que dupliquer les tables de travail. |
| Déploiement des postes | CREER l'installateur du service utilisateur en complément du paquet. | scripts/package.mjs produit un paquet Mac. Le déployeur de la flotte concerne les binaires communs. Aucun module privé dans leur distribution. |

## Gate avant tasks

- [x] Aucune duplication évidente non arbitrée
- [x] Chaque item extrait du plan a une ligne d'audit
- [x] Les règles projet applicables ont été lues
- [x] Les spécifications existantes proches ont été vérifiées
- [x] Le plan a été ajusté et les divergences ont une justification
