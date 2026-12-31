# Constats au 31 décembre 2026

## Références et mesures locales

Les essais utilisent Node 26.13.1 et Chromium sans interface, des données de test et le même poste. Les deux révisions ont été construites séparément. La seconde provient d’une copie du commit, sans écrire dans le dossier du lot 369. Les chiffres ci-dessous correspondent à un passage de diagnostic par révision. Ils ne constituent pas une qualification du candidat ni du parc.

| Témoin | 55bd3c03, base intégrée | f87575fa, proposition 369, PR 199 |
|---|---:|---:|
| Test de fluidité, premier chargement HTTP | 463 592 octets, 7 requêtes | 424 519 octets, 10 requêtes |
| Même test, rechargement HTTP | 646 octets, 3 requêtes | 646 octets, 3 requêtes |
| Test mobile, première ouverture HTTP | 467 104 octets, 11 requêtes | 428 031 octets, 14 requêtes |
| Test mobile, requêtes HTTP au repos sur 4 s | 0 | 0 |

La réduction de 39 073 octets dans le test de fluidité s’accompagne de trois requêtes supplémentaires. Le compteur HTTP n’observe pas les appels multiplexés ni la liaison inter-postes. Il ne prouve pas l’absence de trafic de fond. Les compteurs de 368 et du test mobile n’ont pas le même périmètre.

- 23 tests réussis sur la base, suites contact-history, instant-fluidity et mobile-bandwidth. Sept tests ciblés réussis dans la copie de 369, dont démarrage, cache, miniatures, transfert différentiel, découpage et chargement à la demande. Les autres contrôles de 369 restent hors de ce relevé.
- Dans une copie instrumentée du test de miniature de 369, le fichier synthétique de 922 283 octets produit une réponse binaire de 9 229 octets à 384 pixels. La cible historique est sous 35 Kio, le test bloque à 40 Kio. Ne pas généraliser cette mesure à toutes les images.
- Les objectifs de la spécification 368 et ses assertions n’ont pas tous la même valeur. Son objectif de cinq requêtes statiques n’est atteint par aucun de ces deux passages. Pour 369, distinguer la cible de 310 Ko pour les ressources initiales compressées de son assertion sous 90 Kio pour le seul module principal. Compter aussi les dépendances partagées réellement chargées.

## Décisions fondées sur le code

Les chemins de code dans ce dossier sont relatifs à la racine du dépôt. Le Bureau est dans `apps/bridget-desktop`.

- 366, 6b408323, puis 368, 3a283f99 intégré par c0b2d11d. Les miniatures chargées près de la zone visible, la compression, le canal partagé, les différences de fil et le cache existent. Ne pas ajouter de flux de pièces parallèle.
- Dans `main/server.mjs`, une erreur de `pieceThumb` peut déclencher `pieceData` en boucle. Dans `main/workspace.mjs`, un échec de réduction peut renvoyer les octets originaux. Refuser ce repli implicite pour les aperçus lourds dès la source. Une vérification au navigateur arriverait trop tard.
- 367 et ses suites jusqu’à 55bd3c03. Le filtre de `main/contact-history.mjs` produit des catégories françaises au lieu des arguments et sorties du journal privé. Le titre public local est distinct. Une donnée privée ne devient pas publique parce qu’elle existe dans le journal. Préserver les tests de confidentialité et vérifier par client les champs explicitement publiables. À défaut, conserver le type et l’état.
- Le lecteur de `renderer/contact-history.mjs` suit une source ouverte toutes les 2,5 s et ignore les lectures masquées. La mutualisation actuelle par panneau ne garantit pas celle par source. Le flux de l’arbre ne constitue pas à lui seul une notification du journal. Vérifier la notification effective avant de désactiver le repli.
- Dans f87575fa, `main/service.mjs` limite le corps compact par longueur de chaîne. Les archives sont séparées. La conservation protège notamment les échecs et les étapes illustrées. Respecter les expirations et les marqueurs anti-réimportation.
- La PR 199 était ouverte lors du relevé. La consultation directe de Bridget1018 a été tentée sans identité de session disponible. Aucune confirmation orale ne tient lieu de preuve. Relever sa révision finale et refaire les essais de combinaison.

Le détail historique de main/history.mjs découpe les chaînes avec une limite de 128 × 1 024 unités de texte. Ce n’est pas une garantie en octets. Pour les nouveaux détails, mesurer également le texte UTF-8 et garder les curseurs compatibles.
