# Quickstart & Verification Guide: 319-console-ui-activite-graphes

## 1. Tests unitaires Rust ciblés (sans toucher au daemon en production)
```bash
TMPDIR=/tmp python3 scripts/build.py cargo test -p bridget-daemon --lib -- --test-threads=1 activity_console
TMPDIR=/tmp python3 scripts/build.py cargo test -p bridget-daemon --lib -- --test-threads=1 console_ui_tests
TMPDIR=/tmp python3 scripts/build.py cargo test -p bridget-daemon --lib -- --test-threads=1 native_graphs::tests
```

## 2. Vérification syntaxique JS (0 dépendance)
```bash
for f in crates/bridget-daemon/assets/console/*.js crates/bridget-daemon/assets/console/views/*.js; do
  node --check "$f" || exit 1
done
```

## 3. Lancement manuel de la console locale (après build et activation)
```bash
bridget ui --view activity
```
Ou depuis l'onglet latéral **« Activité & Graphes »** de `bridget ui` :
1. Vérifier que la liste sépare les **Graphes** et les **Tâches unitaires** sans doublon.
2. Cliquer sur un graphe : vérifier le schéma DAG SVG (branches prises/écartées, boucles `k/max`, contrôle `gate`, Map `k/N`, budget).
3. Cliquer sur un nœud : vérifier l'inspecteur latéral (synthèse + conditions de sortie + panneau repliable consigne/résultat/tableau noir).
4. Activer **Replay** : dérouler les événements chronologiques avec le curseur et Lecture/Pause, puis revenir **En direct**.
5. Sur une mission active de test, tester **Annuler** -> vérifier la modale de confirmation et la mise à jour immédiate.
