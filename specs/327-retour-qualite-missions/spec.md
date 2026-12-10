# 327 : Retour qualité des missions

Statut : livré (version 540). Décision de François du 10 décembre 2026 (Option A).

## Besoin

Comparer les façons de choisir un modèle (calcul fixe, Haiku, laya, autres) exige
de savoir si chaque mission a été bien servie. Bridget garde déjà des signaux
sans coût, mais ils sont dispersés, et l'avis de l'agent parent n'est jamais demandé.

## Décision

1. **Signaux gratuits** : état final, erreur, durée, rondes, bascule de compte ou
   de fournisseur, attentes de quota, verdicts des vérificateurs de graphe.
   Ils sont assemblés par `scripts/export-decisions.py`, en lecture seule,
   une ligne JSON par admission automatique, ou un agrégat par source de décision
   (`--summary`). Le texte des missions n'est jamais exporté.
2. **Note facultative** : `bridget_task_ack` accepte `quality` (bon, moyen,
   mauvais) et `quality_reason` (une phrase, au plus 280 octets). La note vise
   toutes les tâches listées, remplace une note antérieure et reste possible
   après l'accusé. Table `mission_quality_notes(task_id, owner, quality, reason, noted_at)`.
3. **Invitation** : tant qu'une tâche prête n'est pas acquittée, sa vue
   (`bridget_task_status`, `bridget_task_wait`) porte `quality_invitation`.

## Critères de réussite

- Une note invalide (valeur inconnue, raison sans note) est refusée sans accusé.
- Une note valide est enregistrée, remplaçable, et visible dans l'export.
- L'export distingue les sources `lightweight_model`, `decision_service`,
  `deterministic`, `single` et `explicit`.

## Limites

- Une note reste un avis d'agent, pas une mesure. Elle se lit avec les signaux.
- Une relance manuelle avec une nouvelle clé n'est pas reliée à sa mission
  d'origine (pas de champ `retry_of`).
