# Vérifier le fil fidèle

Dans le dossier de travail Iris, utiliser la version verrouillée des modules du Bureau et Node 26. Les commandes suivantes construisent les ressources locales et exercent les témoins existants, sans lancer de mission ni changer le Bureau actif.

```sh
cd "$(git rev-parse --show-toplevel)/apps/bridget-desktop"
npm run assets
node --test --test-timeout=20000 --test-concurrency=1 test/contact-history.test.mjs test/mobile-bandwidth.test.mjs test/instant-fluidity.test.mjs
```

Sur la révision contenant le lot 369, ajouter les contrôles ciblés du découpage, des messages et des archives.

```sh
node --test --test-timeout=20000 --test-name-pattern='SC-004|SC-005|SC-008' test/storage-hygiene-369.test.mjs
```

Ces commandes seules ne qualifient pas le nouveau parcours. Appliquer le [contrat R1 à R10](contracts/reseau.md) sur le témoin et le candidat et joindre les mesures par liaison. Comparer les mêmes jeux et révisions. Une observation manquante n’est jamais assimilée à zéro.

1. Rejouer une question, deux fragments, deux commandes simultanées dont une échoue, un second essai corrélé qui réussit et un commentaire. Vérifier l’ordre et la durée. Ouvrir la commande et conserver sa position pendant une mise à jour.
2. Ouvrir une différence, ses deux rendus, déplacer la séparation puis revenir au fil. Vérifier l’absence de transfert au déplacement. Recommencer sans capacité de miniature puis avec un accès révoqué.
3. Déplier deux enfants homonymes, en ouvrir un en tuile et alterner le focus avec un brouillon dans chaque vue. Vérifier modèle, activité, identité et absence de nouveau tour.
4. Couper la liaison puis la reprendre au milieu d’un groupe. Remonter le passé, réduire le contexte, fermer et revenir sur téléphone. Vérifier la première nouveauté, les éléments purgés, la reprise unique et l’absence d’interrogation cachée.
5. Vérifier clair, sombre, clavier et tactile. Confirmer que le trafic de test ne contient ni commande privée, ni réflexion, ni original en aperçu. Ne conserver que les résultats agrégés.
