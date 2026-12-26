# Plan d'implémentation : Lot 1 - Moteur temps réel, rendu ciblé, Rayon X et rétention (`346-temps-reel-rayonx-retention`)

**Branche** : `br-346-temps-reel-rayonx` | **Date** : 2026-12-26 | **Spécification** : [spec.md](file:///Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-346-temps-reel-rayonx/specs/346-temps-reel-rayonx-retention/spec.md)  
**Lots Kairn servis** : `BR-346-TEMPS-REEL-RAYONX` et `BR-DESKTOP-HISTORIQUE-TAILLE` (parent `BR-C10-BUREAU`)

## Résumé technique

Accélérer Bridget Desktop sur Mac, navigateur web et mobile sans ajouter aucune dépendance externe :
1. **Flux temps réel SSE bout en bout** : exposer `GET /bureau/events` dans `main/web.mjs` (authentifié SSO + cookie d'appareil associé, révoqué instantanément), relayer à la demande `GET /bureau/1/events` et mutualiser les connexions mTLS de lecture (`https.Agent` keep-alive dédié aux lectures idempotentes, en conservant `agent: false` sur les écritures) dans `main/peers.mjs`, et brancher `EventSource` avec reconnexion automatique dans `renderer/client.mjs`, ce qui met en sommeil le sondage `700 ms / 2500 ms` de `renderer/app.mjs` tant que le flux est actif et accélère le suivi des missions actives dans `main/server.mjs`.
2. **Mises à jour DOM chirurgicales et préparation multi-tuiles** : découpler dans `renderer/app.mjs` les rafraîchissements d'arborescence (`refreshTree`) de la relecture du fil ouvert (`reloadThread`), mémoïser le rendu Markdown par message dans `renderer/conversation.mjs`, activer `content-visibility: auto` dans `renderer/desktop.css` pour les longs fils, et utiliser la réconciliation par clés `updateRows` de `renderer/feed.mjs` dans `renderer/navigation.mjs`.
3. **Observabilité « Rayon X »** : instrumenter les commandes, les accès pairs et les jalons de mission (`emitted -> accepted -> firstChunk -> finished`) dans `main/tracer.mjs` (anneau mémoire borné + fichier rotatif privé `traces.jsonl` <= 4 Mio sans contenu privé), exposé via `diagnostics` dans `renderer/receipts.mjs` et `renderer/settings.mjs`.
4. **Cure SQLite et rétention automatique alignée** : conserver `PRAGMA synchronous=FULL` et `wal_autocheckpoint=1000` requis par le worker `main/checkpoint.mjs` tout en portant le cache de pages à 32 Mio (`cache_size=-32768`, `temp_store=MEMORY`, `journal_size_limit=64 Mio`) dans `main/store.mjs`, et créer `main/retention.mjs` (réglable sur `1`, `7` par défaut ou `30` jours dans `Paramètres > Exécution`), qui balaye par curseur de clé primaire `steps.id` (sans index bloquant au démarrage sur 4,7 millions d'étapes) les sorties brutes `outputs` expirées (> 4 Kio, hors `note`/`assistant_message`, `html_render` et preuves de délégation) pour les remplacer par un témoin explicite (déclenchant `replace_output`), vide le journal `events` des `jobs` délégués terminés hors délai sans supprimer leurs lignes, nettoie les marqueurs typés de processus disparus dans `~/.cache/bridget-core/agent-names` et `agent-pids`, et exécute un compactage incrémental non bloquant.

## Contexte technique

- **Langage / Moteur** : JavaScript ES Modules sur Node.js >= 24 (`node:sqlite` `DatabaseSync`, `node:http`, `node:https`), Electron 44.12.2, navigateur standard sans framework lourd.
- **Dépendances externes ajoutées** : **0** (strict respect de l'Article XIX).
- **Stockage** : SQLite local `desktop.db` en mode WAL + fichiers rotatifs privés `traces.jsonl` (`0o600`).
- **Tests et qualité** : `oxlint --deny-warnings`, `node --test test/*.test.mjs`, Playwright headless + `/Users/moi/.agents/skills/grammaire-ui/scripts/audit_ecran.py`.
- **Cibles de déploiement** : `cartae`, `macbook-m1` et `monordinateur` après fusion de la PR sur `main`.

## Contrôle de Constitution (Gates pré et post-design)

- **I. Langue & clarté** : PASS (français clair, zéro tiret cadratin/demi-cadratin, aucun identifiant brut ni JSON à l'écran).
- **IV & XXII. Mesure et optimisation** : PASS (mesures avant/après sur latence d'événement web, requêtes de sondage, coût CPU de re-rendu sur 250 messages et durée/gain de rétention).
- **XVI & XVII. Worktree, PR et ménage** : PASS (worktree dédié `.worktrees/br-346-temps-reel-rayonx` créé par `iris commencer`, livraison par PR sur `main`, ménage complet en Phase 9).
- **XVIII. Complexité algorithmique** : PASS (passage de $O(N)$ `prose()` par événement de conversation à $O(1)$ amorti grâce au cache LRU borné ; balayage par curseur de clé primaire `steps.id` évitant tout index ou scan complet bloquant sur 18,6 Gio).
- **XIX & XX. Minimalisme et responsabilité future** : PASS (0 dépendance npm ajoutée ; réutilisation directe de `feed.mjs:updateRows`, du trigger `replace_output` de `history.mjs`, des gardes d'authentification `Devices` de `web.mjs` et des certificats mTLS de `peers.mjs` ; deux petits modules autonomes `main/tracer.mjs` et `main/retention.mjs` facilement testables et supprimables).
- **XXIII. Oxlint** : PASS (`npm run lint` existant avec `--deny-warnings`).

## Réutilisation de l'existant et structure des fichiers

### Existants réutilisés et étendus
- `apps/bridget-desktop/main/web.mjs` : réutilisation de `Devices.lookup` et `devices.onRevoke` pour sécuriser `GET /bureau/events`.
- `apps/bridget-desktop/main/server.mjs` : extension de `emit()` en bus d'abonnés (`subscribeEvents`), accélération adaptative d'`inspect()` (1,5 s actif / 16 s repos) et branchement de `tracer` + `retention`.
- `apps/bridget-desktop/main/peers.mjs` : ajout d'un `https.Agent` keep-alive par pair mTLS et du flux à la demande `GET /bureau/1/events`.
- `apps/bridget-desktop/main/store.mjs` & `main/history.mjs` : réglages mémoire/WAL (`synchronous=FULL` préservé, `cache_size=-32768`, `temp_store=MEMORY`, `journal_size_limit=64 Mio`, `auto_vacuum=INCREMENTAL` sur base neuve), réutilisation du trigger `replace_output` et affichage lisible des étapes expirées dans `History.detail()`.
- `apps/bridget-desktop/main/service.mjs`, `main/network.mjs`, `preload.cjs` : ajout symétrique de `diagnostics` et `storageMaintenance` + `prefs.retentionDays`.
- `apps/bridget-desktop/renderer/client.mjs` & `renderer/app.mjs` : `EventSource` avec reconnexion dans `web.listen`, mise en veille du polling rapide quand le flux est actif, et découplage `reloadThread` / `refreshTree`.
- `apps/bridget-desktop/renderer/feed.mjs`, `renderer/conversation.mjs`, `renderer/navigation.mjs`, `renderer/desktop.css` : réutilisation de `updateRows` pour la barre latérale, cache de rendu par message et `content-visibility: auto`.
- `apps/bridget-desktop/renderer/receipts.mjs` & `renderer/settings.mjs` : section dépliable « Rayon X » dans les reçus, sélecteur de rétention (`24 h` / `7 jours` / `30 jours`) + action « Nettoyer maintenant » dans `Paramètres > Exécution`, et résumé de diagnostics dans `À propos`.

### Nouveaux fichiers créés (2 modules serveur + 1 fichier de tests dédiés)
- `apps/bridget-desktop/main/tracer.mjs` : anneau mémoire borné + écriture rotative `traces.jsonl` + agrégation des jalons Rayon X par mission.
- `apps/bridget-desktop/main/retention.mjs` : purge transactionnelle par lots courts (`steps`/`outputs` > 4 Kio, `jobs` délégués terminés, caches `agent-names`/`agent-pids`) et compactage incrémental.
- `apps/bridget-desktop/test/realtime-rayonx-retention.test.mjs` : tests automatisés couvrant SSE web + révocation, relais mTLS inter-postes, Rayon X, rétention/préservation à 100 % des messages et parité des commandes.
