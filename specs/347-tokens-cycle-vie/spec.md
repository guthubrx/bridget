# Spécification : Sobriété des jetons MCP, compaction au repos, transfert de contexte borné, cycle de vie unifié et pools mémoire (Lot 2, BR-347-TOKENS-CYCLE-VIE)

## Phase 0 : Cadrage et reformulation ambitieuse

### Demande initiale
Réduire le volume de données transmis aux moteurs et les relances inutiles. Garder la main sur les conversations et les ressources des machines.

### Demande reformulée
Le périmètre couvre le coordinateur, les machines de travail et le Bureau 1.4.66.
1. **Catalogue d’outils**. Conserver les noms et les paramètres des outils en mode standard. Charger le détail à la demande. Les clients avec une limite par outil gardent le mode réduit.
2. **Zéro tour fantôme après livraison d'un résultat natif et hygiène d'identité sur tous les workers** : activer par défaut l'extinction à 0 jeton (`auto_cancel_when_idle`) sur les surveillances `watch` de missions ou de graphes sans surveillance de chemins, annuler immédiatement tout réveil `bridget_wake` lié dès que toutes ses tâches ou graphes surveillés livrent leur résultat terminal ou sont acquittés, et étendre `purge_stale_identity_files` aux `DelegatedPidMarker` ainsi qu'à la boucle d'entretien périodique de chaque `remote_worker`.
3. **Préservation du cache de prompt Claude au repos et pools mémoire inter-postes** : déclencher au plus une fois après un vrai tour utilisateur un compactage préventif (`/compact`) sur une session Claude persistante inactive entre 210 s et 270 s (avant l'expiration à 300 s du cache Anthropic) lorsque le contexte dépasse le seuil configuré (48 000 jetons d'entrée par défaut), et ajouter dans `routing_policy` des plafonds de missions simultanées par machine (`max_concurrent_missions`) ainsi que des pools nommés inter-postes (`concurrency_pools` avec concurrence maximale et mémoire disponible minimale) protégeant notamment `poste-a`.
4. **Cycle de vie unifié à 3 états et bascule de modèle/compte paginée dans Bridget Desktop** : unifier chaque conversation dans `Actif`, `En veille` (`2 h`, `Ce soir`, `Demain 8 h`, `Lundi 8 h`, `Date libre`, coupant notifications « À traiter » et lecture vocale automatique sauf question bloquante, autorisation ou échec qui lèvent immédiatement la veille) et `Archivé` (appelant `bridget agents sleep <UUID>` pour geler l'agent à 0 jeton côté serveur avec bandeau `Annuler` de 5 s, et `bridget agents wake <UUID>` uniquement sur réactivation explicite de l’utilisateur), tout en équipant `recentContext` et le sélecteur de modèle/compte d'une pagination bornée par message et par tranche de texte (`maxCharsPerItem`, `textOffset`, `messageOffset`).

### Ce que cela apporte
- Réduction visée de 80 % des octets JSON du catalogue. Le nombre de jetons facturés varie selon le moteur et le cache.
- Suppression des tours LLM redondants déclenchés par un `bridget_wake` résiduel juste après un `native-result-*`.
- Protection déterministe de la mémoire vive sur les serveurs contraints (`poste-a`) grâce aux pools nommés appuyés sur `HostResourceSnapshotV1`.
- L’archivage rend visible la confirmation du gel ou sa limite. Un autre fil actif sur le même agent empêche de le suspendre.

### Vocabulaire utile
- **Découverte différée (`bridget_tool_schema`)** : publication initiale d'un catalogue court d'outils fréquents avec possibilité pour l'agent de consulter le schéma détaillé d'un outil spécialisé uniquement quand il en a besoin.
- **Mise en veille (`Snooze`)** : mise à l'écart temporaire d'un fil actif qui continue de travailler en silence mais ne sollicite l’utilisateur qu'en cas de blocage, décision requise ou échec.
- **Gel serveur (`bridget agents sleep`)** : passage de l'agent à l'état dormant dans le démon Bridget ; toute nouvelle sollicitation externe est refusée à 0 jeton jusqu'au réveil explicite par l’utilisateur.

## Dépendances et exclusions
- **Dépendances** : Lot 1 (`specs/346-temps-reel-rayonx-retention`, Bridget Desktop `1.4.65` sur `main` `a87f0244`), contrat des agents dormants (`docs/agents-dormants.md`), télémétrie hôte (`crates/bridget-daemon/src/host_resources.rs`).
- **Exclusions explicites** : zéro investissement dans le pont T3 (`archive.mjs` / `t3code_agent_tracking.rs`) ; ne jamais réveiller un agent gelé sans action humaine explicite ; ne jamais affaiblir les validateurs natifs d'arguments MCP.

## User Stories et exigences vérifiables

### US1 (P1) : Schémas MCP compacts par défaut et recherche d'outils `bridget_tool_schema`
- **FR-001** : En mode compact (`BRIDGET_MCP_COMPACT_SCHEMAS=standard`, activé automatiquement par `wrapper.rs` sur les sessions gérées hors `BRIDGET_MCP_FULL_SCHEMAS=1` ou `BRIDGET_MCP_COMPACT_SCHEMAS=0`), `tools/list` de `bridget mcp` retourne le catalogue compact incluant `bridget_tool_schema` (au moins 80 % de réduction du JSON par rapport au catalogue complet, sans perdre les noms, les propriétés ou les annotations), tandis que `bridget mcp` invoqué nu hors session gérée conserve la compatibilité ascendante complète.
- **FR-002** : `bridget_tool_schema` s’exécute localement sans appel au moteur ni au démon, accepte `query` (recherche insensible à la casse dans le nom et la description), `names` (1 à 8 noms exacts) et `include_schema` (booléen), et restitue les schémas canoniques aplatis et descriptions complètes. Tous les outils canoniques restent appelables via `tools/call`.

### US2 (P1) : Extinction automatique des réveils `bridget_wake` et purge d'identité sur les workers
- **FR-003** : Toute surveillance `bridget_wake` avec `watch` ciblant `task_ids` ou `graph_ids` (sans surveillance de `paths`) active `auto_cancel_when_idle = true` par défaut sauf mention explicite `false`. Dès l'acquittement explicite `bridget_task_ack` couvrant toutes les tâches surveillées (ou l'évaluation `auto_cancel_when_idle` à 0 jeton après remise terminale des tâches ou graphes surveillés), la programmation est annulée à 0 jeton sans déclencher de réveil LLM résiduel.
- **FR-004** : `purge_stale_identity_files` traite à la fois `AgentPidMarker` et `DelegatedPidMarker` (protégeant le parent vivant et retirant les marqueurs de PID disparus) et s'exécute périodiquement dans la boucle d'entretien de `remote_worker` sur tous les hôtes de la flotte.

### US3 (P1) : Compaction préventive Claude au repos et pools nommés mémoire/concurrence
- **FR-005** : Sur une session `claude_stream_json` persistante au repos (aucun tour actif, aucune question/permission en attente), lorsque le dernier tour utilisateur a observé un contexte >= seuil (`48 000` jetons par défaut, réglable via `BRIDGET_CLAUDE_IDLE_COMPACT_TOKENS`, `0` pour désactiver) et que l'inactivité atteint la fenêtre pré-expiration du cache (`210 s..270 s`), le transport émet au plus une commande `/compact` par tour utilisateur et journalise l'opération sans réveiller de parent.
- **FR-006** : `RoutingPolicy` supporte `max_concurrent_missions` par machine et `concurrency_pools` nommés (`max_concurrent`, `min_available_memory_percent`, `machines`). Le scoreur et l'admission `native_delegation` marquent saturée toute machine dépassant son plafond ou dont le pool/mémoire vive (`available_memory_percent` de `HostResourceSnapshotV1`) est sous le seuil, basculent automatiquement en mode flotte ou rendent un refus explicite en français si la machine est imposée.

### US4 (P1) : Cycle de vie unifié à 3 états (`Actif`, `En veille`, `Archivé = gel serveur`) dans Bridget Desktop
- **FR-007** : Un fil possède 3 états clairs : `Actif`, `En veille` (`snoozed_until > now` avec choix `2 h`, `Ce soir`, `Demain 8 h`, `Lundi 8 h`, `Date libre`) et `Archivé` (`archived = 1`).
- **FR-008** : Les fils en veille sont regroupés dans une section repliable `En veille (N)` de la colonne de gauche ; leurs retours autonomes ne déclenchent ni entrée « À traiter » ni lecture vocale automatique `voiceFollow`, mais une demande de décision (`phase = 'decision'`), question humaine ou échec (`failed` / `refused`) lève immédiatement `snoozed_until` à `0`.
- **FR-009** : Archiver un fil dans Bridget Desktop invoque `bridget agents sleep <UUID> --local-only --json` (lorsque l'agent dédié possède une adresse UUID Bridget et aucun autre fil actif non archivé) et affiche un bandeau `Annuler` pendant 5 secondes. Désarchiver (ou cliquer sur `Annuler`) invoque `bridget agents wake <UUID> --local-only --json`. Aucun réveil automatique ne réactive un agent archivé.

### US5 (P2) : Bascule de modèle ou de compte avec transfert de contexte borné et paginé
- **FR-010** : `recentContext` et la commande `api.context` acceptent `limit` (1..24), `maxCharsPerItem` (200..6000, défaut 1800), `totalBudget` (500..12000, défaut 10000), `messageOffset` (>= 0) et `textOffset` (>= 0) afin de ne jamais laisser un seul message géant écraser les échanges précédents et de permettre la lecture par tranches dans le dialogue de passation ou de changement de moteur/compte.

## Arbitrage sur la taille du catalogue

Les premières estimations de 12 et 14 Kio supposaient de masquer des outils dans la liste. En mode standard, certains clients ne peuvent plus appeler une commande si elle disparaît de cette liste. Le contrôle porte donc sur la réduction relative et sur la conservation de chaque signature utile. Le test après intégration du changement de lecture des fils mesure 22 219 octets pour 42 outils contre 133 014 octets dans le catalogue complet. Le format réduit réservé au transport qui limite la taille de chaque outil garde son propre plafond. Ces chiffres ne mesurent ni la facturation ni la durée d’un tour.

## Critères de réussite mesurables
- **SC-001** : La charge JSON de `tools/list` par défaut diminue d'au moins **80 %** par rapport au catalogue complet tout en permettant la découverte de 100 % des outils via `bridget_tool_schema`.
- **SC-002** : **0** réveil `bridget_wake` fantôme après remise de `native-result` ou `bridget_task_ack` sur une mission surveillée.
- **SC-003** : Un serveur dont `available_memory_percent` tombe sous `min_available_memory_percent` d'un pool nommé reçoit **0** nouvelle mission de ce pool.
- **SC-004** : Archiver un fil dans Bridget Desktop passe l'agent Bridget correspondant à `dormant: true` (vérifié par test) et la veille bloque la lecture vocale automatique jusqu'à échéance ou blocage/échec, avec `0 FAIL, 0 WARN` à `audit_ecran.py`.
