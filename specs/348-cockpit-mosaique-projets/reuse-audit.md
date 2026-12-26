# Audit de réutilisation de l'existant

## Décision

PASS. Seuls la disposition des zones, le stockage partagé des marques et la coordination de la sélection manquent dans leur ensemble. Les composants et contrats du Bureau restent la base de travail.

## Synthèse

| Besoin | Preuve dans le Bureau | Décision |
| --- | --- | --- |
| Navigation | renderer/navigation.mjs, feed.mjs, sidebar-dnd.mjs | Garder les clés de ligne, la sélection multiple et le classement. Étendre le glissement au travail côte à côte. |
| Marques | renderer/identity.mjs, main/store.mjs | Conserver ancestry et la hiérarchie. Remplacer le choix local isolé par une modification versionnée légère. |
| Réglages | renderer/settings.mjs et la modale partagée | Sélectionner le bon dossier puis réutiliser le formulaire et les droits. |
| État de livraison | main/links.mjs, workspace.mjs | Conserver Iris et la branche du dossier. Ajouter la lecture ciblée de références de code avec une durée bornée. |
| Bureau de travail | renderer/layout.mjs, app.mjs et composer.mjs | Déplacer le même éditeur dans la zone active. Laisser le terminal et le volet droit disponibles. |
| Flux | main/server.mjs, peers.mjs, web.mjs, renderer/client.mjs | Mutualiser les flux de pairs déjà authentifiés, retirer toutes les écoutes à la révocation. |
| Lecture et parole | renderer/follow-voice.mjs, main/voice-follow.mjs et renderer/conversation.mjs | Garder la file de l'appareil, distinguer la lecture explicite, l'annonce vocale et l'acquittement visuel. |
| Approbation | renderer/receipts.mjs, worklist.mjs | Ouvrir le contrôle de décision qui existe, sans créer de seconde commande d'accord. |
| Texte dicté | renderer/composer.mjs et rich-composer.mjs | Utiliser l'insertion et l'enregistrement de brouillon du fil. |

## Risques de duplication et arbitrages

Le réglage d'affichage local du module commun ne gère pas l'héritage multi-poste. Réutiliser la modale et son intégration au lieu de créer une autre fenêtre. Supprimer le menu de pictogrammes isolé. Ne jamais réunir des projets de même nom par heuristique. L'ajout d'un deuxième navigateur, d'un moteur de dictée, d'un autre système de livraison ou d'un second stockage des messages est hors périmètre.

## Règles et recherche effectuée

Lecture de la constitution et des standards, des règles de publication et de grammaire. Recherche des commandes à travers le service, les permissions réseau, les abonnements, les gestionnaires du clavier et des brouillons. Examiner les scénarios d'échec en même temps que les parcours directs. Les travaux 341 à 347 apportent les projets métier, le suivi vocal, les résultats, la navigation, le flux et la veille.

## Conditions préalables aux tâches

- [x] Aucune duplication connue sans décision.
- [x] Les éléments du plan ont un point d'intégration.
- [x] Règles et éléments déjà livrés vérifiés.
- [x] Les extensions aux interfaces existantes sont justifiées.
