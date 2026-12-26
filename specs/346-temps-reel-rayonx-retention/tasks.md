# Tâches : Lot 1 - Moteur temps réel, rendu ciblé, Rayon X et rétention (`346-temps-reel-rayonx-retention`)

**Entrées** : `spec.md`, `plan.md`, `research.md`, `data-model.md`, `contracts/lot1-realtime-rayonx-retention.md`, `reuse-audit.md`  
**Branche** : `br-346-temps-reel-rayonx` | **Lots Kairn** : `BR-346-TEMPS-REEL-RAYONX`, `BR-DESKTOP-HISTORIQUE-TAILLE`

## Phase 1 : Setup et contrats de parité Mac / Navigateur

- [X] T001 Déclarer l'option `retentionDays` (`1 | 7 | 30`, défaut `7`) et exposer symétriquement les commandes `diagnostics` et `storageMaintenance` dans `apps/bridget-desktop/main/service.mjs`, `apps/bridget-desktop/main/network.mjs` et `apps/bridget-desktop/preload.cjs` (vérifiable par `node --test test/network.test.mjs`).

## Phase 2 : Fondations stockage SQLite, traceur et moteur de rétention

- [X] T002 Configurer `PRAGMA temp_store=MEMORY`, `PRAGMA cache_size=-32768`, `PRAGMA journal_size_limit=67108864` (et `PRAGMA auto_vacuum=INCREMENTAL` sur base vierge tout en préservant `PRAGMA synchronous=FULL` et `wal_autocheckpoint=1000` requis par `checkpoint.mjs`) dans `apps/bridget-desktop/main/store.mjs` (vérifiable par `node --test test/store.test.mjs test/sync.test.mjs`).
- [X] T003 [P] Créer le traceur local structuré sans contenu privé (anneau mémoire borné à 500 opérations, validation des noms de commandes, agrégation des sondages `changes`, jalons par mission `emitted/accepted/firstChunk/finished`, écriture rotative `traces.jsonl` <= 4 Mio en droits `0o600`) dans `apps/bridget-desktop/main/tracer.mjs`.
- [X] T004 [P] Créer le moteur de rétention transactionnel par curseur de clé primaire `steps.id` (`steps`/`outputs` > 4 Kio hors `note`/`assistant_message`/`html_render`/délégations remplacés par témoin compact déclenchant `replace_output`, compactage `events='[]'` des `jobs` délégués terminés hors délai sans retrait de ligne, marqueurs typés orphelins `~/.cache/bridget-core/agent-names` et `agent-pids` dont le PID n'existe plus, `incremental_vacuum` borné) dans `apps/bridget-desktop/main/retention.mjs`, et afficher un message français clair pour les étapes expirées dans `apps/bridget-desktop/main/history.mjs`.

## Phase 3 : User Story 1 - Suivi en temps réel navigateur, mobile et inter-postes (Priorité : P1)

**Objectif** : Recevoir en < 150 ms les morceaux de réponse, changements de mission et confirmations dans le navigateur, sur mobile et depuis un poste associé, sans sondage rapide permanent.  
**Test indépendant** : Connexion SSE authentifiée sur `GET /bureau/events`, réception directe d'un `chunk` et d'un événement de pair associé, coupure immédiate sur révocation d'appareil.

- [X] T005 [US1] Écrire les tests d'authentification, de diffusion SSE, de révocation immédiate et de relais inter-postes dans `apps/bridget-desktop/test/realtime-rayonx-retention.test.mjs`.
- [X] T006 [US1] Ajouter dans `apps/bridget-desktop/main/peers.mjs` un `https.Agent` keep-alive dédié par pair pour les lectures idempotentes (`read === true`, `agent: false` conservé sur les écritures) et le flux mTLS à la demande `GET /bureau/1/events` ouvert uniquement tant que `refCount > 0`.
- [X] T007 [US1] Étendre `apps/bridget-desktop/main/server.mjs` et `apps/bridget-desktop/main/web.mjs` pour fournir `subscribeEvents(listener, stationId)`, exposer `GET /bureau/events` (`text/event-stream`, `X-Accel-Buffering: no`, battement 20 s, plafond tampon 4 Mio, révocation instantanée) et réduire la cadence active d'`inspect()` à 1 500 ms lorsqu'une mission est en vol (16 000 ms au repos).
- [X] T008 [US1] Implémenter `EventSource('./events')` avec reconnexion exponentielle dans `apps/bridget-desktop/renderer/client.mjs` (`web.listen`) et adapter `apps/bridget-desktop/renderer/app.mjs` ainsi que `apps/bridget-desktop/renderer/receipts.mjs` pour traiter les événements du poste observé et espacer `poll()` à 15 s tant que le flux direct est actif.

## Phase 4 : User Story 2 - Fluidité DOM, cache de messages et navigation incrémentale (Priorité : P1)

**Objectif** : Éliminer les relectures inutiles du fil ouvert et les recalculs/reconstructions DOM sur les messages et lignes de navigation inchangés.  
**Test indépendant** : Sur un fil de 250 messages, un événement d'un autre agent ne relit pas `api.thread`, et un nouveau message ne recalcule pas la mise en forme des 249 messages existants.

- [X] T009 [US2] Découpler les événements d'arborescence et les événements de conversation dans `apps/bridget-desktop/renderer/app.mjs` (éviter `api.thread` quand `e.thread` cible un autre fil et maintenir un descripteur de vue `s.panes` prêt pour le multi-tuiles).
- [X] T010 [P] [US2] Mémoïser le rendu Markdown `prose()` dans un cache LRU borné dans `apps/bridget-desktop/renderer/prose.mjs` et activer `content-visibility: auto; contain-intrinsic-size: auto 132px;` sur les messages hors fin de fil et hors lecture vocale active dans `apps/bridget-desktop/renderer/desktop.css`.
- [X] T011 [P] [US2] Utiliser `updateRows` (`apps/bridget-desktop/renderer/feed.mjs`) pour réconcilier par clés les blocs de la colonne latérale dans `apps/bridget-desktop/renderer/navigation.mjs` sans détruire les nœuds inchangés.

## Phase 5 : User Story 3 - Rétention réglable et entretien du stockage (Priorité : P1)

**Objectif** : Permettre de régler la conservation (`24 heures`, `7 jours` par défaut, `30 jours`), préserver 100 % des conversations et purger automatiquement les traces brutes lourdes et caches d'agents morts.  
**Test indépendant** : Vérification automatisée qu'aucun message humain ou assistant n'est altéré tandis que 100 % des blobs > 4 Kio expirés, `jobs` délégués terminés anciens et fichiers `agent-names`/`agent-pids` orphelins sont nettoyés.

- [X] T012 [US3] Ajouter dans `apps/bridget-desktop/test/realtime-rayonx-retention.test.mjs` les tests de rétention SQLite, de préservation à 100 % des conversations, de protection des PID vivants et de restitution d'une étape expirée.
- [X] T013 [US3] Brancher la commande `storageMaintenance` (`status` / `run`) et l'ordonnancement périodique non bloquant de `main/retention.mjs` dans `apps/bridget-desktop/main/service.mjs` et `apps/bridget-desktop/main/server.mjs`.
- [X] T014 [US3] Ajouter dans `apps/bridget-desktop/renderer/settings.mjs` (section `Exécution`) le sélecteur `Ménage automatique des sous-agents terminés` (`24 heures`, `7 jours (recommandé)`, `30 jours`), l'état lisible de la base/espace récupérable et le bouton `Nettoyer maintenant`.

## Phase 6 : User Story 4 - Diagnostic « Rayon X » par travail et par poste (Priorité : P2)

**Objectif** : Afficher en langage clair la décomposition des délais d'une mission et des appels récents du poste.  
**Test indépendant** : Exécuter une mission, interroger `diagnostics({ key })` et vérifier la présence de `ttftMs`, `totalMs`, la rotation du fichier `traces.jsonl` et le rendu humain dans le reçu.

- [X] T015 [US4] Ajouter dans `apps/bridget-desktop/test/realtime-rayonx-retention.test.mjs` les tests unitaires de `main/tracer.mjs` (jalons `ttftMs`/`totalMs`, rotation 2 Mio, absence de fuite de contenu).
- [X] T016 [US4] Instrumenter `rpc`, les appels inter-postes et le cycle des missions (`emitted`, `accepted`, premier `chunk`, `finished`) dans `apps/bridget-desktop/main/server.mjs`, `apps/bridget-desktop/main/service.mjs` et `apps/bridget-desktop/main/actions.mjs`.
- [X] T017 [US4] Afficher la section dépliable « Rayon X : délais et étapes » dans `apps/bridget-desktop/renderer/receipts.mjs` et la synthèse de réactivité du poste dans `apps/bridget-desktop/renderer/settings.mjs` (`À propos`).

## Phase 7 : Finitions, audit grammatical d'écran et mesures avant/après

- [X] T018 Valider `npm run lint`, `npm test`, le parcours navigateur Playwright headless avec `/Users/moi/.agents/skills/grammaire-ui/scripts/audit_ecran.py` (`0 FAIL, 0 WARN`) et consigner les mesures avant/après dans `specs/346-temps-reel-rayonx-retention/implementation.md`.

## Dépendances et parallélisme

- Phase 1 (`T001`) -> Phase 2 (`T002`, `T003` [P], `T004` [P]).
- `US1` (`T005`..`T008`), `US2` (`T009`, `T010` [P], `T011` [P]), `US3` (`T012`..`T014`) et `US4` (`T015`..`T017`) peuvent progresser dès la Phase 2 terminée.
- Phase 7 (`T018`) valide l'ensemble intégré avant revue finale, audit V15 et `iris livrer`.
