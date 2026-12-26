# Audit de réutilisation de l'existant - Lot 1 (`346-temps-reel-rayonx-retention`)

## Decision

Statut: PASS
Date: 2026-12-26
Feature dir: `/Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/br-346-temps-reel-rayonx/specs/346-temps-reel-rayonx-retention`

Conclusion courte: L'audit de `apps/bridget-desktop` sur `main` (`v1.4.63`) a identifié 8 briques existantes directement réutilisées (dont `renderer/feed.mjs:updateRows`, le déclencheur SQLite `replace_output` dans `main/history.mjs:69` et le worker de recopie WAL `main/checkpoint.mjs:21`). Deux hypothèses initiales ont été corrigées dans `plan.md` avant génération des tâches afin de préserver les invariants prouvés de `checkpoint.mjs` (`PRAGMA synchronous=FULL`) et de `connection.mjs` (`agent: false` sur les écritures). Aucune duplication évidente ne subsiste.

## Synthese

| Metrique | Valeur |
|---|---:|
| Items extraits du plan | 12 |
| Items audites | 12 |
| Reutilisations deja prevues | 8 |
| Existants potentiellement pertinents | 2 |
| Duplications evidentes | 0 |
| Regles/memoires applicables | 6 |
| Specs existantes applicables | 3 |

## Reutilisations correctement identifiees

| Item du plan | Existant reutilise | Preuve | Commentaire |
|---|---|---|---|
| Authentification du flux SSE `GET /bureau/events` | `Devices.lookup` + `devices.onRevoke` + gardes SSO | `apps/bridget-desktop/main/web.mjs:58,71,128` | Même contrôle de cookie `__Secure-BridgetBureau` et révocation immédiate |
| Bus local d'événements du Bureau | `streams` et `emit(data)` NDJSON | `apps/bridget-desktop/main/server.mjs:50,64,316` | Étendu en registre d'abonnés partagé entre socket local et SSE web |
| Transport chiffré inter-postes | `connectPeers` mTLS TLSv1.3 par empreinte `fingerprint256` | `apps/bridget-desktop/main/peers.mjs:81-189` | Ajout d'un `https.Agent` keep-alive sur lectures seules et de `GET /bureau/1/events` |
| Réconciliation DOM sans reconstruction complète | `updateFeed` et `updateRows` | `apps/bridget-desktop/renderer/feed.mjs:8,21` | Déjà utilisé dans `conversation.mjs:434` et `history.mjs:281` ; étendu à `navigation.mjs` |
| Libération automatique des blobs SQLite d'étapes | Déclencheurs `remove_output` et `replace_output` | `apps/bridget-desktop/main/history.mjs:66-71` | Remplacer `steps.detail` par un témoin compact supprime automatiquement le blob dans `outputs` |
| Liste blanche des commandes navigateur/mobile | `remote` Set et `methods` IPC | `apps/bridget-desktop/main/network.mjs:9` et `preload.cjs:2` | `diagnostics` et `storageMaintenance` déclarés symétriquement |
| Attente de confirmation distante | `settle(prompt)` et événement `confirmed` | `apps/bridget-desktop/renderer/receipts.mjs:51,58` | Dès que SSE est actif dans le navigateur, `confirmed` résout la modale sans boucle 500 ms |
| Maquette du réglage de rétention | Sélecteur `retentionDays` (`1`, `7`, `30`) | `maquette-barre-gauche-et-projets.html:1650-1657` | Libellés et options repris à l'identique (`24 heures`, `7 jours (recommandé)`, `30 jours`) |

## Existant potentiellement pertinent non mentionne

| Item du plan | Existant proche | Preuve | Decision attendue |
|---|---|---|---|
| Réglage `PRAGMA synchronous` et `wal_autocheckpoint` | Worker de recopie WAL `followJournal` | `apps/bridget-desktop/main/checkpoint.mjs:14,31` et `test/sync.test.mjs:455` | Intégré dans `plan.md` : conserver `synchronous=FULL` et `wal_autocheckpoint=1000`, accélérer via `cache_size=-32768`, `temp_store=MEMORY` et `journal_size_limit=64 Mio` |
| Keep-alive sur appels réseau | Connexion neuve intentionnelle sur écritures | `apps/bridget-desktop/main/connection.mjs:23` et `peers.mjs:121,153` | Intégré dans `plan.md` : réserver `https.Agent({ keepAlive: true })` aux lectures idempotentes (`read === true`) et au flux `/bureau/1/events` |

## Duplications evidentes

| Item propose | Doublon existant | Preuve | Action requise |
|---|---|---|---|
| *(Aucune)* | - | - | - |

## Memoires et regles applicables

| Source | Regle | Impact sur le plan |
|---|---|---|
| `AGENTS.md` | Intégration sur `main` par PR GitHub + déploiement complet | Branche `br-346-temps-reel-rayonx` gérée via `iris commencer` / `iris livrer` |
| `AGENTS.md` / `1.4.41` | Parité totale fenêtre Mac et navigateur/téléphone | Toute commande de `preload.cjs` non locale est ajoutée à `main/network.mjs` |
| `~/.speckit/constitution.md` (Art. XVIII-XX) | Minimalisme, complexité $O(1)$ amortie, 0 dépendance inutile | Zéro paquet npm ajouté ; index partiels SQLite sur `steps(time)` et `jobs` délégués |
| `~/.speckit/constitution.md` (Art. XXII) | Mesurer avant/après toute optimisation | Tests de performance et de non-régression mesurés dans la suite |
| Kairn `BR-DESKTOP-HISTORIQUE-TAILLE` | Zéro perte de messages, pièces, reçus actifs et liens | `main/retention.mjs` ne touche jamais `messages`, `threads`, `files`, `spoken_briefs`, `silenio_*` |
| Skill `grammaire-ui` | Vocabulaire 100 % humain + contrôle `audit_ecran.py` | Vues Rayon X et Rétention vérifiées par `audit_ecran.py` (`0 FAIL, 0 WARN`) |

## Specs livrees applicables

| Spec | Pattern deja etabli | Impact |
|---|---|---|
| `specs/340-durees-acces` | Gestion des sessions navigateur et expiration dans `Devices` (`web.mjs`) | Réutilisé tel quel pour authentifier et couper `GET /bureau/events` |
| `specs/343-resultats-visuels` | Réconciliation incrémentale des flux par `renderer/feed.mjs` | Réutilisé pour la colonne latérale et complété par le cache de rendu `display(m)` |
| `specs/344-navigation-unifiee` | Consultation multi-postes en lecture via `peerTree` (`client.mjs`, `navigation.mjs`) | Complété par l'abonnement SSE au poste sélectionné |

## Journal de recherche

| Requete | Portee | Resultat |
|---|---|---|
| `rg -n "tracer\|diagnostics\|traces\.jsonl\|Rayon X"` | `apps/bridget-desktop` | Aucun traceur local ni commande `diagnostics` existants -> `CREER` `main/tracer.mjs` |
| `rg -n "retention\|storageMaintenance\|auto_vacuum\|synchronous"` | `apps/bridget-desktop` | Aucun module de rétention ; `checkpoint.mjs:14` et `sync.test.mjs:455` découverts et respectés -> `CREER` `main/retention.mjs` |
| `rg -n "EventSource\|text/event-stream\|/events"` | `apps/bridget-desktop` | `/events` existe uniquement sur socket Unix (`server.mjs:316`, `connection.mjs:63`), absent de `web.mjs` et `client.mjs` -> `REUTILISER` et étendre |
| `rg -n "updateRows\|updateFeed\|content-visibility"` | `apps/bridget-desktop` | `feed.mjs:8,21` existe déjà, `content-visibility` absent -> `REUTILISER` `updateRows` et ajouter la règle CSS |

## Arbitrages

| Sujet | Decision | Justification | Date |
|---|---|---|---|
| `main/tracer.mjs` | creer nouveau | Aucun module de traçage local de latence RPC/missions n'existe dans `apps/bridget-desktop` (~160 lignes autonomes, 0 dépendance) | 2026-12-26 |
| `main/retention.mjs` | creer nouveau | Sépare clairement la politique de purge (`steps`/`outputs`, `jobs`, caches `agent-names`/`agent-pids`) du noyau `Store` tout en réutilisant le trigger `replace_output` | 2026-12-26 |
| `PRAGMA synchronous` | reutiliser `checkpoint.mjs` | Conserver `FULL` pour respecter l'invariant du worker `followJournal` et `test/sync.test.mjs:455`, accélérer par `cache_size=-32768` et `temp_store=MEMORY` | 2026-12-26 |

## Gate avant tasks

- [x] Aucune duplication evidente non arbitree
- [x] Chaque item extrait du plan a une ligne d'audit
- [x] Les regles projet applicables ont ete lues
- [x] Les specs existantes proches ont ete verifiees
- [x] Le plan.md a ete refactore ou les divergences sont justifiees
