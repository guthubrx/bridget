# 328 : laya en observation et requête décrite

Statut : livré (version 540). Accord de François du 10 décembre 2026
(« réactiver laya et voir ce que ça donne »).

## Constat

laya (classifieur `typed-decisions`, sur le Mac, joignable de cartae par
127.0.0.1:8792) n'a jamais servi :

- il est déclaré `accessible:false` pour cartae ;
- la requête envoyait tout le JSON de décision comme état, bien au-delà de la
  borne de 1536 octets, donc refus local avant tout appel ;
- au-delà de 8 candidats, refus ;
- chaque option n'était décrite que par son identifiant (`c001`).

Essai manuel du 10 décembre 2026, quatre candidats décrits : sans entraînement
sur nos données, laya choisit presque au hasard (confiance 0,3 sur 4 options ;
le modèle `multilingual` choisit Gemini Flash pour une correction Rust complexe).

## Décision

1. **Requête décrite** : état court (charge, contraintes, début de consigne,
   au plus 1536 octets) ; une phrase par candidat (modèle, moteur, machine,
   effort, quota utilisé, charge, score ; au plus 160 octets) ; les 8 meilleurs
   scores au plus, au lieu d'un refus.
2. **Observation** : option `observe: true` dans
   `routing_policy.machine_policies.<machine>.decision_service`. Si le service
   n'est pas utilisé pour décider, il est interrogé en parallèle de Haiku. Son
   choix est noté dans le reçu (`decision_observation:<service>:<candidat>:<confiance>`
   ou `decision_observation_failed:<code>`), jamais appliqué.
3. **Export** : `scripts/export-decisions.py` relie le choix observé au modèle
   et compte l'accord avec le choix réel (`--summary`).

## Critères de réussite

- Avec `observe`, chaque décision à plusieurs choix porte une note d'observation.
- La décision appliquée et son délai ne changent pas.
- Les politiques sans `observe` gardent leur empreinte (champ omis quand faux).

## Suite

Entraîner laya sur l'export (choix, issues, notes) avant de lui confier une
décision réelle. Son mode d'emploi annonce un gain net après entraînement sur
un domaine ; à mesurer ici, pas à supposer.
