# Spec 325 : Poste Couts, Jetons et Limites dans Energie & Routage

- **Feature ID** : `325-poste-couts-jetons-limites`
- **Chantier Kairn** : `BR-C8-USAGE-COUTS-JETONS` (`spec325-lot1-agregation-usage-sqlite`, `spec325-lot2-console-couts-jetons-svg`, `spec325-lot3-qualif-flotte-et-preuves`)
- **Branche** : `main`
- **Date** : 2026-12-06
- **Statut** : Implementee (contre-revue validee, en cours de deploiement flotte 441)

## 1. Objectif et perimetre
Enrichir l'espace **Energie & Routage** de la console web Bridget (`?view=energy`) avec une bascule en 3 onglets **`Couts | Jetons | Limites`** et 4 fenetres **`24 h | 7 j | 30 j | 90 j`**, alimentee par les donnees reelles de toute la flotte dans `bridget.db` (`usage_samples` + jointure `native_delegations` + `convergence_metrics_raw`) et les prix d'abonnements deja configures dans Bridget.

### Ce qui s'affiche dans les 3 onglets
1. **`Limites`** : vue existante (jauges 5 h / 7 j / 30 j, trajectoires et arbitre Zero gachis) preservee integralement.
2. **`Couts`** et **`Jetons`** :
   - **Barre de pilotage** : filtres `Machine` (`Toutes` + machines presentes) et `Fournisseur` (`Tous` + fournisseurs presents), fenetre `24 h | 7 j | 30 j | 90 j`, bascule `Couts | Jetons | Limites`.
   - **Bloc Synthese (gauche) + Graphique journalier SVG (droite)** : grand total sur la periode (montant estime API en `$` ou volume de jetons traites), nombre de missions/sessions, liste des fournisseurs avec part `%`, sessions et valeur ; a droite, courbe journaliere multi-fournisseurs SVG avec infobulle au survol.
   - **Bandeau `Totaux`** : `Jetons traites`, `Entree en cache`, `Entree hors cache`, `Sortie`, `Economie de cache` (`$`), et `Multiplicateur d'abonnement` (valeur API consommee vs cout mensuel pro-rata des abonnements configures dans Bridget).
   - **Barres de repartition horizontales** : `Par type` (`Entree`, `Lecture cache`, `Ecriture cache`, `Sortie`) et `Par vitesse` (`Standard`, `Fast / Priority` avec surcout isole, masquee si aucun appel rapide).
   - **Tableau `Detail`** avec bascule **`Modele | Jour | Projet | Lot Kairn`** (barre proportionnelle, cout ou `Tarif inconnu` explicite pour les modeles sans grille publique comme GLM, part `%`, volume de jetons). L'onglet `Lot Kairn` ne s'affiche que si Kairn est configure ou si des lots existent.

## 2. Contraintes et criteres d'acceptation
- **Zero dependance externe** (SVG natif, Rust/SQLite existant), **CSP stricte** (zero `style="..."` inline dans le nouveau code), themes clair et sombre.
- **Exactitude comptable** : la somme des lignes du tableau `Detail` (`Modele`, `Jour`, `Projet`) est strictement egale au grand total affiche en haut (verifiee par test unitaire Rust).
- **Honnetete tarifaire** : mention explicite « Estimation API », et `Tarif inconnu` (non compte a `$0` trompeur) pour `glm-*` / `gclaude`.
- **Performance** : `< 150 ms` sur 90 jours de `bridget.db` (buckets pre-agreges ~250 lignes).
- **Grammaire UI** : `audit_ecran.py` 0 FAIL sur la vue + inspection des 4 bandes zoomees.
