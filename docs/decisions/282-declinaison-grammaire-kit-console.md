# 282 - Déclinaison `@guthubrx/grammaire-kit` (`v0.1.1`) et CSP stricte de la console Bridget

Date : 7 décembre 2026
Statut : Adopté

## Contexte

La console web embarquée de Bridget (`crates/bridget-daemon/assets/console/` et `crates/bridget-daemon/src/console_ui.rs`) est servie par un binaire Rust autonome sans étape de compilation JavaScript (`include_str!`). Pour aligner la sémiologie d'interface, le vocabulaire métier et la sécurité d'exécution sur le moteur inter-projets `@guthubrx/grammaire-kit` (`v0.1.1`), la console doit déclarer ses statuts sur les 7 états universels et éliminer tout script ou style inline.

## Décisions

1. **Embarquement sans chaîne Node** : les artéfacts pré-compilés `grammaire-kit.css` et `grammaire-kit.iife.js` (`v0.1.1`, issus de `/Users/moi/Nextcloud/10.Scripts/77.modules-prives/packages/grammaire-kit/dist/`) sont embarqués dans `crates/bridget-daemon/assets/console/vendor/` et servis par `console_ui.rs`.
2. **Déclaration métier `DECLARATION_BRIDGET`** (`crates/bridget-daemon/assets/console/grammaire.js`) : les 21 statuts locaux de missions, serveurs, outils CLI, forfaits et incidents sont projetés sur les 7 états universels (`non_demarre`, `en_cours`, `en_pause`, `bloque`, `a_verifier`, `termine`, `archive`), avec motif et action de déblocage obligatoires sur toute pause ou tout blocage (`GK-VER-001`).
3. **Deux déclinaisons enregistrées** via `creerRegistreGrammaires().decliner(...)` :
   - `bridget-atelier` (défaut, base `atelier`, densité normale, angles nets) pour l'exploitation dense de la flotte et des graphes ;
   - `bridget-lecture` (base `lecture`, densité aérée, angles doux) sélectionnable à chaud dans `Paramètres -> Apparence & Projets`.
4. **Politique de sécurité de contenu stricte** : toutes les routes de la console servent `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'` (sans `frame-ancestors` restrictif afin de conserver l'intégration en tiroir `?embed=drawer`). Le script d'amorçage est externalisé dans `assets/bootstrap.js`, les barres dynamiques passent par les classes `.gk-w-0..100` / `.gk-l-0..100`, et le graphe d'activité utilise `<svg>` + `<foreignObject>`.
5. **Verrouillage continu** : les tests unitaires de `console_ui_tests.rs` bloquent tout attribut `style=`, toute mutation `.style.*`, tout `setAttribute('style', ...)`, tout `<script>` inline, toute mention `"non disponible"` et tout tiret cadratin ou demi-cadratin dans les ressources de la console.
