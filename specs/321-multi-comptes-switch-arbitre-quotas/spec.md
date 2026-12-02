# Spec 321 : Multi-comptes isolés, switch instantané flotte et arbitre « Zéro gâchis »

**Date** : 2 décembre 2026  
**Statut** : En cours d'implémentation (validé GO complet Lot 1 + Lot 2 sur `main`)

## 1. Problème et objectif

Un opérateur Bridget dispose souvent de plusieurs abonnements pour un même fournisseur (ex. deux comptes Antigravity, Claude ou Codex) répartis sur plusieurs serveurs (`monordinateur`, `cartae`, `ksstore`, `macbook-m1`).

Aujourd'hui :
1. Basculer d'un compte A vers un compte B impose un re-login OAuth sur chaque serveur, écrasant la session précédente (qui devient `inactive_cached`).
2. `provider_accounts` ne prépare et n'active/désactive les comptes isolés qu'en local, un par un, et uniquement pour les connexions `account-*`.
3. Le routeur natif ne tient compte ni des resets 7j à horizon > 1 h, ni des pools Antigravity (`Gemini` vs `Claude/GPT`), ni des `banked resets` (`manual_resets_available` et `manual_reset_expirations`), ni de la taille relative des plans (`Max 20x`, `Pro`, `Plus`).

**Objectif** :
- **Lot 1 (Socle multi-comptes + Switch instantané 1-clic)** :
  - Préparer un compte isolé nommé (`slot`) sur tout ou partie des serveurs de la flotte en une action (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `agy --gemini-dir ... --app-data-dir antigravity-bridget`, `XDG_CONFIG_HOME` pour Cursor Linux), en synchronisant les définitions d'agents entre le maître et chaque worker ciblé (même `definition_digest`, zéro copie de secrets).
  - Sonder en live à 0 jeton tous les comptes pré-connectés (actifs et en réserve).
  - Basculer en 1 clic (`Manuel`) d'un compte à un autre sur tout ou partie des serveurs, en < 2 s, sans OAuth et sans couper les missions en cours.
- **Lot 2 (Arbitre « Zéro gâchis »)** :
  - Trois modes configurables par fournisseur (et surchargeables par serveur) : `auto` (Zéro gâchis), `relay` (Relais fixe `A -> B`), `manual` (Compte épinglé).
  - En mode `auto`, scorer chaque compte éligible à 0 jeton depuis `usage-quotas.json` selon :
    1. disponibilité réelle immédiate (`5h` et `7j`, filtrée par pool `Gemini` / `Claude/GPT` selon le modèle demandé) ;
    2. **pression de péremption** (`remaining_7j` rapporté au temps avant `resets_at`, plus urgence de fin de fenêtre) ;
    3. **pression des banked resets** (`manual_resets_available` + plus proche date dans `manual_reset_expirations`, avec drapeau `banked_reset_ready` quand la fenêtre courante approche de 0 % alors qu'un reset en banque est disponible) ;
    4. **capacité relative du plan** (`Max 20x`, `Pro`, `Max 5x`, `Plus`) ;
    5. **hystérésis anti-ping-pong** via `last_chosen` pour éviter les bascules nerveuses.
  - Exposer la recommandation, le score et une raison lisible en 1 ligne dans `bridget_usage` (JSON + terminal) ainsi que dans la console web (`Comptes` et `Quotas`).

## 2. Invariants et contraintes

- **Zéro copie de secrets** : chaque serveur conserve ses propres dossiers de session locaux (`0700` / `0600`).
- **Zéro rupture de schéma `agents.json`** : `RoutingPolicy` et `RoutingConnection` conservent leur contrat `deny_unknown_fields` intact ; la politique d'arbitrage vit dans `<cache_dir>/account-arbitrage.json` (`0600`, écriture atomique).
- **Zéro régression `LineageDecisionFactsV4`** : `quota_remaining` reste dans `0..=5`, `quota_reset` dans `0..=3`, et `plan.scores[i] == terms.total`.
- **Zéro déclenchement automatique d'un banked reset** : Bridget priorise la consommation pour le rendre utilisable et le signale dans l'UI / `bridget_usage`.
- **Zéro interruption des missions actives** : le switch ne s'applique qu'aux nouvelles délégations et reprises.

## 3. Critères de réussite

1. `account_yield` (tests unitaires) valide tous les scénarios :
   - compte B à 18 % reset dans 28 h bat compte A à 80 % reset dans 5 j ;
   - compte avec 1 `banked reset` expirant bientôt bat un compte équivalent sans `banked reset` ;
   - compte avec `5h` saturé (< 10 %) ou `7j == 0 %` est écarté au profit d'un compte sain ;
   - séparation des pools Antigravity (`gemini*` -> pool `Gemini`, `claude*`/`gpt*` -> pool `Claude/GPT`) ;
   - hystérésis empêchant le ping-pong sous la marge de stabilité ;
   - modes `manual`, `relay` et `auto`.
2. Switch atomique sur un registre multi-machines (`switch_provider_accounts_in_registry`) active le compte cible et désactive les concurrents uniquement sur les machines demandées, avec incrément de `routing_policy.revision` et relecture validée.
3. Console UI (`Comptes` + `Quotas`) permet le switch 1-clic, le changement de mode `Auto / Relais / Manuel`, la sélection de portée serveurs, et la préparation multi-serveurs d'un nouveau compte isolé (`+ Ajouter un compte`), tout en affichant en direct la recommandation de l'arbitre.
4. Déployé et actif sur les 4 hôtes (`cartae`, `ksstore`, `monordinateur`, `macbook-m1`), vérifié via `bridget_usage`, `bridget_status` et la console web `:4747`.
