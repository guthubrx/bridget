# Audit de réutilisation de l'existant 343
## Décision
PASS
## Synthèse
Étendre le journal et le lecteur. Aucune table ni dépendance.
## Réutilisations correctement identifiées
main/history.mjs:104 et :174 stockage et lecture. main/archive.mjs:416 pièces. main/service.mjs:268 lecture. renderer/conversation.mjs:300 réponse. renderer/prose.mjs:273 tableaux. renderer/lightbox.mjs:63 galerie. renderer/ui.mjs:171 dialogues.
## Existant potentiellement pertinent non mentionné
renderer/narration.mjs et renderer/selection.mjs pour écouter et citer.
## Duplications évidentes
Aucune.
## Mémoires et règles applicables
Constitution, AGENTS, grammaire-ui, recherches 06 à 08. Ne jamais modifier les messages.
## Specs livrées applicables
339, 340 et 342.
## Journal de recherche
rg htmlRender, html_render, srcdoc, resultLibrary, visualResult, shownImages, stepDetail, table, download, csv dans apps/bridget-desktop. Le détail ne dispose pas d’un index des publications.
## Arbitrages
Créer la lecture dédiée à la publication, car stepDetail expose le journal paginé brut et non le fichier. Créer renderer/results.mjs pour isoler le contenu non fiable, la galerie ne traite que les images. Tests spécifiques à cette frontière.
## Gate avant tasks
- [x] Recherche par nom et usage, contrats, tests et droits examinés.
- [x] Aucun doublon ni arbitrage.
