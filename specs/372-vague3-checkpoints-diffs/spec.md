# Spec 372 : Vague 3, filet de sécurité Git, diffs hors fil principal et annotations de lignes

## Objectif

Garantir un filet de sécurité réversible autour des tours d'agent et une lecture fluide des gros diffs de code, sans jamais verrouiller l'index Git ni bloquer le rendu du Bureau :

1. **Points de reprise Git isolés par tour (`main/git-checkpoints.mjs`)** :
   - Avant et après chaque tour sur un projet Git en écriture, capture non bloquante d'un instantané sous `refs/bridget-checkpoints/<thread>/<turn>-<before|after>`.
   - Utilisation systématique d'un fichier d'index temporaire (`GIT_INDEX_FILE` copié depuis `.git/index` en lecture seule puis supprimé dans `finally`) : aucun verrou sur `.git/index`, aucune pollution de `git branch`.
   - Garde-fous stricts : exclusion des dépôts de plus de 30 000 fichiers suivis, délai maximal strict de 3 000 ms par opération Git, confirmation explicite obligatoire (`confirmed: true`) avec sauvegarde automatique avant toute restauration.
   - Purge automatique des anciens points de reprise (> 7 jours ou au-delà des 20 derniers tours par fil) branchée dans `main/retention.mjs`.

2. **Diffs et coloration syntaxique hors fil principal (`renderer/diff-worker.mjs`)** :
   - Module Web Worker dédié (`worker-src 'self'` autorisé dans `renderer/index.html` et `main/web.mjs`) qui calcule les diffs unifiés et la coloration des lignes hors du fil principal UI, avec repli synchrone transparent si `Worker` n'est pas disponible.

3. **Annotation de plage de lignes dans le brouillon et consultation des reprises (`renderer/code-reader.mjs`)** :
   - Bouton « Commenter » sur toute plage de lignes sélectionnée (`path:L10-L25`) pour insérer un commentaire structuré + extrait directement dans le brouillon actif.
   - Bouton « Reprises » sur la vue Git pour lister les points de reprise du fil, prévisualiser le diff avant/après et restaurer l'état avant un tour avec confirmation explicite.

## Critères d'acceptation

- `captureCheckpoint` n'écrit jamais dans `.git/index`, ne crée aucune branche visible par `git branch`, respecte la limite de 30 000 fichiers suivis et nettoie toujours son index temporaire.
- `restoreCheckpoint` refuse sans `confirmed: true`, crée un point de sauvegarde avant restauration et restaure exactement les fichiers suivis.
- `pruneCheckpoints` supprime les références au-delà de 20 tours ou plus vieilles que 7 jours, et s'exécute dans `runRetention`.
- `diff-worker.mjs` calcule un diff unifié et colore les lignes hors du fil principal sous CSP `worker-src 'self'`, vérifié dans Chromium réel (zéro violation CSP, zéro erreur de page).
- L'annotation d'une plage de lignes injecte `chemin:Ldebut-Lfin`, le commentaire et l'extrait dans le brouillon du fil actif.
