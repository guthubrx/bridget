# Grammaire et sémiologie UI : Bridget Console

Hérite du socle universel `/Users/moi/.agents/skills/grammaire-ui/references/socle-universel.md`.
Ce fichier ne répète aucune règle universelle : il définit uniquement les choix spécifiques à la console Web Bridget (`crates/bridget-daemon/assets/console/`).

Paramètres mécaniques lus par `audit_ecran.py` : `docs/grammaire-ui.json`.

## 1. Sémiologie spécifique du projet

- **Palette et thèmes supportés** : clair et sombre (`html[data-theme="light" | "dark"]`), jetons CSS dans `crates/bridget-daemon/assets/console/styles.css`.
- **Conformité sécurité (zéro style inline sur les nouvelles vues)** : les composants de `Paramètres`, les pastilles d'identité de projet/machine et l'Observateur 24 h utilisent exclusivement des classes CSS dédiées (`.swatch-gray` .. `.swatch-rose`, `.proj-badge-*`, `.tier-pill-s|a|b|c`) sans attribut `style="..."`.
- **18 teintes d'identité visuelle (projets, machines, accent console)** :
  `gray`, `red`, `orange`, `amber`, `yellow`, `lime`, `green`, `emerald`, `teal`, `cyan`, `sky`, `blue`, `indigo`, `violet`, `purple`, `fuchsia`, `pink`, `rose`.
  Chaque teinte définit un couple lisible en thème clair et en thème sombre (fond doux, bordure, point vif).
- **Référentiel d'icônes projet et machine (12 pictogrammes SVG fermés)** :
  `cube` (3D / Parix), `book` (audit / Revue), `bridge` (orchestration / Bridget), `compass` (pilotage / Roadmap-Kairn), `terminal` (CLI / scripts), `cpu` (serveur calcul), `laptop` (portable), `shield` (sécurité / gardes), `layers` (données / index), `globe` (web / publication), `sparkles` (IA / recherche), `folder` (projet générique).
- **4 classes de modèles** :
  - `S` : élite / frontière complexe (`--accent` / violet profond),
  - `A` : polyvalent quotidien (bleu / `--lag`), avec badge ambre `Nouveau · À classer` si `unclassified == true`,
  - `B` : abondant / parallèle (émeraude / `--ok`),
  - `C` : rapide / économique (neutre / `--muted`).
- **Indicateurs d'héritage en cascade (`Usine -> Global -> Projet`)** :
  - `Hérité` : badge discret neutre indiquant que la valeur vient du niveau supérieur (`instance` ou `default`).
  - `Personnalisé` : badge actif accompagné du bouton `↺` (`Réinitialiser à la valeur globale`).

## 2. Grammaire spécifique du projet

- **Budget de barres et hauteurs** :
  - Nombre maximal de barres hautes : `2` (`#mainTopbar` + barre de portée optionnelle `Global (Instance) / Projet` dans `Paramètres`).
  - Hauteur maximale des boutons dans l'espace de travail : `36 px` (boutons `.btn` standards `30-34 px`, `.btn.sm` `28 px`).
  - Rail principal gauche (`#mainSidebar`) + sous-rail interne dans `Paramètres` (`.settings-rail`) :
    1. `Apparence & Projets`
    2. `Classes & Modèles`
    3. `Quotas & Cache`
    4. `Gardes & Git`
    5. `Flotte & Kairn`
    6. `Introspection 24 h`
- **Règle d'unicité de l'action primaire** :
  - Au plus **1 bouton primaire** (`.btn.primary`) et au plus **1 bouton `Enregistrer`** visible simultanément dans la sous-rubrique active de `Paramètres`.
  - Zéro compteur `0` ou `(0)` affiché au repos sur un onglet ou bouton lorsqu'il n'y a aucune alerte active (masquer la pastille `.nav-count` quand la valeur vaut `0`).
- **Composants mutualisés obligatoires** :

| Besoin | Composant mutualisé | Interdit |
|---|---|---|
| Identité projet ou machine | `renderEntityBadge(kind, id, identityMap)` (`views/project_identity.js`) | Texte brut ou couleur hexadécimale codée en dur dans une vue |
| Rubrique de paramètres | `.settings-layout` + `.settings-rail` + `.settings-pane` | Empilement vertical de 7 formulaires avec 5 boutons `Enregistrer` simultanés |
| Sélecteur de portée cascade | `.scope-bar` (`Global` vs sélecteur de projet + compteur de clés surchargées) | Édition silencieuse sans savoir si l'on modifie le global ou un projet |
| Proposition Observateur 24 h | `.introspect-card` (preuve chiffrée + aperçu diff + `Appliquer` / `Ignorer` / `Ne plus proposer`) | Application silencieuse sans preuve ni aperçu de la clé modifiée |

## 3. Vocabulaire métier et table de placement

- **Termes bannis à l'écran** : `undefined`, `NaN`, `[object Object]`, `null`, clés JSON brutes non formatées, UUID internes complets comme libellé principal sans nom humain.
- **Où placer chaque action** :

| Besoin métier | Emplacement exact | Regroupement autorisé |
|---|---|---|
| Changer thème / langue / couleur & icône des projets | `Paramètres -> Apparence & Projets` | Bascule segmentée thème/langue + grille de projets/machines |
| Classer un modèle découvert en `S / A / B / C` ou ordonner une classe | `Paramètres -> Classes & Modèles` | Sélecteur de classe par ligne + flèches d'ordre |
| Régler la politique quota (4 niveaux) et l'affinité cache (5 min) | `Paramètres -> Quotas & Cache` | Formulaire scopé `Global / Projet` avec 1 seul `Enregistrer` |
| Régler les 6 gardes pré-revue, `exclude_paths` et l'atterrissage Git | `Paramètres -> Gardes & Git` | Formulaire scopé `Global / Projet` avec 1 seul `Enregistrer` |
| Mises à jour flotte, automanaged, disque, Kairn, politique registre | `Paramètres -> Flotte & Kairn` | Sous-onglets ou panneaux accordéon avec 1 seule action primaire |
| Examiner, appliquer ou bannir une suggestion quotidienne | `Paramètres -> Introspection 24 h` | Cartes à 3 actions (`Appliquer`, `Ignorer`, `Ne plus proposer`) + réglage du petit modèle |
