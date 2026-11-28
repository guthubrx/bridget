# Feature Specification: Console UI « Activité & Graphes » (observabilité en direct et pilotage des missions)

**Feature Branch**: `main` (branche unique, décision utilisateur du 10 novembre 2026)  
**Created**: 2026-11-28  
**Status**: Validated (Phase 0 & choix utilisateur confirmés le 2026-11-28)  
**Spec ID**: `319-console-ui-activite-graphes`  
**Dépendances**: Specs 310 (`bridget ui` console locale), 313/314 (graphes DAG & convergence), 315 (métriques durables & coûts), 316 (paliers, budgets & tableau noir), 317 (escalade Best-of-N & Map-Reduce), 318 (métriques par build & logos moteurs).

---

## Contexte et demande d'origine (Phase 0, conservée intégralement)

### Demande initiale de l'utilisateur
> « Ok, avant de faire les compilations et tout ça, j'aimerais qu'on échange sur la visualisation des graphes ou des tâches qui sont données à bridget. Comment est-ce qu'on pourrait permettre de suivre les différentes tâches et les différents enchaînements, tu sais, ce qu'on a fait des graphes avec des possibilités de loop, etc. J'aimerais bien suivre un peu en direct la progression, je peux pas voir les commandes passées, mais tu vois, je veux que les éléments du graphe ou les tâches qui sont faites apparaissent, que peut-être j'ai une liste des tâches ou une liste des requêtes faites à bridget, est-ce que c'est dans un graphe ou pas, et pouvoir cliquer, voir une jauge de progression si c'est possible pour une tâche, pour un graphe pouvoir voir le graphe et voir où on en est dans le graphe, quelle branche on a pris, est-ce qu'il y a eu des loops, des répétitions qui sont prévues et on en est à combien, c'est quoi les conditions de sortie ? Enfin, tu vois, tu m'avais fait hier un petit film pour que je comprenne et bah c'est un peu ça que je voudrais, mais entre guillemets en temps plus ou moins réel. »

### Choix utilisateur confirmés avant spécification
1. **Niveau de détail dans l'inspecteur** : synthèse propre par défaut (titres, étapes, états, conditions de sortie, codes de sortie du contrôle `gate`, tokens et coût indicatif, logos moteurs), avec un panneau repliable explicite sur clic (« Voir consigne / résultat / tableau noir ») donnant accès au détail complet sans saturer l'écran.
2. **Pilotage depuis la console web** : intégrer des actions **Annuler** (annuler un graphe entier ou une tâche unitaire en cours) protégées par une modale de confirmation explicite, en réutilisant les chemins d'annulation sûrs du daemon (sans relance silencieuse ni suppression de workspace).
3. **Surface cible** : **`bridget ui` uniquement pour le moment** (avec contrat daemon propre et réutilisable plus tard par l'interface mobile).

### Reformulation ambitieuse validée
Ajouter dans la console locale `bridget ui` une vue temps réel **« Activité & Graphes »** offrant :
- un **flux unifié** de toutes les missions confiées à Bridget (distinguant clairement **Graphe DAG** vs **Tâche unitaire**, filtrable par état, type et moteur) ;
- un **graphe SVG interactif en direct** calculé automatiquement à partir de l'état durable réel (`NativeGraphRecord`) montrant les branches prises ou écartées (`when`: `all_succeeded`, `any_failed` Plan B, `on_outcome`), les boucles de convergence (`k/max`, phase courante, contrôle déterministe `gate`, escalade de palier ou `Best-of-N`), les lots Map-Reduce (`k/N` éléments) et le budget consommé ;
- des **jauges de progression strictement factuelles** (jamais de pourcentage artificiel pour un tour LLM unitaire : bande de phases honnête + durée écoulée) ;
- un **inspecteur latéral cliquable** expliquant les conditions d'entrée/sortie prévues et constatées, l'historique itération par itération, les métriques tokens/coût indicatif, les extraits repliables et le bouton **Annuler** avec confirmation ;
- un **mode Replay / Timeline** chronologique permettant de rejouer l'exécution réelle étape par étape sur la base des horodatages enregistrés, avec rafraîchissement léger en direct (0 jeton LLM, pause automatique lorsque l'onglet est caché ou inactif).

---

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Vue unifiée des graphes et tâches unitaires avec filtres et jauges factuelles (Priority: P1)

En tant qu'utilisateur ouvrant `bridget ui`, je veux voir dans un nouvel onglet **« Activité & Graphes »** toutes les missions récentes et en cours de Bridget, en distinguant immédiatement les **Graphes** des **Tâches unitaires**, avec leur moteur (logo SVG), leur statut, leur durée et une jauge de progression honnête.

**Why this priority**: Point d'entrée indispensable pour savoir ce que Bridget fait à tout instant sans fouiller les logs ni consommer de jetons LLM.

**Independent Test**: Ouvrir l'onglet « Activité & Graphes » avec un jeu de données contenant au moins 1 graphe en cours, 1 graphe terminé avec branche Plan B, et 2 tâches unitaires (1 en cours, 1 terminée). Vérifier que chaque entrée affiche le bon badge (`Graphe` vs `Unitaire`), que les filtres (`Tout`, `En cours`, `Graphes`, `Unitaires`, `Échecs`) filtrent correctement et qu'aucune tâche interne d'un graphe n'apparaît en doublon au premier niveau comme tâche unitaire.

**Acceptance Scenarios**:
1. **Given** un graphe actif de 4 étapes (2 terminées, 1 en cours, 1 en attente) et 1 tâche unitaire active, **When** j'ouvre « Activité & Graphes », **Then** la liste affiche 2 lignes de premier niveau (le graphe avec jauge factuelle `2/4 étapes`, et la tâche unitaire avec sa phase active + chronomètre écoulé, sans faux pourcentage), et le badge du menu latéral indique `2` missions actives.
2. **Given** des tâches créées par les étapes d'un graphe (liées dans `native_delegation_graph_tasks`), **When** la liste unifiée est chargée, **Then** ces sous-tâches sont rattachées à leur graphe parent et n'apparaissent jamais comme tâches unitaires orphelines.
3. **Given** le filtre `En cours` activé, **When** un graphe passe à l'état `completed` ou `cancelled`, **Then** le compteur d'actifs se met à jour automatiquement au prochain rafraîchissement.

---

### User Story 2 - Graphe SVG interactif en direct : branches, boucles de convergence, Map-Reduce et conditions de sortie (Priority: P1)

En tant qu'utilisateur cliquant sur un graphe dans la liste, je veux voir son schéma DAG interactif en direct, comprendre instantanément où en est l'exécution, quelles branches conditionnelles (`when`) ont été prises ou écartées, l'avancement des boucles de convergence (`k/max`, contrôle `gate`, escalade/Best-of-N) et des lots Map-Reduce (`k/N`).

**Why this priority**: Cœur de la demande utilisateur (« voir le graphe, où on en est, quelle branche on a pris, les loops, on en est à combien, c'est quoi les conditions de sortie »).

**Independent Test**: Charger un graphe combinant un nœud racine, une étape de convergence à 2 itérations (avec 1 échec de `gate` puis approbation), une branche Plan B `any_failed` non déclenchée (`skipped_condition_not_met`) et une étape Map-Reduce `2/3`. Vérifier le rendu SVG (colonnes topologiques, arêtes typées, styles actif/pris/écarté, badge `it. 2/3` et `gate 0`, barre `2/3`).

**Acceptance Scenarios**:
1. **Given** un graphe avec dépendance `A -> B (all_succeeded)` et `A -> C (any_failed)` où `A` a réussi, **When** j'affiche le graphe, **Then** l'arête `A -> B` est mise en évidence comme branche prise et le nœud `C` ainsi que l'arête `A -> C` apparaissent en style écarté (`skipped_condition_not_met`) avec l'étiquette `any_failed`.
2. **Given** une étape de convergence active à l'itération 2 sur 3, phase `verifying`, **When** j'affiche le graphe, **Then** le nœud porte un anneau/badge de boucle `2/3`, indique la phase courante (`Vérification`), le résultat du dernier contrôle `gate` (`exit 0` ou `exit N`), et l'indicateur d'escalade ou `Best-of-N` si déclenché.
3. **Given** une étape Map-Reduce avec 5 éléments dont 3 terminés et 1 en cours, **When** j'affiche le graphe, **Then** le nœud affiche une jauge factuelle `3/5 éléments` (`60%`) et la concurrence configurée.

---

### User Story 3 - Inspecteur latéral cliquable (synthèse + détail repliable + conditions de sortie) (Priority: P1)

En tant qu'utilisateur cliquant sur un nœud du graphe (ou sur une tâche unitaire), je veux consulter dans un panneau latéral clair toutes ses métadonnées factuelles : moteur (logo), modèle, machine, palier, conditions d'entrée et de sortie configurées vs cause réelle de sortie, historique de chaque itération de convergence, éléments Map, tokens/coût indicatif, ainsi qu'un bloc repliable pour lire la consigne, le résultat ou le tableau noir.

**Why this priority**: Répond directement au besoin de compréhension fine (« c'est quoi les conditions de sortie ? ») tout en gardant l'écran principal lisible (choix #1 confirmé).

**Independent Test**: Cliquer sur un nœud de convergence puis sur une tâche unitaire. Vérifier la présence des champs de synthèse, le bloc explicite « Conditions de sortie » (ex. `verdict=approve`, `max_iterations=3`, `stop_on_stagnation=true`, résultat réel `approved`), l'historique par itération, et que la consigne / le résultat / le tableau noir restent repliés par défaut puis s'ouvrent sur clic.

**Acceptance Scenarios**:
1. **Given** une étape de convergence terminée par `stagnated`, **When** je clique sur ce nœud, **Then** l'inspecteur affiche à la fois les conditions prévues (`approve`, plafond `max_iterations`, `stop_on_stagnation`, escalade éventuelle) et la cause constatée (`Stagnation détectée`, itérations économisées, historique des verdicts et codes `gate`).
2. **Given** une tâche unitaire sélectionnée, **When** je consulte l'inspecteur, **Then** je vois la bande de phases factuelles (`Admise -> En cours -> Terminée/Échec/Annulée`), la durée, la machine, le moteur + modèle, les tokens/coût indicatif si disponibles, et les blocs repliables `Consigne` et `Résultat / Erreur`.
3. **Given** un graphe contenant des clés dans son tableau noir (`blackboard`), **When** j'ouvre la section repliable « Tableau noir » au niveau du graphe, **Then** chaque clé affiche sa valeur JSON tronquée proprement, l'étape auteure et l'horodatage.

---

### User Story 4 - Pilotage sûr depuis la console : annulation confirmée d'un graphe ou d'une tâche (Priority: P2)

En tant qu'utilisateur pilotant Bridget depuis `bridget ui`, je veux pouvoir annuler un graphe actif ou une tâche unitaire active via un bouton « Annuler » assorti d'une confirmation explicite, sans risque de déclenchement accidentel ni contournement de la sécurité daemon.

**Why this priority**: Demandé explicitement par l'utilisateur (choix #2 confirmé).

**Independent Test**: Cliquer sur « Annuler le graphe » sur un graphe actif -> vérifier l'ouverture de la modale de confirmation mentionnant l'identifiant, le titre et le nombre d'étapes actives -> confirmer -> vérifier l'appel `POST /api/activity/cancel`, la transition vers `cancelled` dans le daemon et le retour visuel dans la console. Répéter pour une tâche unitaire. Vérifier qu'un appel non authentifié ou sans en-tête CSRF échoue en `401`/`403`.

**Acceptance Scenarios**:
1. **Given** un graphe en état `running`, **When** je clique sur « Annuler le graphe » puis je confirme dans la modale, **Then** le daemon annule toutes les étapes actives et en attente du graphe via le chemin natif d'annulation, et la console affiche immédiatement l'état mis à jour.
2. **Given** une tâche unitaire en état `working` ou `admitted`, **When** je clique sur « Annuler la tâche » puis je confirme, **Then** la console invoque `WrapperToDaemon::DelegationCancel` (chemin humain existant) et affiche la confirmation.
3. **Given** un graphe ou une tâche déjà terminal (`completed`, `failed`, `cancelled`), **When** je l'inspecte, **Then** le bouton d'annulation est masqué ou désactivé.

---

### User Story 5 - Mode Replay / Timeline chronologique et rafraîchissement direct économe (Priority: P2)

En tant qu'utilisateur analysant un graphe en cours ou terminé, je veux pouvoir rejouer chronologiquement ses transitions réelles (démarrage d'étapes, itérations de convergence, contrôles `gate`, escalades, écritures tableau noir, fin) à l'aide d'une barre de lecture (Lecture/Pause + curseur d'événements), et bénéficier d'un suivi quasi temps réel à 0 jeton LLM qui se met automatiquement en pause quand l'onglet est caché.

**Why this priority**: Répond au souhait de retrouver la lisibilité du « petit film » pédagogique appliqué aux vraies exécutions Bridget, sans surcharge CPU/réseau.

**Independent Test**: Sur un graphe terminé de 3 étapes avec 2 itérations de convergence, activer le mode Timeline, déplacer le curseur à l'événement `t=1` puis `t=final` : vérifier que l'état affiché des nœuds, arêtes et compteurs de boucle correspond exactement à l'instant sélectionné, puis revenir en mode « En direct ». Vérifier également que le flux SSE/polling s'interrompt quand `document.hidden === true` ou que l'utilisateur change d'onglet.

**Acceptance Scenarios**:
1. **Given** un graphe possédant plusieurs horodatages enregistrés (`created_at`, `started_at`, `iterations[].started_at/finished_at`, `map.items[].started_at/finished_at`, `blackboard[].updated_at`, `finished_at`), **When** j'active le mode Replay et déplace le curseur ou lance la lecture, **Then** le bandeau indique « Chronologie reconstituée », les éléments non datés individuellement (ex. candidats `Best-of-N`) sont marqués comme tels, et le graphe SVG reflète l'état reconstitué à chaque jalon chronologique avec ordre déterministe à la seconde égale.
2. **Given** l'onglet « Activité & Graphes » ouvert sur un graphe en cours, **When** son état évolue dans le daemon, **Then** la console détecte le changement via `GET /api/activity/watermark` léger (toutes les 2 s, 0 jeton LLM, 0 SQL JSON) et met à jour la liste et le détail en moins de 3 secondes.
3. **Given** le navigateur passé en arrière-plan (`visibilitychange`) ou basculé sur un autre onglet (`Comptes`, `Quotas`), **When** je quitte la vue « Activité & Graphes », **Then** le timer de rafraîchissement léger s'arrête proprement sans fuite de requêtes ni timers orphelins.

---

### Edge Cases
- **Aucun graphe ni tâche dans la base** : afficher un état vide pédagogique clair (expliquant les graphes DAG et délégations unitaires) sans erreur HTTP.
- **Daemon maître indisponible, socket inaccessible ou maître d'une version antérieure** : retourner une erreur structurée explicite (`daemon_unavailable` ou `unsupported`) avec action recommandée (`bridget status`), sans bloquer les autres onglets de `bridget ui`.
- **Graphe ancien sans horodatages d'itérations détaillés** : le mode Replay dégrade proprement en s'appuyant sur `created_at`, `started_at`, `finished_at` et `updated_at` sans planter.
- **Graphe dense (jusqu'à 16 étapes, limite max Bridget)** : mise en page topologique automatique lisible avec défilement horizontal/zoom contrôlé (`viewBox` adapté) sans chevauchement de nœuds.
- **Injection XSS dans titres, consignes, erreurs, sorties `gate` ou clés tableau noir (y compris dans la modale de confirmation d'annulation)** : tout texte distant est strictement échappé via `esc()` avant injection HTML/SVG ; aucun HTML brut non échappé n'est jamais rendu.
- **Séparation des privilèges** : les nouvelles requêtes daemon de lecture globale et d'annulation humaine de graphe sont strictement réservées au canal de contrôle local (`require_local_control_principal` : `ConnectionRole::Client` + `control_client_actor` + `!conn_names` + `ControlStateV1`), ne sont JAMAIS exposées comme outils MCP aux agents, et sont refusées à toute connexion d'agent enregistrée (`human_principal_required`). Les extraits de consigne/résultat (bornés à 4000 car.) et le tableau noir dans `ActivityDetail` sont exposés volontairement au principal humain dans sa console locale (choix utilisateur #1).
- **Annulation d'une sous-tâche appartenant à un graphe ou d'un graphe déjà terminal** : annuler via `kind=task` une tâche appartenant à un graphe est refusé (`409 task_in_graph`) avec orientation vers l'annulation du graphe parent (évitant toute relance Plan B involontaire) ; annuler un graphe déjà terminal est refusé (`409 graph_not_active`).

---

## Requirements *(mandatory)*

### Functional Requirements
- **FR-001 (Projection daemon unifiée)** : Le daemon maître doit fournir une lecture humaine authentifiée (`ActivityList`) renvoyant en une requête bornée (défaut 40, max 100) la liste unifiée des graphes (`native_delegation_graphs`) et des tâches unitaires (`native_delegations` hors tâches liées dans `native_delegation_graph_tasks`), triées par activité (actifs en tête, puis `updated_at DESC`), filtrables par `state`, `kind`, `engine`, `project`, avec compteurs globaux (`active_graphs`, `active_tasks`, `total_active`).
- **FR-002 (Détail complet d'un graphe ou d'une tâche)** : Le daemon maître doit fournir une lecture humaine authentifiée (`ActivityDetail`) pour un `graph_id` ou un `task_id`, retournant l'état détaillé complet : étapes, dépendances, conditions `when`/`when_outcomes`, `model_tier`, configuration et état de convergence (`iterations`, `gate`, `escalation`, `Best-of-N`, `outcome`), état Map-Reduce (`items`, `worker_slots`), budget (`budget`, `budget_usage`), tableau noir (`blackboard`), tokens et coût API indicatif agrégés depuis `execution_usage_totals` + `estimate_tokens_cost_usd` (quand disponibles), et liste chronologique d'événements `timeline` calculée à partir des horodatages réels.
- **FR-003 (Annulation humaine sûre)** : La console doit permettre d'annuler un graphe actif via une requête humaine dédiée (`ActivityGraphCancel` réutilisant la logique d'annulation de `native_graphs::handle_cancel`) et d'annuler une tâche unitaire active en réutilisant directement `WrapperToDaemon::DelegationCancel { version: 1, task_id, request_id }`. Toute annulation UI exige une confirmation explicite par modale.
- **FR-004 (Routes HTTP authentifiées dans `bridget ui`)** : Le serveur `console_ui` doit exposer, derrière `check_private_auth` (cookie de session + en-tête `X-Bridget-Token` sur toutes les requêtes + vérification `Host`/`Origin` loopback) :
  - `GET /api/activity` (liste unifiée + compteurs + `watermark`),
  - `GET /api/activity/watermark` (sonde O(1) en mémoire renvoyant uniquement `watermark` + compteurs actifs),
  - `GET /api/activity/detail?kind=graph|task&id=<id>` (détail complet + `timeline` reconstituée + tokens/coût),
  - `POST /api/activity/cancel` (annulation confirmée `kind=graph|task`, `id`),
  - `GET /assets/views/activity.js` (vue ES module statique).
- **FR-005 (Navigation et intégration console)** : Ajouter un onglet **« Activité & Graphes »** (`data-view="activity"`, support `?view=activity` dans l'URL) dans la barre latérale de `bridget ui`, avec pastille du nombre de missions actives et prise en charge complète des thèmes Clair/Sombre existants (`styles.css`).
- **FR-006 (Graphe SVG interactif sans dépendance externe)** : Rendre le DAG en SVG natif (zéro bibliothèque tierce) : calcul des colonnes par profondeur topologique O(V+E), courbes de Bézier orientées avec étiquettes `when`, distinction visuelle nette entre nœuds/arêtes actifs, réussis, échoués, annulés, en attente et écartés (`skipped_condition_not_met`), affichage compact des boucles de convergence (`k/max`, phase, `gate`, escalade/Best-of-N), barres Map `k/N` et logos moteurs via `vendorLogoSvg` (`logos.js`).
- **FR-007 (Jauges de progression strictement factuelles)** :
  - Pour un graphe : ratio `étapes terminales / étapes totales` (en distinguant terminées / écartées / actives) + jauge budgétaire (`total_rounds_used / max_total_rounds`, `frontier_rounds_used / max_frontier_rounds`) si configuré.
  - Pour une étape de convergence : `itération courante / plafond courant` + indicateur de phase.
  - Pour une étape Map-Reduce : `éléments terminés / éléments totaux`.
  - Pour une tâche unitaire LLM : JAMAIS de pourcentage inventé ; afficher une bande de phases factuelles (`Admise` -> `En cours` -> `Terminée` / `Échec` / `Annulée`) et la durée écoulée.
- **FR-008 (Inspecteur latéral synthèse + détail repliable)** : Au clic sur un nœud ou une tâche, afficher la synthèse (statut, moteur + logo, modèle, machine, palier, durée, conditions d'entrée/sortie configurées et constatées, historique des itérations, grille Map, tokens/coût indicatif) et des sections `<details>` fermées par défaut pour la consigne, le résultat/erreur complet et le tableau noir.
- **FR-009 (Mode Replay / Timeline)** : Proposer dans la vue graphe une barre de contrôle `En direct` / `Replay` (boutons Précédent, Lecture/Pause, Suivant, curseur chronologique, libellé de l'événement courant) reconstituant l'état visuel du DAG à chaque jalon enregistré.
- **FR-010 (Zéro gaspillage et résilience)** : La vue consomme **0 jeton LLM**, met en pause le flux SSE et tout timer quand l'onglet navigateur est masqué (`document.hidden`) ou que l'utilisateur consulte un autre onglet, et se reconnecte automatiquement au retour.

### Non-Functional Requirements
- **NFR-001 (Performance & complexité)** : Requêtes SQLite bornées (`LIMIT <= 100`), sans N+1 (jointure SQL unique `LEFT JOIN native_delegation_graph_tasks` et agrégation tokens groupée par lot d'IDs), mise en page SVG en O(V+E) pour `V <= 16`.
- **NFR-002 (Sécurité)** : Respect strict du modèle d'authentification `console_ui` (`127.0.0.1` loopback, cookie HttpOnly SameSite=Strict, token client CSRF sur `POST`), échappement systématique de tout champ texte/JSON, contrôle strict `require_local_control_principal` côté daemon (aucun élargissement de droits aux agents).
- **NFR-003 (Compatibilité & zéro migration risquée)** : Aucune modification destructive du schéma SQLite ; rétrocompatibilité ascendante du protocole `NativeDelegationRequest` (nouvelles variantes serde additives uniquement).
- **NFR-004 (Sobriété & budget UI)** : Zéro dépendance npm/CDN externe. Mise à jour explicite et proportionnée du test de budget de lignes UI `spec310_ui_line_budget_respected` (incluant `VIEW_ACTIVITY_JS`) pour refléter le passage de 4 à 5 onglets (plafond cible `<= 3800` lignes au total pour 5 onglets dont le graphe SVG interactif et la timeline).

### Key Entities
- **ActivitySummaryItem** : Résumé d'une entrée de premier niveau (graphe ou tâche unitaire) pour la liste unifiée (`kind`, `id`, `title`, `state`, `is_active`, `owner`, `project`, `engines`, `model`, `machine_id`, `created_at`, `updated_at`, `finished_at`, `progress` factuel, `features`). Les tokens/coût détaillés sont chargés uniquement dans `ActivityDetail` pour éviter tout N+1 sur la liste.
- **GraphActivityDetail** : Projection complète d'un `NativeGraphRecord` enrichie des métadonnées d'exécution des tâches liées (moteur, modèle, machine, tokens/coût via `sum_task_usage_tokens` groupé + `estimate_tokens_cost_usd`, consigne/résultat bornés) et de sa `timeline` chronologique reconstituée.
- **TaskActivityDetail** : Projection complète d'une `Task` unitaire (phase factuelle, durée, moteur, modèle, machine, posture, tokens/coût, consigne et résultat/erreur bornés, lien éventuel `graph_link`).
- **TimelineEvent** : Événement chronologique reconstitué (`seq`, `ts`, `kind`, `step_id`, `iteration`, `state`, `label`, `estimated`) dérivé déterministiquement des horodatages durables avec ordre de départage stable à la seconde égale.

---

## Success Criteria *(mandatory)*

- **SC-001**: `bridget ui` ouvre l'onglet « Activité & Graphes » en `< 300 ms` sur une base contenant des graphes et tâches réels de `cartae`, sans erreur console JS ni violation XSS (y compris titre contenant `<script>` dans la modale d'annulation).
- **SC-002**: Les graphes DAG (branches `all_succeeded`/`any_failed`/`on_outcome`, boucles de convergence avec `gate`/escalade/`Best-of-N`, Map-Reduce et tableau noir) sont rendus en SVG interactif cohérent avec les données SQLite réelles, avec un mode Replay « Chronologie reconstituée » fonctionnel.
- **SC-003**: 0 tâche appartenant à un graphe n'apparaît en doublon comme tâche unitaire ; 0 faux pourcentage n'est affiché pour une tâche unitaire LLM.
- **SC-004**: L'annulation d'un graphe ou d'une tâche depuis la console passe par une confirmation explicite, réussit pour le contrôle local du principal humain, refuse les graphes déjà terminaux (`409 graph_not_active`), refuse l'annulation directe d'une sous-tâche de graphe (`409 task_in_graph`), et est refusée à toute requête HTTP non authentifiée/sans jeton CSRF ainsi qu'à toute connexion d'agent enregistrée (`human_principal_required`, non exposée en MCP).
- **SC-005**: L'onglet consomme 0 jeton LLM et interrompt toute requête de rafraîchissement dès que la page est masquée (`document.hidden`) ou qu'un autre onglet est sélectionné.
- **SC-006**: Tous les tests ciblés Rust (`bridget-daemon`) et vérifications syntaxiques JS (`node --check`) passent à 100 %, et la livraison est activée sur la flotte (`cartae`, `ksstore`, `monordinateur`) avec vérification live de `/api/activity`.
