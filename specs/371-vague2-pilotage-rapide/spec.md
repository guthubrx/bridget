# Spec 371 : Vague 2 (Vitesse de pilotage sur 600+ agents)

## Objectif

Réduire la latence cognitive de pilotage au quotidien lorsque des centaines d'agents travaillent en parallèle sur plusieurs postes, en combinant navigation clavier instantanée, recherche locale dans le fil, rappel d'espaces de travail et triage rapide des demandes en attente.

## Changements livrés

1. **Palette universelle `Cmd+K` / `Ctrl+K` (`renderer/command-palette.mjs`)** :
   - Recherche instantanée sans accents parmi les vues enregistrées, agents locaux et distants, projets et actions rapides.
   - Navigation complète au clavier (`Flèches`, `Entrée`, `Échap`) avec restauration du focus.
2. **Recherche instantanée dans le fil `Cmd+F` / `Ctrl+F` (`renderer/thread-find.mjs`)** :
   - Barre flottante dédiée dans `.chat` avec compteur d'occurrences (`1 / N`), surlignage DOM propre (`mark.tfHit`), navigation `Entrée` / `Maj+Entrée` et nettoyage intégral du DOM à la fermeture (`Échap`).
   - N'intercepte pas `Cmd+F` dans le terminal ni dans une modale ouverte.
3. **Vues d'espace de travail enregistrées (`main/service.mjs`, `renderer/mosaic.mjs`, `renderer/command-palette.mjs`)** :
   - Sauvegarde et rappel en un clic de la mosaïque ouverte et du filtre projet courant, persistés dans `prefs.savedViews` (jusqu'à 24 vues).
4. **Mode « Triage rapide » dans `À traiter` (`renderer/activity.mjs`)** :
   - Barre compacte affichant `1 / N à traiter`, navigation clavier `J` / `K` (ou flèches) et ouverture directe par `Entrée`.
