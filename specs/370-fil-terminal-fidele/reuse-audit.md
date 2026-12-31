# Audit de réutilisation du fil fidèle

## Decision

Statut: PASS

Date: 2026-12-31

Feature dir: specs/370-fil-terminal-fidele

Le plan prolonge les lecteurs de Bridget. Aucune seconde chaîne de transfert, table d’historique ou dépendance graphique.

## Synthese

| Mesure | Nombre |
|---|---:|
| Besoins examinés et réutilisations prévues | 8 |
| Doublons proposés | 0 |
| Spécifications connexes | 4 |

## Reutilisations correctement identifiees

Références dans apps/bridget-desktop, révision 55bd3c03 sauf mention.

| Besoin | Existant et preuve | Décision |
|---|---|---|
| Séquence du terminal | main/contact-history.mjs:46 et :116, main/bridge.mjs:1012 | Garder les validations et le curseur. |
| Titre et catégories | main/terminal-title.mjs:9, main/terminal-activity.mjs:1 | Garder seulement les titres publics exacts et les états sûrs. |
| Dépliage et suivi | renderer/contact-history.mjs:22 et :50, renderer/story.mjs:81 | Mutualiser la lecture, conserver les détails ouverts par vue. |
| Détail paginé | main/history.mjs:198, main/service.mjs:565, renderer/history.mjs:241 | Distinguer étape du Bureau et référence de terminal. |
| Pièces | main/server.mjs:612, main/workspace.mjs:410, main/web.mjs:327 | Fermer le repli lourd dès la source. |
| Affichage des images | renderer/conversation.mjs:140 et :199, renderer/lightbox.mjs:30 | Conserver le chargement proche et la visionneuse. |
| Sous-agents et tuiles | main/service.mjs:745, renderer/tiles.mjs:118, main/anchors.mjs | Garder les identités attestées et le cycle des tuiles. |
| Transport et conservation | main/ws-transport.mjs:7, main/sync-delta.mjs:33, main/retention.mjs:482 dans f87575fa | Conserver le canal, la synchronisation et le traitement des expirations. |

## Existant potentiellement pertinent non mentionne

Le lecteur d’historique connaît les images d’un même tour. La proximité temporelle seule ne permet pas de constituer un avant/après. La preuve du lien fait partie du contrat.

## Duplications evidentes

Aucune. Une lecture séparée de tout le journal par tuile ou un second cache persistant de pièces ferait doublon et est exclu.

## Memoires et regles applicables

Consignes du dépôt, constitution et standards synchronisés. Tests ciblés, preuves visuelles hors Git, PR par Iris, aucune activation pour une modification purement documentaire.

## Specs livrees applicables

366, 367 et 368 intégrées. 369 examinée sur la PR 199 ouverte au relevé, à contrôler de nouveau sur la révision retenue.

## Journal de recherche

Recherche par nom et usage dans main, renderer, scripts et test. Termes étudiés avec rg dans ces dossiers et les lots voisins, notamment contactHistory, terminalActivity, publishedSteps, subagents, pieceThumb, pieceBinary, compactEvents, stepDetail, deltaFrom, prunedSteps. Comparaison des changements et exécution des témoins consignées dans research.md.

## Arbitrages

Réutiliser le flux partagé et vérifier qu’il annonce les changements du terminal avant de supprimer la lecture de repli. Aucun élargissement de la visibilité des journaux bruts.

## Gate avant tasks

- [x] Aucune duplication evidente non arbitree
- [x] Chaque item extrait du plan a une ligne d'audit
- [x] Les regles projet applicables ont ete lues
- [x] Les specs existantes proches ont ete verifiees
- [x] Le plan.md a ete refactore ou les divergences sont justifiees
