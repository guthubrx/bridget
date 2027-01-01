# Audit de réutilisation
## Decision
Statut: PASS
Date: 2027-01-01
Feature dir: specs/382-agent-permanent
## Synthese
Étendre les services existants sans fournisseur, base distante ou protocole parallèle.
## Reutilisations correctement identifiees
- Identité et fenêtres, store.mjs:854 et wrapper/shared_terminal.rs:49,187.
- Lecture, main/contact-history.mjs:154, renderer/contact-history.mjs:228, renderer/read-cache.mjs:305 et main/store.mjs:1149.
- Envoi, main/actions.mjs:1258, renderer/message-state.mjs:50. Présence, navigation.mjs:455.
- Incidents, actions.mjs:2150, renderer/settings.mjs:91. Reprise du graphe, native_graphs.rs:8276. Pièces, workspace.mjs:444.
## Existant potentiellement pertinent non mentionne
Le lecteur incrémental possède from_offset, journal.rs:747. Le réutiliser pour les reprises.
## Duplications evidentes
Aucune à créer. Garder les contrôles d’identité existants et la conservation des originaux.
## Memoires et regles applicables
Constitution, standards, règles du dépôt. Un dossier de travail, pas de test sur une mission active.
## Specs livrees applicables
367, 370, 374, 380, 381.
## Journal de recherche
Recherches terminalCache, shared_terminal, projectMember, AttachWindow, journal, transfer, quota et historique dans les sources, manifestes et tests. Pas de nouvelle dépendance.
## Arbitrages
La mémoire du navigateur ne peut garantir la continuité après redémarrage. Le stockage de la vue du journal doit être lié à la fiche et révocable. Les messages ordinaires servent aussi à la transmission, ne pas les rejouer.
## Gate avant tasks
- [x] Aucune duplication evidente non arbitree
- [x] Chaque item extrait du plan a une ligne d’audit
- [x] Réutilisation, exclusions et contraintes explicites
- [x] Aucun arbitrage ouvert

### Décisions de réalisation
Le service de lecture des contacts garde la décision d'autorisation, la publication des détails et les curseurs. Les tables messages et steps participent à la remise et aux exports. Une table locale terminal_turns séparée permet de rechercher le texte public déjà lu, de le purger par adresse et de l'exclure des transferts. Le lecteur terminal-turns limite les lectures aux fichiers privés du poste validé. La surveillance de ce dossier réutilise le canal d'événements et son contrôle d'origine. Le signal ne contient aucun texte.
La mesure sur vingt ouvertures a mis en évidence deux lectures complètes du répertoire par page. La demande existante DelegationContactRead (native_delegation.rs, closed_journal) vérifie déjà la personne et la mission sur le maître. Retourner avec la décision la présence minimale de la seule adresse vérifiée, en réutilisant la route native et l'attestation du projet. Les clients précédents ignorent ce champ. Aucun nouveau protocole ni droit.

### Arbitrages
La recherche plein texte du Bureau (main/store.mjs:199, main/retention.mjs:312) indexe des messages livrables. Reprendre son moteur FTS5 avec un index trigramme sur terminal_turns évite d’insérer des doublons dans les messages. La table terminal_heads vérifie le dernier curseur, sa session et la liste des fichiers du journal après redémarrage. Cette preuve reste locale. Aucun paquet supplémentaire.
