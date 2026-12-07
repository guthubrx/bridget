# Checklist Qualité de Spécification : Spec 326

**Objet** : Valider la complétude et la testabilité de `spec.md` avant la phase Plan
**Créée le** : 2026-12-07
**Spécification** : `/Users/moi/Nextcloud/10.Scripts/64.bridget/specs/326-orchestration-classes-console-introspection/spec.md`

## Qualité du contenu

- [x] Centrée sur la valeur utilisateur, l'économie de jetons et l'expérience de pilotage
- [x] Rédigée en langage clair (ISO 24495-1 / ASD-STE100), sans tiret cadratin ni demi-cadratin
- [x] Toutes les sections obligatoires sont complétées (cadrage Phase 0 inclus)

## Complétude des exigences

- [x] Aucun marqueur `[NEEDS CLARIFICATION]` non résolu ne subsiste (tous les arbitrages ont été tranchés avec François)
- [x] Les exigences `FR-001` à `FR-011` sont testables et non ambiguës
- [x] Les critères de réussite sont mesurables et vérifiables
- [x] Les scénarios d'acceptation couvrent les 5 parcours principaux
- [x] Les cas limites sont identifiés (nouveaux modèles, exclusions `*test*`, conflits `git_join`, checkout `main` sale, panne petit modèle)
- [x] Le périmètre est borné et les dépendances avec les specs `309`, `316`, `317`, `321`, `324`, `325` sont déclarées

## Prêt pour Planification

- [x] Toutes les exigences fonctionnelles ont des critères d'acceptation clairs
- [x] Rétrocompatibilité ascendante (`light/standard/frontier` et `rollback`) garantie
